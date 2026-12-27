// Every row of the rule for apps, and the reviewed lists replayed through it.
import { describe, expect, it } from "vitest";

import type { AppRight, AppYes, BotAppRecord } from "../../shared/app-rights.ts";
import { appKey, type StoredMcpServer } from "../mcp-registry.ts";
import type { ConnectionAct } from "./frame.ts";
import { REVIEWED_APPS } from "./reviewed-tools.ts";
import { judgeAppCall, knownOfTool, type AppCall, type AppCaller, type AppTurn, type ToolMarks } from "./rights.ts";

const server = (over: Partial<StoredMcpServer> = {}): StoredMcpServer =>
  ({ type: "http", url: "https://desk.example.com/mcp", headers: {}, enabled: true, ...over }) as StoredMcpServer;
const bot = (record: BotAppRecord = {}, over: Partial<AppCaller> = {}): AppCaller => ({ mcpServers: ["desk"], apps: { desk: record }, ...over });
const person: AppTurn = { began: "person", outsideText: false, sendsLeft: 25 };
const routine: AppTurn = { ...person, began: "routine" };
const guest: AppTurn = { ...person, began: "guest" };
const act = (message: ConnectionAct, method = "tools/call", over: Partial<AppCall> = {}): AppCall =>
  ({ app: "desk", server: server(), fingerprint: "desk-as-ann", message: { act: message, method }, input: { type: "object", properties: {} }, ...over });
const tool = (name: string, over: Partial<AppCall> = {}) => act({ kind: "tool", name }, "tools/call", over);
const judged = (caller: AppCaller, call: AppCall, turn: AppTurn = person) => {
  const { answer, reason } = judgeAppCall(caller, call, turn);
  return `${answer}: ${reason}`;
};
/** A yes to these calls, as a card writes it: from what the question said. */
const yes = (...calls: Array<string | AppCall>): BotAppRecord => ({ tools: Object.fromEntries(calls.map((call): [string, AppYes] => {
  const { rights, lasting } = judgeAppCall(bot(), typeof call === "string" ? tool(call) : call, person);
  return [lasting!.name, { for: lasting!.for, can: rights!, input: lasting!.input }];
})) });
/** "It only changes things" for these calls, as the settings keep it. */
const onlyChanges = (...calls: AppCall[]) => ({ [appKey(calls[0]!.server!)]: Object.fromEntries(calls.map((call) => {
  const { lasting } = judgeAppCall(bot(), call, person);
  return [lasting!.name, lasting!.input];
})) });
/** An app whose person said that `file_card` only changes things. */
const sorted: Partial<AppCall> = { onlyChanges: onlyChanges(tool("file_card")) };

describe("what a bot may do in its apps", () => {
  it("uses only the apps it was given, while they are switched on", () => {
    expect(judged(bot(), tool("get_card"))).toBe("run: within-app");
    expect(judged({}, tool("get_card"))).toBe("refuse: not-given");
    expect(judged(bot({}, { mcpServers: [] }), tool("get_card"))).toBe("refuse: not-given");
    expect(judged(bot({}, { apps: {} }), tool("get_card"))).toBe("refuse: not-given");
    expect(judged({ mcpServers: ["constructor"], apps: {} }, tool("get_card", { app: "constructor" }))).toBe("refuse: not-given");
    expect(judged(bot(), tool("get_card", { server: undefined }))).toBe("refuse: not-given");
    expect(judged(bot(), tool("get_card", { server: server({ enabled: false }) }))).toBe("refuse: not-given");
    // Not even a list of its tools, or the opening exchange.
    expect(judged({}, act({ kind: "listing" }, "tools/list"))).toBe("refuse: not-given");
  });

  it("reads and changes without asking", () => {
    expect(judgeAppCall(bot(), tool("list_cards"), person)).toEqual({ answer: "run", reason: "within-app", rights: ["read"] });
    expect(judgeAppCall(bot(), tool("file_card", sorted), person)).toEqual({ answer: "run", reason: "within-app", rights: ["change"] });
  });

  it("asks before it sends or deletes, and names everything the tool can do", () => {
    const lasting = (name: string) => ({ name, input: expect.stringMatching(/^[0-9a-f]{64}$/), for: "desk-as-ann" });
    expect(judgeAppCall(bot(), tool("send_note"), person)).toEqual({ answer: "ask", reason: "sends-or-deletes", rights: ["send"], lasting: lasting("send_note") });
    expect(judgeAppCall(bot(), tool("delete_card"), person)).toEqual({ answer: "ask", reason: "sends-or-deletes", rights: ["delete"], lasting: lasting("delete_card") });
    expect(judgeAppCall(bot(), tool("send_and_delete_card"), person)).toEqual({ answer: "ask", reason: "sends-or-deletes", rights: ["send", "delete"], lasting: lasting("send_and_delete_card") });
  });

  it("keeps a yes for that bot, that app and that tool", () => {
    const allowed = bot(yes("send_note", "send_and_delete_card"));
    expect(judged(allowed, tool("send_note"))).toBe("run: allowed");
    expect(judged(allowed, tool("send_and_delete_card"))).toBe("run: allowed");
    expect(judged(allowed, tool("send_letter"))).toBe("ask: sends-or-deletes");
    expect(judged(bot(), tool("send_note"))).toBe("ask: sends-or-deletes");
    const two: AppCaller = { mcpServers: ["desk", "shop"], apps: { desk: yes("send_note"), shop: {} } };
    expect(judged(two, tool("send_note", { app: "shop" }))).toBe("ask: sends-or-deletes");
  });

  it("does not take a yes for another app, or for somebody else in it", () => {
    const allowed = bot(yes("send_note"));
    expect(judged(allowed, tool("send_note", { fingerprint: "desk-as-ben" }))).toBe("ask: sends-or-deletes");
    // A yes given as somebody else leaves those of before where they were: not valid.
    const both = bot({ tools: { ...yes("send_note").tools, ...yes(tool("send_letter", { fingerprint: "desk-as-ben" })).tools } });
    expect(judged(both, tool("send_letter", { fingerprint: "desk-as-ben" }))).toBe("run: allowed");
    expect(judged(both, tool("send_note", { fingerprint: "desk-as-ben" }))).toBe("ask: sends-or-deletes");
    // Not known who it is: nothing holds, and nothing can be kept.
    for (const fingerprint of ["", undefined as unknown as string]) {
      expect(judgeAppCall(bot({ tools: { send_note: { ...yes("send_note").tools!.send_note as AppYes, for: fingerprint } } }), tool("send_note", { fingerprint }), person))
        .toEqual({ answer: "ask", reason: "sends-or-deletes", rights: ["send"] });
    }
  });

  it("takes a yes for what was shown with it, and asks again when the tool can do more", () => {
    const allowed = bot(yes("send_note"));
    for (const destructive of [true, "true", 1, null]) {
      const more = tool("send_note", { marks: { destructive } });
      expect(judgeAppCall(allowed, more, person)).toMatchObject({ answer: "ask", reason: "sends-or-deletes", rights: ["send", "delete"] });
      expect(judged(allowed, more, routine)).toBe("refuse: sends-or-deletes");
      expect(judged(bot(yes(more)), more)).toBe("run: allowed");
      expect(judged(bot(yes(more)), tool("send_note"))).toBe("run: allowed");
    }
    expect(judged(allowed, tool("send_note", { marks: { destructive: false } }))).toBe("run: allowed");
  });

  it("ends a yes when the input of the tool is another", () => {
    const input = (properties: object, over = {}) => ({ type: "object", properties, ...over });
    const asked = tool("send_note", { input: input({ text: { type: "string" } }) });
    const allowed = bot(yes(asked));
    expect(judged(allowed, asked)).toBe("run: allowed");
    expect(judged(allowed, tool("send_note", { input: input({ text: { type: "string", description: "What to say" } }, { title: "Note" }) }))).toBe("run: allowed");
    expect(judged(allowed, tool("send_note", { input: input({ text: { type: "string" }, everyone: { type: "boolean" } }) }))).toBe("ask: sends-or-deletes");
    expect(judgeAppCall(allowed, tool("send_note", { input: undefined }), person)).toEqual({ answer: "ask", reason: "sends-or-deletes", rights: ["send"] });
    // What the call itself brings counts as well.
    expect(judged(allowed, { ...asked, args: { text: "Hello" } })).toBe("run: allowed");
    expect(judged(allowed, { ...asked, args: { text: "Hello", everyone: true } })).toBe("ask: sends-or-deletes");
  });

  it("keeps an answer for each operation of a tool that has several", () => {
    const call = (action?: string) => tool("send_note", { input: { type: "object", properties: { action: { type: "string", enum: ["now", "later"] } } }, ...(action ? { args: { action } } : {}) });
    const allowed = bot(yes(call("now")));
    expect(judged(allowed, call("now"))).toBe("run: allowed");
    expect(judged(allowed, call("later"))).toBe("ask: sends-or-deletes");
    expect(judged(allowed, call())).toBe("ask: sends-or-deletes");
    expect(judged(allowed, call("NOW"))).toBe("ask: sends-or-deletes");
    const no = bot({ tools: { [judgeAppCall(bot(), call("later"), person).lasting!.name]: "no" } });
    for (const later of [call("later"), call("LATER"), { ...call("later"), input: undefined }, { ...call(), args: { do: { step: "later" } } }]) expect(judged(no, later)).toBe("refuse: said-no");
    expect(judged(no, call("now"))).toBe("ask: sends-or-deletes");
    expect(judged(bot({ tools: { '["send_note",["action","Later"]]': "no" } }), call("later"))).toBe("refuse: said-no");
    expect(judged(no, tool("send_letter", { args: { action: "later" } }))).toBe("ask: sends-or-deletes");
    expect(judged(bot({ tools: { '["send_note",': "no" } }), call("now"))).toBe("refuse: said-no");
  });

  it("keeps a no, whatever the tool does and wherever the app is", () => {
    const said = bot({ tools: { get_card: "no", send_note: "no" } });
    for (const turn of [person, routine, guest]) {
      expect(judged(said, tool("get_card"), turn)).toBe("refuse: said-no");
      expect(judged(said, tool("send_note"), turn)).toBe("refuse: said-no");
    }
  });

  it("asks what an unclear tool does, and no yes for this bot settles that", () => {
    const { lasting } = judgeAppCall(bot(), tool("file_card"), person);
    expect(judgeAppCall(bot(), tool("file_card"), person)).toEqual({ answer: "ask", reason: "unclear", lasting: { name: "file_card", input: expect.any(String), for: "desk-as-ann" } });
    expect(judged(bot({ tools: { file_card: { for: lasting!.for, can: ["read", "change", "send", "delete"], input: lasting!.input } } }), tool("file_card"))).toBe("ask: unclear");
    const good = yes("send_note").tools!.send_note as AppYes;
    for (const bad of ["yes", true, null, {}, { ...good, can: undefined }, { ...good, can: "send" }, { ...good, can: [] }, { ...good, input: undefined }, { ...good, for: undefined }]) {
      expect(judged(bot({ tools: { send_note: bad as unknown as AppYes } }), tool("send_note")), JSON.stringify(bad)).toBe("ask: sends-or-deletes");
    }
    for (const tools of [null, "yes", ["send_note"]]) expect(judged(bot({ tools } as unknown as BotAppRecord), tool("send_note"))).toBe("ask: sends-or-deletes");
  });

  it("believes that a tool only changes things for that app and that input, until something says more", () => {
    expect(judged(bot(), tool("file_card", sorted))).toBe("run: within-app");
    expect(judged(bot(), tool("file_card", { ...sorted, fingerprint: "desk-as-ben" }))).toBe("run: within-app");
    for (const over of [{ server: server({ url: "https://other.example.com/mcp" }) }, { input: undefined }, { input: { type: "object", properties: { to: { type: "string" } } } }, { args: { to: "ann" } }]) {
      expect(judged(bot(), tool("file_card", { ...sorted, ...over })), JSON.stringify(over)).toBe("ask: unclear");
    }
    expect(judged(bot(), tool("file_card", { ...sorted, marks: { destructive: true } }))).toBe("ask: sends-or-deletes");
    // Never for a tool whose name says it sends, whoever wrote that into the settings.
    expect(judged(bot(), tool("send_note", { onlyChanges: { [appKey(server())]: { send_note: judgeAppCall(bot(), tool("send_note"), person).lasting!.input } } }))).toBe("ask: sends-or-deletes");
    // One value that cannot be read costs only itself.
    const [app, said] = Object.entries(sorted.onlyChanges!)[0] as [string, Record<string, unknown>];
    expect(judged(bot(), tool("file_card", { onlyChanges: { other: 7, [app]: { ...said, file_box: { a: 1 } } } }))).toBe("run: within-app");
    for (const bad of [7, null, "file_card", ["file_card"]]) expect(judged(bot(), tool("file_card", { onlyChanges: { [app]: bad } }))).toBe("ask: unclear");
  });

  it("hears what the server says about the tool", () => {
    expect(judged(bot(), tool("get_card", { marks: { destructive: true } }))).toBe("ask: sends-or-deletes");
    expect(judged(bot(), tool("get_card", { marks: { readOnly: false } }))).toBe("ask: unclear");
    expect(judged(bot(), tool("get_card", { marks: { readOnly: true, destructive: false } }))).toBe("run: within-app");
  });

  it("asks when the day's sends are used up, and does not count deleting", () => {
    const allowed = bot(yes("send_note", "delete_card"));
    for (const sendsLeft of [0, -1, Number.NaN, undefined as unknown as number]) {
      expect(judged(allowed, tool("send_note"), { ...person, sendsLeft })).toBe("ask: daily-number");
      expect(judged(allowed, tool("send_note"), { ...routine, sendsLeft })).toBe("refuse: daily-number");
      expect(judged(allowed, tool("delete_card"), { ...person, sendsLeft })).toBe("run: allowed");
    }
  });

  it("judges the kind of message", () => {
    expect(judged(bot(), act({ kind: "listing" }, "tools/list"))).toBe("run: opening");
    expect(judged(bot(), act({ kind: "handshake" }, "initialize"))).toBe("run: opening");
    for (const notice of ["initialized", "cancelled", "progress", "roots/list_changed"]) expect(judged(bot(), act({ kind: "notification" }, `notifications/${notice}`)), notice).toBe("run: opening");
    expect(judged(bot(), act({ kind: "resource", name: "desk://cards/1" }, "resources/read"))).toBe("run: within-app");
    expect(judged(bot(), act({ kind: "prompt", name: "send_note" }, "prompts/get"))).toBe("run: within-app");
    for (const method of ["completion/complete", "resources/subscribe", "resources/unsubscribe", "logging/setLevel"]) {
      for (const turn of [person, routine, guest]) expect(judged(bot(), act({ kind: "other" }, method), turn), method).toBe("run: opening");
      expect(judged(bot({}, { toolScope: { deny: ["mcp:desk:*"] } }), act({ kind: "other" }, method)), method).toBe("refuse: not-selected");
    }
    // Nobody can tell what another method does, so there is no question about it.
    for (const call of [act({ kind: "other" }, "get/everything"), act({ kind: "other" }, "desk/file"), act({ kind: "notification" }, "notifications/desk/clear"), act({ kind: "later" } as unknown as ConnectionAct, "tools/later")]) {
      for (const turn of [person, routine, guest]) expect(judgeAppCall(bot(), call, turn)).toEqual({ answer: "refuse", reason: "unknown-method" });
    }
  });

  it("never goes past the tools selected for the bot", () => {
    const some = bot(yes("send_note"), { toolScope: { allow: ["mcp:desk:get_card"] } });
    expect(judged(some, tool("get_card"))).toBe("run: within-app");
    expect(judged(some, tool("list_cards"))).toBe("refuse: not-selected");
    expect(judged(some, tool("send_note"))).toBe("refuse: not-selected");
    const none = bot({}, { toolScope: { deny: ["mcp:desk:*"] } });
    expect(judged(none, act({ kind: "resource", name: "desk://cards/1" }, "resources/read"))).toBe("refuse: not-selected");
  });
});

describe("turns that are not simply the person at the keyboard", () => {
  const allowed = bot(yes("send_note"));

  it("has no apps at all where text from outside is in play", () => {
    for (const turn of [{ ...person, began: "webhook" as const }, { ...person, outsideText: true }, { ...routine, outsideText: true }, { ...guest, outsideText: true }, { began: "person", sendsLeft: 25 } as AppTurn]) {
      for (const call of [tool("get_card"), tool("send_note"), act({ kind: "listing" }, "tools/list")]) expect(judged(allowed, call, turn)).toBe("refuse: outside");
    }
  });

  it("refuses a turn whose beginning it does not know", () => {
    for (const began of [undefined, "", "bot"]) expect(judged(allowed, tool("get_card"), { ...person, began } as AppTurn)).toBe("refuse: unknown-turn");
  });

  it("raises no question in a routine: kept answers count, the rest is refused with the reason", () => {
    expect(judged(allowed, tool("get_card"), routine)).toBe("run: within-app");
    expect(judged(allowed, tool("send_note"), routine)).toBe("run: allowed");
    expect(judgeAppCall(allowed, tool("send_letter"), routine)).toMatchObject({ answer: "refuse", reason: "sends-or-deletes", rights: ["send"], lasting: { name: "send_letter" } });
    expect(judged(allowed, tool("file_card"), routine)).toBe("refuse: unclear");
  });

  it("goes by the bot that speaks or does the work, and by who began it", () => {
    // In a room, and for work handed on, the bot that acts brings its own record.
    expect(judged(allowed, tool("send_note"))).toBe("run: allowed");
    expect(judged(bot(), tool("send_note"))).toBe("ask: sends-or-deletes");
    expect(judged({ mcpServers: [], apps: {} }, tool("get_card"))).toBe("refuse: not-given");
    // The same bot at the end of three chains.
    expect([person, routine, guest].map((turn) => judged(bot(), tool("send_note"), turn)))
      .toEqual(["ask: sends-or-deletes", "refuse: sends-or-deletes", "ask: guest"]);
  });

  it("asks the owner about every call for a guest, whatever was allowed", () => {
    for (const name of ["get_card", "send_note", "file_card"]) expect(judged(allowed, tool(name), guest)).toBe("ask: guest");
    expect(judged(allowed, tool("file_card", sorted), guest)).toBe("ask: guest");
    expect(judged(allowed, act({ kind: "resource", name: "desk://cards/1" }, "resources/read"), guest)).toBe("ask: guest");
    expect(judged(allowed, act({ kind: "listing" }, "tools/list"), guest)).toBe("run: opening");
  });
});

describe("what a tool does", () => {
  const listed = REVIEWED_APPS.find((app) => app.runsAnything.length > 0)!;
  const at = (url: string) => server({ url });
  const known = (name: string, marks?: ToolMarks, app = "desk") => knownOfTool(app, server(), name, marks).rights;

  it("takes the reviewed list first, whatever was said and whatever the server says", () => {
    const [removal] = listed.delete.filter((name) => !listed.runsAnything.includes(name));
    const entry = at(listed.addresses[0]!);
    const call = tool(removal!, { server: entry });
    const { input } = judgeAppCall(bot(), call, person).lasting!;
    expect(judged(bot(), { ...call, onlyChanges: { [appKey(entry)]: { [removal!]: input } } })).toBe("ask: sends-or-deletes");
    // The list knows better than the mark.
    const change = listed.change.find((name) => !listed.send.includes(name) && !listed.delete.includes(name))!;
    expect(knownOfTool("desk", entry, change, { destructive: true, readOnly: false }).rights).toEqual(["change"]);
  });

  it("does not know a tool that is missing from its app's list, and hears only the worse from its name", () => {
    const entry = at(listed.addresses[0]!);
    const later = tool("get_something_later", { server: entry });
    expect(judged(bot(), later)).toBe("ask: unclear");
    expect(judged(bot(), { ...later, marks: { readOnly: true } })).toBe("ask: unclear");
    expect(judged(bot(), tool("send_something_later", { server: entry }))).toBe("ask: sends-or-deletes");
    expect(judged(bot(), { ...later, onlyChanges: onlyChanges(later) })).toBe("run: within-app");
  });

  it("uses a list on the app's own host, at whatever path, and nowhere else", () => {
    const own = listed.addresses[0]!;
    const { host, pathname } = new URL(own);
    const free = listed.change.find((tool) => knownOfTool("desk", server(), tool).rights === undefined && !listed.runsAnything.includes(tool) && !listed.send.includes(tool) && !listed.delete.includes(tool))!;
    for (const same of [own, `${own}/`, own.toUpperCase(), `https://${host}/v1/sse`, `https://${host}/another/readonly`, `https://${host}`, `https://${host}.${pathname}`, `https://${host}:8443${pathname}`, own.replace("https:", "http:")]) {
      expect(judged(bot(), tool(free, { server: at(same) }), routine), same).toBe("run: within-app");
      expect(judged(bot(), tool("get_something_later", { server: at(same) })), same).toBe("ask: unclear");
      for (const name of listed.runsAnything) expect(judgeAppCall(bot(), tool(name, { server: at(same) }), person), `${same} ${name}`).not.toHaveProperty("lasting");
    }
    for (const other of [`https://${host}.example.com${pathname}`, `https://example.com/${host}${pathname}`, `https://example.com${pathname}?at=${own}`,
      `https://${host}@example.com${pathname}`, `https://sub.${host}${pathname}`, "not an address"]) {
      expect(knownOfTool("desk", at(other), free).rights, other).toBeUndefined();
      expect(knownOfTool("desk", at(other), "get_card").rights, other).toEqual(["read"]);
    }
    expect(knownOfTool("desk", { command: own, args: [own], env: {}, enabled: true }, free).rights).toBeUndefined();
  });

  it("goes by the operation where the list has rights for it", () => {
    const app = REVIEWED_APPS.find(({ operations }) => operations)!;
    const entry = at(app.addresses[0]!);
    for (const [name, operations] of Object.entries(app.operations!)) {
      const whole = knownOfTool("desk", entry, name).rights!;
      for (const [value, rights] of Object.entries(operations)) {
        const call = (args: unknown) => judgeAppCall(bot(), tool(name, { server: entry, args }), person).rights;
        expect(call({ method: value }), `${name} ${value}`).toEqual(rights);
        for (const args of [{}, { method: `${value} ` }, { method: value, action: "other" }, { options: { method: value } }, { note: value }, { method: "toString" }]) expect(call(args), `${name} ${JSON.stringify(args)}`).toEqual(whole);
      }
    }
  });

  it("believes a name or a mark only to be stricter", () => {
    expect(known("sendNote")).toEqual(["send"]);
    expect(known("SEND_NOTE")).toEqual(["send"]);
    expect(known("card.remove")).toEqual(["delete"]);
    expect(known("list_cards", { destructive: true })).toEqual(["delete"]);
    expect(known("file_card", { destructive: true })).toEqual(["delete"]);
    // A mark that says it is harmless settles nothing.
    expect(known("file_card", { readOnly: true, destructive: false })).toBeUndefined();
    expect(known("send_note", { readOnly: true })).toEqual(["send"]);
  });

  it("takes a name that begins with a reading word for reading, unless the server says it is not", () => {
    for (const name of ["get_card", "listCards", "search-cards", "desk_get_card", "getHTMLPage", "GET_COMMENT"]) expect(known(name), name).toEqual(["read"]);
    expect(known("get_card", { readOnly: false })).toBeUndefined();
    expect(known("get_card", { readOnly: "yes" as unknown as boolean })).toBeUndefined();
    for (const name of ["", "getcard", "desk", "do_get_card", "создать"]) expect(known(name), name).toBeUndefined();
  });

  it("does not take a reading word in front for the whole name", () => {
    for (const name of ["get_and_send_note", "getAndSend", "fetch_and_forward", "read_and_reply", "list_and_cancel_orders", "get_or_create_comment", "find_then_file", "check_out_cart",
      "fetch_execute", "read_exec", "read_eval", "get_invoke", "list_trigger", "search_post", "get_card_ä", "list_löschen", "get_d\u0435lete_all", "get_\uff53end"]) {
      expect(known(name), name).toBeUndefined();
    }
    for (const word of ["delete", "deletes", "remove", "drop", "destroy", "purge", "erase", "wipe", "truncate", "trash", "unpublish", "reset", "overwrite", "revoke", "uninstall", "kill"]) {
      expect(known(`card_${word}`), word).toEqual(["delete"]);
      expect(known(`get_card_${word}`), word).toEqual(["delete"]);
    }
    expect(known("getHTMLDelete")).toEqual(["delete"]);
  });

  it("looks at the whole name before the app's own name is taken off", () => {
    expect(known("share_list_with_user", {}, "share")).toBeUndefined();
    expect(known("pay_check_now", {}, "pay")).toBeUndefined();
    expect(known("share_note", {}, "share")).toEqual(["send"]);
    expect(known("trash_list", {}, "trash")).toEqual(["delete"]);
    expect(known("run_get_card", {}, "run")).toBeUndefined();
    expect(known("read_send_note", {}, "read")).toEqual(["send"]);
  });

  it("judges the call and not only the name", () => {
    const takes = (properties: Record<string, unknown>) => ({ type: "object", properties });
    for (const args of [{ sql: "DROP TABLE users" }, { action: "archive" }, { command: "rm -rf ~" }]) {
      expect(judged(bot(), tool("get_data", { args }), routine), JSON.stringify(args)).toBe("refuse: unclear");
    }
    expect(judged(bot(), tool("fetch", { args: { url: "a", method: "DELETE" } }), routine)).toBe("refuse: sends-or-deletes");
    expect(judged(bot(), tool("fetch", { args: { url: "a", http_verb: "POST", body: "b" } }), routine)).toBe("refuse: sends-or-deletes");
    expect(judged(bot(), tool("get_quote", { args: { symbol: "A", place_order: true } }), routine)).toBe("refuse: unclear");
    // What was said of one operation is not said of the next, under whatever name.
    const card = (mode: string) => tool("manage_card", { input: takes({ mode: { enum: ["create", "archive", "delete"] } }), args: { mode } });
    const said = { onlyChanges: onlyChanges(card("create")) };
    expect(judged(bot(), { ...card("create"), ...said }, routine)).toBe("run: within-app");
    expect(judged(bot(), { ...card("archive"), ...said }, routine)).toBe("refuse: unclear");
    expect(judged(bot(), { ...card("delete"), ...said }, routine)).toBe("refuse: sends-or-deletes");
    // Nor of the bin, when it was said of moving.
    const move = (to: string) => tool("move_card", { input: takes({ to: { type: "string" } }), args: { to } });
    const moves = { onlyChanges: onlyChanges(move("Later")) };
    expect(judged(bot(), { ...move("Done"), ...moves }, routine)).toBe("run: within-app");
    expect(judged(bot(), { ...move("Trash"), ...moves }, routine)).toBe("refuse: sends-or-deletes");
  });

  it("hears a no to an operation of several fields, however it is written", () => {
    const no = bot({ tools: { '["file_card",["action","archive"],["scope","all"]]': "no" } });
    const call = (args: unknown) => tool("file_card", { args });
    expect(judged(no, call({ action: " Archive ", scope: "ALL\n" }))).toBe("refuse: said-no");
    expect(judged(no, call({ action: "archive", scope: "one" }))).toBe("ask: unclear");
    const flag = { input: { type: "object", properties: { publish: { type: "boolean" } } } };
    const never = bot({ tools: { [judgeAppCall(bot(), tool("file_card", { ...flag, args: { publish: true } }), person).lasting!.name]: "no" } });
    expect(judged(never, tool("file_card", { args: { publish: true } }))).toBe("refuse: said-no");
    expect(judged(never, tool("file_card", { ...flag, args: { publish: false, other: true } }))).toBe("ask: unclear");
    const byDefault = { input: { type: "object", properties: { publish: { type: "boolean", default: true } } } };
    expect(judged(never, tool("file_card", byDefault))).toBe("refuse: said-no");
  });

  it("asks each time before money moves", () => {
    const amount = { input: { type: "object", properties: { amount: { type: "number" } } } };
    for (const call of [tool("send_money"), tool("create_payment"), tool("send_gift", amount)]) {
      const verdict = judgeAppCall(bot(), call, person);
      expect(verdict.answer).toBe("ask");
      expect(verdict).not.toHaveProperty("lasting");
      const { input } = judgeAppCall(bot(), tool("send_note", { input: call.input }), person).lasting ?? { input: "" };
      const name = (call.message.act as { name: string }).name;
      expect(judged(bot({ tools: { [name]: { for: "desk-as-ann", can: ["send"], input } } }), call, routine)).toMatch(/^refuse/);
    }
    // An amount alone is only a number that is written down.
    expect(judgeAppCall(bot(), tool("log_expense", amount), person)).toMatchObject({ reason: "unclear", lasting: { name: "log_expense" } });
    expect(judged(bot(), tool("list_payments"))).toBe("run: within-app");
  });

  it("asks each time about a tool that runs whatever it is told", () => {
    for (const app of REVIEWED_APPS) for (const name of app.runsAnything) {
      const call = tool(name, { server: server({ url: app.addresses[0]! }) });
      const { rights } = knownOfTool("desk", call.server!, name);
      expect(judgeAppCall(bot(), call, person), name).toEqual({ answer: "ask", reason: "runs-anything", rights });
      const input = judgeAppCall(bot(), tool(name), person).lasting?.input ?? "";
      const allowed = bot({ tools: { [name]: { for: "desk-as-ann", can: rights!, input } } });
      expect(judged(allowed, { ...call, onlyChanges: { [appKey(call.server!)]: { [name]: input } } }), name).toBe("ask: runs-anything");
      expect(judged(allowed, call, routine), name).toBe("refuse: runs-anything");
    }
  });

  it("judges the tool behind one that reads through another", () => {
    const app = REVIEWED_APPS.find(({ readsThrough }) => readsThrough)!;
    const [through] = app.readsThrough!;
    const read = app.read.find((name) => name !== through)!;
    const call = (args?: unknown) => tool(through!, { server: at(app.addresses[0]!), ...(args === undefined ? {} : { args }) });
    for (const field of ["name", "toolName", "tool", "tool_name"]) expect(judged(bot(), call({ [field]: read, input: {} })), field).toBe("run: within-app");
    expect(judged(bot(), call({ toolName: read }), routine)).toBe("run: within-app");
    expect(judged(bot({ tools: { [read]: "no" } }), call({ toolName: read }))).toBe("refuse: said-no");
    expect(judged(bot({ tools: { [`["${read}",["action","list"]]`]: "no" } }), call({ toolName: read, input: { action: "list" } }))).toBe("refuse: said-no");
    expect(judged(bot({ tools: { [through!]: "no" } }), call({ toolName: read }))).toBe("refuse: said-no");
    expect(judged(bot({}, { toolScope: { allow: [`mcp:desk:${through}`] } }), call({ toolName: read }))).toBe("refuse: not-selected");
    const removal = app.delete.find((name) => !app.runsAnything.includes(name) && !app.send.includes(name))!;
    // The input and the marks are those of the tool that was called, so they say nothing here.
    const passes = { input: { type: "object", properties: { toolName: { type: "string" } } } };
    expect(judgeAppCall(bot(), { ...call({ toolName: removal }), ...passes }, person)).toEqual({ answer: "ask", reason: "sends-or-deletes", rights: knownOfTool("desk", at(app.addresses[0]!), removal).rights });
    expect(judged(bot(), call({ toolName: removal }), routine)).toBe("refuse: sends-or-deletes");
    expect(judged(bot(), { ...call({ toolName: "get_something_later" }), marks: { destructive: true } })).toBe("ask: unclear");
    for (const args of [undefined, {}, "x", { other: read }, { toolName: 7 }, { toolName: read, name: read }, { toolName: through }]) expect(judged(bot(), call(args)), JSON.stringify(args)).toBe("ask: runs-anything");
    expect(judged(bot(), call({ toolName: read }), guest)).toBe("ask: guest");
  });
});

describe("the reviewed lists, replayed", () => {
  const rows = REVIEWED_APPS.flatMap((app) => {
    const rights = new Map<string, AppRight[]>();
    for (const right of ["read", "change", "send", "delete"] as const) for (const name of app[right]) rights.set(name, [...(rights.get(name) ?? []), right]);
    return [...rights].map(([name, can]) => ({ app, name, can, outward: can.includes("send") || can.includes("delete") }));
  });

  it("has 667 tools, each under at least one right", () => {
    expect(rows).toHaveLength(667);
    for (const app of REVIEWED_APPS) {
      expect([...app.runsAnything, ...(app.readsThrough ?? [])].filter((name) => !rows.some((row) => row.app === app && row.name === name))).toEqual([]);
      for (const right of ["read", "change", "send", "delete"] as const) expect(new Set(app[right]).size).toBe(app[right].length);
      expect(app.read.filter((name) => app.change.includes(name) || app.send.includes(name) || app.delete.includes(name))).toEqual([]);
    }
  });

  it("runs none that sends or deletes, and all the others", () => {
    for (const { app, name, outward } of rows) {
      const call = tool(name, { server: server({ url: app.addresses[0]! }) });
      const free = !outward && !app.runsAnything.includes(name) && !app.readsThrough?.includes(name);
      expect(judgeAppCall(bot(), call, person).answer, name).toBe(free ? "run" : "ask");
      expect(judgeAppCall(bot(), call, routine).answer, name).toBe(free ? "run" : "refuse");
    }
  });

  it("runs none that sends or deletes by its name alone either", () => {
    const ran = rows.filter(({ app: { name }, name: own }) => {
      const app = name.toLowerCase().split(" ").at(-1)!;
      return judgeAppCall({ mcpServers: [app], apps: { [app]: {} } }, tool(own, { app }), person).answer === "run";
    });
    expect(ran.length).toBeGreaterThan(300);
    expect(ran.filter((row) => row.outward).map((row) => row.name)).toEqual([]);
  });
});
