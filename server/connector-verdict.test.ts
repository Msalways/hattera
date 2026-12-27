import { describe, expect, it } from "vitest";

import type { ConnectorToolGrant } from "../shared/wire.ts";
import {
  COMPOSIO_MULTI_EXECUTE_TOOL,
  connectorCallFromFrame,
  connectorRefusalText,
  connectorUnrecognizedText,
  evaluateConnectorTools,
  judgeConnectorFrame,
  judgedByApp,
  scopeUnreadText,
  serviceSlugFor,
  serviceSlugForCandidates,
} from "./connector-verdict.ts";

const toolsCall = (name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id: 7,
  method: "tools/call",
  params: { name, arguments: args },
});

const multiExecute = (args: unknown) => toolsCall(COMPOSIO_MULTI_EXECUTE_TOOL, args);

describe("judgeConnectorFrame", () => {
  const judge = (body: unknown) => judgeConnectorFrame(JSON.stringify(body) ?? "");
  const send = toolsCall("GMAIL_SEND_EMAIL", { to: "a@b.c" });

  it.each([
    ["an array carrying a tool call", [{ jsonrpc: "2.0", id: 1, method: "tools/list" }, send]],
    ["an array with one element", [send]],
    ["an empty array", []],
    ["a nested array", [[send]]],
    ["a string", "tools/call"],
    ["a number", 7],
    ["a boolean", true],
    ["null", null],
    ["nothing", undefined],
    ["an empty object", {}],
    ["an object with no method", { jsonrpc: "2.0", params: send.params }],
    ["a method that is not text", { jsonrpc: "2.0", method: ["tools/call"], params: send.params }],
    ["another protocol version", { ...send, id: undefined, jsonrpc: "1.0" }],
    ["an id that is not text or a number", { ...send, id: { a: 1 } }],
    ["a response", { jsonrpc: "2.0", id: 7, result: {} }],
  ])("refuses %s as an invalid request, naming no id", (_label, body) => {
    expect(judge(body)).toMatchObject({ ok: false, id: null, code: -32600, status: 400 });
  });

  it.each([
    ["no name", {}],
    ["a name that is not text", { name: ["GMAIL_SEND_EMAIL"] }],
    ["a number as its name", { name: 7 }],
    ["an empty name", { name: "" }],
    ["a blank name", { name: "  " }],
    ["no params", undefined],
    ["a list as its params", ["GMAIL_SEND_EMAIL"]],
  ])("refuses a tools/call with %s, answering its id", (_label, params) => {
    expect(judge({ jsonrpc: "2.0", id: "a", method: "tools/call", params }))
      .toMatchObject({ ok: false, id: "a", code: -32602, status: 200, tool: "tools/call" });
  });

  it("refuses a method this route does not relay, so no spelling of tools/call slips past", () => {
    for (const method of [
      "Tools/Call", "tools/call ", "tools/execute", "constructor", "",
      "resources/read", "resources/list", "prompts/list", "logging/setLevel", "tasks/result", "tasks/update", "server/discover", "skills/list",
    ]) {
      expect(judge({ ...send, method }), method).toMatchObject({ ok: false, id: 7, code: -32601, status: 200 });
    }
    // A notification has no id to answer, so its refusal is an HTTP failure.
    expect(judge({ jsonrpc: "2.0", method: "tools/execute" })).toMatchObject({ ok: false, id: null, status: 400 });
  });

  it("hands back the request rebuilt from the fields it read, and nothing else", () => {
    const meta = { progressToken: 1 };
    const judged = judge({
      ...send, Method: "tools/list", METHOD: "x", extra: 1,
      params: { ...send.params, _meta: meta, Name: "SLACK_POST_MESSAGE", tool: "x", task: { ttl: 1 } },
    });
    expect(judged).toEqual({ ok: true, request: { ...send, params: { ...send.params, _meta: meta } }, exact: { ...send, params: { ...send.params, _meta: meta } } });
  });

  it("accepts one request object with a method the route relays", () => {
    expect(judge(send)).toEqual({ ok: true, request: send, exact: send });
    for (const method of [
      "initialize", "ping", "tools/list",
      "notifications/initialized", "initialized", "notifications/cancelled", "notifications/progress",
    ]) {
      const frame = { jsonrpc: "2.0", ...(method.includes("initialized") ? {} : { id: 1 }), method };
      expect(judge(frame), method).toEqual({ ok: true, request: frame, exact: frame });
    }
  });

  it("keeps every number exactly as it was written", () => {
    const text = '{"jsonrpc":"2.0","id":1234567890123456789,"method":"tools/call","params":{"name":"GMAIL_SEND_EMAIL","arguments":{"a":9007199254740993,"b":1.7976931348623157e+309,"c":1E3,"d":-0,"e":2.50}}}';
    const judged = judgeConnectorFrame(text);
    expect(judged.ok && JSON.stringify(judged.exact)).toBe(text);
    const refused = judgeConnectorFrame('{"jsonrpc":"2.0","id":1234567890123456789,"method":"resources/read"}');
    expect(!refused.ok && JSON.stringify(refused.id)).toBe("1234567890123456789");
  });

  it("answers an engine's connect-time probe without calling it a refusal to record", () => {
    expect(judge({ jsonrpc: "2.0", id: 1, method: "server/discover" })).toMatchObject({ ok: false, code: -32601, status: 200, probe: true });
    expect(judge({ jsonrpc: "2.0", id: 1, method: "resources/read" })).toMatchObject({ ok: false, code: -32601, tool: "resources/read", probe: false });
  });
});

describe("connectorCallFromFrame", () => {
  it("passes non-tool traffic and meta-tools through untouched", () => {
    expect(connectorCallFromFrame({ jsonrpc: "2.0", id: 1, method: "initialize" })).toEqual({ kind: "passthrough" });
    expect(connectorCallFromFrame({ jsonrpc: "2.0", id: 2, method: "tools/list" })).toEqual({ kind: "passthrough" });
    // Discovery and connection meta-tools keep their existing flows.
    expect(connectorCallFromFrame(toolsCall("COMPOSIO_SEARCH_TOOLS", { query: "gmail" }))).toEqual({ kind: "passthrough" });
    expect(connectorCallFromFrame(toolsCall("COMPOSIO_GET_TOOL_SCHEMAS", { tools: ["GMAIL_SEND_EMAIL"] })))
      .toEqual({ kind: "passthrough" });
    expect(connectorCallFromFrame(toolsCall("GMAIL_MANAGE_CONNECTIONS", {}))).toEqual({ kind: "passthrough" });
    expect(connectorCallFromFrame(toolsCall("SLACK_WAIT_FOR_CONNECTIONS", {}))).toEqual({ kind: "passthrough" });
  });

  it("reads a direct per-toolkit call", () => {
    expect(connectorCallFromFrame(toolsCall("GMAIL_SEND_EMAIL", { to: "a@b.c" })))
      .toEqual({ kind: "tools", invoked: "GMAIL_SEND_EMAIL", names: ["GMAIL_SEND_EMAIL"] });
  });

  it("reads every target from MULTI_EXECUTE, single and batched", () => {
    expect(connectorCallFromFrame(multiExecute({
      tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }, { tool_slug: "SLACK_POST_MESSAGE", arguments: {} }],
      sync_response_to_workbench: false,
    }))).toEqual({
      kind: "tools",
      invoked: COMPOSIO_MULTI_EXECUTE_TOOL,
      names: ["GMAIL_SEND_EMAIL", "SLACK_POST_MESSAGE"],
    });
    expect(connectorCallFromFrame(multiExecute({
      tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }],
      sync_response_to_workbench: false,
    }))).toEqual({ kind: "tools", invoked: COMPOSIO_MULTI_EXECUTE_TOOL, names: ["GMAIL_SEND_EMAIL"] });
    // The legacy single-object form still names exactly one tool.
    expect(connectorCallFromFrame(multiExecute({ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} })))
      .toEqual({ kind: "tools", invoked: COMPOSIO_MULTI_EXECUTE_TOOL, names: ["GMAIL_SEND_EMAIL"] });
  });

  it("denies unrecognized shapes by default", () => {
    // Not one request object: nothing here can be read, so nothing passes.
    for (const body of [null, "notifications/initialized", 7, [], [toolsCall("GMAIL_SEND_EMAIL", {})]]) {
      expect(connectorCallFromFrame(body).kind, JSON.stringify(body)).toBe("unrecognized");
    }
    expect(connectorCallFromFrame(multiExecute({ sync_response_to_workbench: false })).kind).toBe("unrecognized");
    expect(connectorCallFromFrame(multiExecute({ tools: "GMAIL_SEND_EMAIL" })).kind).toBe("unrecognized");
    expect(connectorCallFromFrame(multiExecute({ tools: [] })).kind).toBe("unrecognized");
    expect(connectorCallFromFrame(multiExecute({ tools: [{ arguments: {} }] })).kind).toBe("unrecognized");
    expect(connectorCallFromFrame(multiExecute({ tools: [{ tool_slug: 42, arguments: {} }] })).kind).toBe("unrecognized");
    expect(connectorCallFromFrame(multiExecute("send the email")).kind).toBe("unrecognized");
    expect(connectorCallFromFrame(multiExecute(null)).kind).toBe("unrecognized");
    // A direct name that is not a Composio tool name cannot be checked.
    expect(connectorCallFromFrame(toolsCall("gmail_send_email", {})).kind).toBe("unrecognized");
    expect(connectorCallFromFrame({ jsonrpc: "2.0", id: 3, method: "tools/call", params: {} }).kind)
      .toBe("unrecognized");
    expect(connectorCallFromFrame({ jsonrpc: "2.0", id: 4, method: "tools/call" }).kind).toBe("unrecognized");
  });
});

describe("serviceSlugFor", () => {
  it("maps a tool name to its service slug", () => {
    expect(serviceSlugFor("GMAIL_SEND_EMAIL")).toBe("gmail");
    expect(serviceSlugFor("SLACK_POST_MESSAGE")).toBe("slack");
    expect(serviceSlugFor("GMAIL")).toBeNull();
    expect(serviceSlugFor("_SEND")).toBeNull();
  });
});

describe("serviceSlugForCandidates", () => {
  it("prefers the longest known slug across an underscore boundary", () => {
    expect(serviceSlugForCandidates("BLAND_AI_MAKE_CALL", ["bland", "bland_ai"])).toBe("bland_ai");
    expect(serviceSlugForCandidates("GITHUB_CREATE_ISSUE", ["git", "github"])).toBe("github");
  });

  it("matches whole slug segments only and reports no match for the caller's fallback", () => {
    // "git" must not claim GITHUB_* — the candidate has to end at an underscore.
    expect(serviceSlugForCandidates("GITHUB_CREATE_ISSUE", ["git"])).toBeNull();
    expect(serviceSlugForCandidates("BLAND_AI_MAKE_CALL", ["gmail", "slack"])).toBeNull();
    expect(serviceSlugForCandidates("GMAIL_SEND_EMAIL", [])).toBeNull();
  });
});

describe("evaluateConnectorTools", () => {
  it("passes everything for a legacy bot with no grants record", () => {
    const verdict = evaluateConnectorTools(["GMAIL_SEND_EMAIL", "SLACK_POST_MESSAGE"], undefined);
    expect(verdict).toMatchObject({ allowed: true, legacy: true, rule: "composio" });
  });

  it("denies everything when the grants record is empty", () => {
    const verdict = evaluateConnectorTools(["GMAIL_SEND_EMAIL"], {});
    expect(verdict.allowed).toBe(false);
    expect(verdict.denials).toEqual([{ tool: "GMAIL_SEND_EMAIL", service: "gmail", onGrantedService: false }]);
  });

  it("treats inherited object keys as no grant", () => {
    // CONSTRUCTOR_X resolves to the "constructor" service; without the
    // own-property check the prototype's constructor poses as a grant and
    // grant.tools.includes throws a 500 into the relay.
    const verdict = evaluateConnectorTools(["CONSTRUCTOR_X", "TOSTRING_Y"], {});
    expect(verdict.allowed).toBe(false);
    expect(verdict.denials).toEqual([
      { tool: "CONSTRUCTOR_X", service: "constructor", onGrantedService: false },
      { tool: "TOSTRING_Y", service: "tostring", onGrantedService: false },
    ]);
  });

  it("allows only the exact tools a service's list names", () => {
    const grants: Record<string, ConnectorToolGrant> = { gmail: { tools: ["GMAIL_SEND_EMAIL"] } };
    expect(evaluateConnectorTools(["GMAIL_SEND_EMAIL"], grants)).toMatchObject({
      allowed: true,
      rule: "connectorTools.gmail",
    });
    expect(evaluateConnectorTools(["GMAIL_FETCH_EMAILS"], grants).denials).toEqual([
      { tool: "GMAIL_FETCH_EMAILS", service: "gmail", onGrantedService: true },
    ]);
    expect(evaluateConnectorTools(["SLACK_POST_MESSAGE"], grants).denials).toEqual([
      { tool: "SLACK_POST_MESSAGE", service: "slack", onGrantedService: false },
    ]);
  });

  it("widens to every tool on a star-granted service and denies others", () => {
    const grants: Record<string, ConnectorToolGrant> = { gmail: { tools: "*" } };
    expect(evaluateConnectorTools(["GMAIL_SEND_EMAIL", "GMAIL_FETCH_EMAILS"], grants).allowed).toBe(true);
    expect(evaluateConnectorTools(["SLACK_POST_MESSAGE"], grants).allowed).toBe(false);
  });

  it("keeps an underscored service's tools under its own grant", () => {
    const grants: Record<string, ConnectorToolGrant> = {
      bland: { tools: "*" },
      bland_ai: { tools: ["BLAND_AI_MAKE_CALL"] },
    };
    expect(evaluateConnectorTools(["BLAND_AI_MAKE_CALL"], grants, ["bland", "bland_ai"])).toMatchObject({
      allowed: true,
      rule: "connectorTools.bland_ai",
    });
    // bland_ai claims BLAND_AI_* before bland's star grant can widen it.
    expect(evaluateConnectorTools(["BLAND_AI_SEND_SMS"], grants, ["bland", "bland_ai"]).denials).toEqual([
      { tool: "BLAND_AI_SEND_SMS", service: "bland_ai", onGrantedService: true },
    ]);
  });

  it("does not let a plain-prefix grant capture an underscored connected service", () => {
    // bland_ai is the connected service, so its tools must resolve there
    // even when the record only holds a wildcard for the plain prefix.
    const grants: Record<string, ConnectorToolGrant> = { bland: { tools: "*" } };
    expect(evaluateConnectorTools(["BLAND_AI_MAKE_CALL"], grants, ["bland_ai"]).denials).toEqual([
      { tool: "BLAND_AI_MAKE_CALL", service: "bland_ai", onGrantedService: false },
    ]);
  });

  describe("while the connected apps are unread", () => {
    const judge = (tool: string, grants: Record<string, ConnectorToolGrant>) => evaluateConnectorTools([tool], grants, null);

    it("does not allow a tool by a grant that may be another app's", () => {
      for (const slug of ["bland", "bland_ai"]) {
        const verdict = judge("BLAND_AI_MAKE_CALL", { [slug]: { tools: "*" } });
        expect(verdict).toMatchObject({ allowed: false, denials: [{ tool: "BLAND_AI_MAKE_CALL", service: slug, unread: true }] });
        const text = connectorRefusalText(verdict.denials);
        expect(text).toContain("could not read the connected apps just now");
        expect(text).not.toContain("not granted");
        expect(text).not.toContain("Ask the person");
      }
    });

    it("allows the tool the person granted by its full name", () => {
      expect(judge("BLAND_AI_MAKE_CALL", { bland_ai: { tools: ["BLAND_AI_MAKE_CALL"] } }))
        .toMatchObject({ allowed: true, rule: "connectorTools.bland_ai" });
    });

    it("still names a grant that is missing whatever the apps are", () => {
      const records: Array<Record<string, ConnectorToolGrant>> = [{}, { gmail: { tools: "*" } }, { slack: { tools: ["SLACK_LIST_CHANNELS"] } }];
      for (const grants of records) {
        expect(connectorRefusalText(judge("SLACK_POST_MESSAGE", grants).denials)).toContain("is not granted to this bot");
      }
    });

    it("keeps the two reasons apart in one batch", () => {
      const text = connectorRefusalText(evaluateConnectorTools(["GMAIL_SEND_EMAIL", "SLACK_POST_MESSAGE"], { gmail: { tools: "*" } }, null).denials);
      expect(text).toContain('"GMAIL_SEND_EMAIL" could not be checked');
      expect(text).toContain('"SLACK_POST_MESSAGE" is not granted');
    });

    it("says what a person can do when it will not pass by itself", () => {
      const why = { reason: "toolkit read not granted", lasting: true, keyRefused: true };
      const { denials } = judge("BLAND_AI_MAKE_CALL", { bland_ai: { tools: "*" } });
      for (const text of [connectorRefusalText(denials, why), scopeUnreadText("Make call", why)]) {
        expect(text).toContain("cannot read the connected apps. The reason: toolkit read not granted.");
        expect(text).toContain("a key that may read the connected apps, in Plugins");
        expect(text).not.toContain("Try again in a minute");
      }
      expect(connectorRefusalText(denials, why)).toContain("grant it by full name");
      for (const text of [connectorRefusalText(denials, { ...why, lasting: false }), scopeUnreadText("Make call", { ...why, lasting: false })]) {
        expect(text).toContain("could not read the connected apps just now");
        expect(text).toContain("Try again in a minute.");
        expect(text).not.toContain("Ask the person");
      }
    });

    it("asks for another key only when the key was refused", () => {
      const why = { reason: "The service keeps sending the same page of its list.", lasting: true, keyRefused: false };
      const { denials } = judge("BLAND_AI_MAKE_CALL", { bland_ai: { tools: "*" } });
      const refusal = connectorRefusalText(denials, why);
      expect(refusal).toContain("Ask the person to grant it by full name.");
      const scope = scopeUnreadText("Make call", why);
      expect(scope).toContain("Trying again will not help. Tell the person the reason.");
      for (const text of [refusal, scope]) expect(text).not.toContain("enter a key");
    });

    it("does not take a known list without apps for an unread one", () => {
      expect(evaluateConnectorTools(["GMAIL_SEND_EMAIL"], { gmail: { tools: "*" } }, []).allowed).toBe(true);
    });
  });

  it("knows a tool in any spelling", () => {
    const apps = ["bland", "bland_ai"];
    for (const tool of ["bland_ai_make_call", "Bland_AI_Make_Call"]) {
      expect(evaluateConnectorTools([tool], { bland: { tools: "*" } }, apps).denials).toEqual([{ tool, service: "bland_ai", onGrantedService: false }]);
      expect(evaluateConnectorTools([tool], { bland: { tools: "*" } }, null).denials).toMatchObject([{ tool, unread: true }]);
      for (const candidates of [apps, null]) {
        expect(evaluateConnectorTools([tool], { bland_ai: { tools: ["BLAND_AI_MAKE_CALL"] } }, candidates).allowed).toBe(true);
        expect(evaluateConnectorTools([tool], { bland_ai: { tools: ["BLAND_AI_SEND_SMS"] } }, candidates).allowed).toBe(false);
      }
    }
  });

  it("denies a name that maps to no service and judges a batch once per distinct tool", () => {
    const grants: Record<string, ConnectorToolGrant> = { gmail: { tools: "*" } };
    const verdict = evaluateConnectorTools(["GMAIL_SEND_EMAIL", "GMAIL_SEND_EMAIL", "GMAIL"], grants);
    expect(verdict.allowed).toBe(false);
    expect(verdict.denials).toEqual([{ tool: "GMAIL", service: null, onGrantedService: false }]);
  });
});

describe("which requests need the names of the connected apps", () => {
  const grants = { connectorTools: { gmail: { tools: "*" } } };
  const scopes = { connectorScopes: { apps: { gmail: "read" } } };
  const needs = (name: string, bot: object, args: unknown = {}) => judgedByApp(toolsCall(name, args) as never, bot);

  it("only those that a grant or a scope judges by a tool's app", () => {
    const batch = { tools: [{ tool_slug: "GMAIL_SEND_EMAIL", arguments: {} }] };
    for (const bot of [grants, scopes]) {
      expect(needs("GMAIL_SEND_EMAIL", bot)).toBe(true);
      expect(needs(COMPOSIO_MULTI_EXECUTE_TOOL, bot, batch)).toBe(true);
      for (const name of ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MANAGE_CONNECTIONS", "COMPOSIO_REMOTE_WORKBENCH"]) expect(needs(name, bot)).toBe(false);
      expect(judgedByApp({ jsonrpc: "2.0", id: 1, method: "tools/list" } as never, bot)).toBe(false);
    }
    // Scopes judge an app's own connection call by its name; grants pass it.
    expect(needs("GMAIL_MANAGE_CONNECTIONS", scopes)).toBe(true);
    expect(needs("GMAIL_MANAGE_CONNECTIONS", grants)).toBe(false);
    expect(needs("GMAIL_SEND_EMAIL", {})).toBe(false);
  });
});

describe("refusal text", () => {
  it("names the refused tools and the person, never the grants", () => {
    const grants: Record<string, ConnectorToolGrant> = {
      gmail: { tools: "*" },
      slack: { tools: ["SLACK_POST_MESSAGE"] },
    };
    const verdict = evaluateConnectorTools(["SLACK_CREATE_CHANNEL"], grants);
    const text = connectorRefusalText(verdict.denials);
    expect(text).toContain("SLACK_CREATE_CHANNEL");
    expect(text).toContain("Ask the person");
    // Enumerating what the bot could have called teaches it to probe.
    expect(text).not.toContain("SLACK_POST_MESSAGE");
    expect(text).not.toContain("GMAIL");
  });

  it("names every refused tool in a batch", () => {
    const text = connectorRefusalText([
      { tool: "SLACK_CREATE_CHANNEL", service: "slack", onGrantedService: true },
      { tool: "NOTION_CREATE_PAGE", service: "notion", onGrantedService: false },
    ]);
    expect(text).toContain("SLACK_CREATE_CHANNEL");
    expect(text).toContain("NOTION_CREATE_PAGE");
    expect(text).toContain("are not granted");
  });

  it("explains an unrecognized shape without pointing at any tool list", () => {
    const text = connectorUnrecognizedText(COMPOSIO_MULTI_EXECUTE_TOOL, "the tools list was empty");
    expect(text).toContain(COMPOSIO_MULTI_EXECUTE_TOOL);
    expect(text).toContain("the tools list was empty");
    expect(text).toContain("Ask the person");
  });
});
