// @vitest-environment happy-dom
// Connecting an app from its card: it is added, the sign-in succeeds, its tools
// are listed once, and only then it is switched on. The same for every app that
// connects directly, so each of them is run through it.
import { mcpOAuthRedirectUri } from "../../shared/app-registrations";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DIRECT_APPS, type DirectApp } from "@/lib/direct-apps";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({
  api: vi.fn(),
  runMcpSignIn: vi.fn(),
  config: null as unknown,
}));
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: fixture.config, bots: [] }, dispatch: vi.fn() }),
}));
vi.mock("@/state/app-store", async (original) => ({
  ...(await original<typeof import("@/state/app-store")>()),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/lib/mcp-sign-in", async (original) => ({
  ...(await original<typeof import("@/lib/mcp-sign-in")>()),
  runMcpSignIn: fixture.runMcpSignIn,
}));
vi.mock("@/lib/copy-text", async (original) => ({ ...(await original<typeof import("@/lib/copy-text")>()), copyText: vi.fn(async () => "copied") }));
vi.mock("@/lib/app-links", () => ({ openExternalLink: vi.fn(async () => {}) }));
vi.mock("@/lib/mcp-servers", async (original) => ({ ...(await original<typeof import("@/lib/mcp-servers")>()), updateMcpServers: vi.fn() }));

import { openExternalLink } from "@/lib/app-links";
import * as stubbedStore from "@/state/store";
import { serveFromApi } from "@/testing/fake-api";
import { copyText } from "@/lib/copy-text";
import { useMcpConnections } from "@/lib/use-mcp-connections";
import { DirectAppCard } from "./DirectAppCard";
import { McpServersPanel } from "./McpServersPanel";

const RETURN = "http://127.0.0.1:20000/mcp-oauth/callback";
type Saved = { name: string; type: string; url: string; headerKeys: string[]; enabled: boolean; auth?: string; oauth?: { clientId: string; clientSecretConfigured?: boolean; scopes?: string[]; redirectUri?: string } };
const saved = (app: DirectApp, extra: Partial<Saved> = {}): Saved => ({ name: app.slug, type: "http", url: app.url, headerKeys: [], enabled: false, ...extra,
  ...(extra.oauth ? { oauth: { clientSecretConfigured: false, scopes: [], redirectUri: RETURN, ...extra.oauth } } : {}) });
const SIGNED_IN = { phase: "succeeded", flowId: "00000000-0000-4000-8000-000000000000", authorizationUrl: null };
const CLIENT_ID = "registered-by-me";
const CLIENT_SECRET = "only-for-the-app";
const [first, second] = [DIRECT_APPS[1]!, DIRECT_APPS[2]!];

let host: HTMLDivElement;
let root: Root;
/** what the installation has saved, changed by the requests below */
let list: Saved[];
let addRefusal: string | null;
let testRequest: { resolve: (value: unknown) => void; signal?: AbortSignal } | null;

const settle = () => act(async () => { for (let turn = 0; turn < 4; turn += 1) await new Promise((done) => setTimeout(done, 0)); });
const cards = (app: DirectApp) => [...host.querySelectorAll<HTMLElement>(`[data-app-tile="${app.slug}"]`)];
const button = (app: DirectApp, label: string) => [...cards(app)[0]!.querySelectorAll("button")].find((element) => element.textContent?.trim() === label)!;
const alerts = (app: DirectApp) => [...cards(app)[0]!.querySelectorAll('[role="alert"]')].map((element) => element.textContent);
const requests = (method: string) => fixture.api.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === method)
  .map(([path, init]) => [path, (init as RequestInit).body ? JSON.parse(String((init as RequestInit).body)) : undefined]);

/** One state for all cards, as on the Apps page; `shown` may name an app twice. */
function Page({ shown }: { shown: DirectApp[] }) {
  const connections = useMcpConnections();
  return createElement("div", null, shown.map((app, index) => createElement(DirectAppCard, { key: index, app, icon: null, connections })));
}
async function open(...shown: DirectApp[]) {
  await act(async () => root.render(createElement(Page, { shown })));
  await settle();
}
const press = async (app: DirectApp, label: string) => { await act(async () => button(app, label).click()); await settle(); };
const field = (app: DirectApp) => cards(app)[0]!.querySelector<HTMLInputElement>("[data-app-setup] input");
const secretField = (app: DirectApp) => cards(app)[0]!.querySelector<HTMLInputElement>('[data-app-setup] input[type="password"]');
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const enter = async (app: DirectApp, value: string, secret?: string) => {
  await type(field(app)!, value);
  if (secret !== undefined) await type(secretField(app)!, secret);
  await press(app, "Save and connect");
};
/** Connect, and for an app the person registers first also what it was given. */
const connect = async (app: DirectApp) => {
  await press(app, "Connect");
  if (field(app)) await enter(app, CLIENT_ID, app.setup!.secret ? CLIENT_SECRET : undefined);
};
/** A saved secret is never listed, only that there is one. */
const listed = ({ oauth, ...rest }: { oauth?: { clientId: string; clientSecret?: string | true; scopes?: string[] } }) => ({
  ...rest, ...(oauth ? { oauth: { clientId: oauth.clientId, clientSecretConfigured: oauth.clientSecret !== undefined, scopes: oauth.scopes ?? [], redirectUri: RETURN } } : {}),
});
const answer = async (value: unknown) => { await act(async () => testRequest!.resolve(value)); await settle(); };

beforeEach(() => {
  vi.clearAllMocks();
  setLocale("en");
  list = [];
  addRefusal = null;
  testRequest = null;
  fixture.config = null;
  serveFromApi(fixture.api);
  fixture.runMcpSignIn.mockImplementation(async (name: string) => {
    list = list.map((server) => (server.name === name ? { ...server, auth: "signed-in" } : server));
    return SIGNED_IN;
  });
  fixture.api.mockImplementation(async (path: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (path === "/api/mcp/servers" && !init) return { servers: list };
    if (path === "/api/mcp/servers" && init?.method === "POST") {
      if (addRefusal) throw new Error(addRefusal);
      list = [...list, { headerKeys: [], ...body, ...listed(body) }];
      return { servers: list };
    }
    const [, name, action] = /^\/api\/mcp\/servers\/([\w-]+)(?:\/(test|sign-out))?$/.exec(path) ?? [];
    if (action === "test") {
      return new Promise((resolve, reject) => {
        testRequest = { resolve, signal: init?.signal ?? undefined };
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      });
    }
    if (action === "sign-out") list = list.map((server) => (server.name === name ? { ...server, auth: "needs-sign-in" } : server));
    else if (init?.method === "PUT") {
      const { headers, ...rest } = body;
      list = list.map((server) => (server.name === name ? { ...server, ...rest, ...listed(rest), headerKeys: Object.keys(headers), auth: "needs-sign-in" } : server));
    }
    else if (init?.method === "PATCH") list = list.map((server) => (server.name === name ? { ...server, ...body } : server));
    else throw new Error(`unexpected ${init?.method ?? "GET"} ${path}`);
    return { servers: list };
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe.each(DIRECT_APPS.map((app) => [app.label, app] as const))("Connecting %s from its card", (label, app) => {
  it("adds it switched off for every bot, signs in, lists its tools and only then switches it on", async () => {
    await open(app);
    expect(button(app, "Connect").getAttribute("aria-label")).toBe(`Connect ${label}`);
    await connect(app);
    expect(requests("POST")[0]).toEqual(["/api/mcp/servers", { name: app.slug, type: "http", url: app.url, enabled: false, bots: "all", ...(app.setup && { oauth: { clientId: CLIENT_ID, ...(app.setup.secret ? { clientSecret: CLIENT_SECRET } : {}), scopes: app.setup.scopes, ...(app.setup.device ? { device: true } : {}) } }) }]);
    expect(fixture.runMcpSignIn.mock.calls[0]![0]).toBe(app.slug);
    expect(cards(app)[0]!.querySelector('[role="status"]')?.textContent).toContain(`Signed in. Loading ${label}’s tools…`);
    expect(cards(app)[0]!.textContent).not.toContain("Waiting");
    expect(button(app, "Cancel")).toBeTruthy();
    expect(requests("PATCH")).toEqual([]);

    await answer({ ok: true, tools: [{ name: "search" }] });
    expect(requests("PATCH")).toEqual([[`/api/mcp/servers/${app.slug}`, { enabled: true }]]);
    expect(button(app, "Disconnect").getAttribute("aria-label")).toBe(`Disconnect ${label}`);
    expect(alerts(app)).toEqual([]);
  });

  it("says in one line why the tools could not be loaded, and stays off", async () => {
    await open(app);
    for (const [answered, reason] of [
      [() => ({ ok: false, error: "The server did not answer in time." }), "The server did not answer in time."],
      // the test itself refused, and a proxy's reason that has no period of its own
      // the app refuses the sign-in it just gave: no longer a wish to sign in, a failure
      [() => ({ ok: false, auth: "required", error: "This server needs you to sign in." }), "This server needs you to sign in."],
      [() => Promise.reject(new Error("Two MCP connection tests are already running.")), "Two MCP connection tests are already running."],
      [() => Promise.reject(new Error("504 Gateway Timeout")), "504 Gateway Timeout."],
    ] as const) {
      await connect(app);
      await answer(answered());
      expect(alerts(app)).toEqual([`Signed in, but ${label}’s tools could not be loaded: ${reason} Please connect again to retry.`]);
    }
    expect(requests("PATCH")).toEqual([]);
    // every retry used the entry that was there
    expect(list).toHaveLength(1);
  });

  it("closes the request when the person cancels", async () => {
    await open(app);
    await connect(app);
    expect(testRequest?.signal?.aborted).toBe(false);
    await press(app, "Cancel");
    expect(testRequest?.signal?.aborted).toBe(true);
    expect(alerts(app)).toEqual([]);
    expect(list[0]!.enabled).toBe(false);
  });
});

describe("An app the person registers first", () => {
  const github = DIRECT_APPS.find((app) => app.slug === "github")!;
  const info = () => cards(github)[0]!.querySelector<HTMLButtonElement>('button[aria-label="How to connect GitHub"]');
  const click = async (element: HTMLElement) => { await act(async () => element.click()); await settle(); };

  it("explains behind the i what to do there, with the values to copy, and opens the app's own page", async () => {
    await open(github, first);
    expect(field(github)).toBeNull();
    await click(info()!);
    expect(info()!.getAttribute("aria-expanded")).toBe("true");
    const steps = [...cards(github)[0]!.querySelectorAll("ol > li")];
    expect(steps).toHaveLength(3);
    expect([...steps[0]!.querySelectorAll("code")].map((value) => value.textContent)).toEqual(github.setup!.fields.map(([, value]) => value));
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    await click(steps[0]!.querySelector<HTMLButtonElement>('[aria-label="Copy Homepage URL"]')!);
    expect(writeText).toHaveBeenCalledWith("https://github.com/Msalways/hattera");
    await press(github, "Open the registration page at GitHub");
    expect(openExternalLink).toHaveBeenCalledWith(github.setup!.page);
    await click(info()!);
    expect(field(github)).toBeNull();
    expect(requests("POST")).toEqual([]);
    expect(cards(first)[0]!.querySelector('[aria-label^="How to connect"]')).toBeNull();
  });

  it("shows the same steps when Connect is pressed without a client ID, and adds nothing until there is one", async () => {
    await open(github);
    await press(github, "Connect");
    expect(field(github)).toBeTruthy();
    expect(button(github, "Save and connect").disabled).toBe(true);
    await press(github, "Connect");
    expect(field(github)).toBeTruthy();
    expect(requests("POST")).toEqual([]);
    await enter(github, `  ${CLIENT_ID} `);
    expect(list).toMatchObject([{ name: "github", oauth: { clientId: CLIENT_ID } }]);
    expect(info()).toBeNull();
    await answer({ ok: true });
    expect(button(github, "Disconnect")).toBeTruthy();
    // Connecting again needs no setup any more.
    await press(github, "Disconnect");
    expect(field(github)).toBeNull();
    await press(github, "Connect");
    expect(fixture.runMcpSignIn).toHaveBeenCalledTimes(2);
  });

  it("lets a wrong client ID be corrected after the app refused it, on the same entry", async () => {
    fixture.runMcpSignIn.mockResolvedValueOnce({ phase: "failed", flowId: null, authorizationUrl: null, message: "The app was not accepted." });
    await open(github);
    await press(github, "Connect");
    await enter(github, "wrong");
    expect(alerts(github)).toEqual(["The app was not accepted."]);
    expect(field(github)!.value).toBe("wrong");
    await enter(github, CLIENT_ID);
    expect(requests("PUT")).toEqual([["/api/mcp/servers/github", {
      type: "http", url: github.url, headers: {}, enabled: false, oauth: { clientId: CLIENT_ID, scopes: github.setup!.scopes, device: true },
    }]]);
    expect(list).toHaveLength(1);
    expect(fixture.runMcpSignIn).toHaveBeenCalledTimes(2);
  });

  it("gives a server that is already there its client ID and keeps the rest of it", async () => {
    list = [saved(github, { name: "work", headerKeys: ["X-Team"], enabled: true, auth: "needs-sign-in" })];
    await open(github);
    await connect(github);
    expect(requests("POST").filter(([path]) => path === "/api/mcp/servers")).toEqual([]);
    expect(requests("PUT")[0]).toMatchObject(["/api/mcp/servers/work", { headers: { "X-Team": true }, enabled: true }]);
    expect(fixture.runMcpSignIn.mock.calls[0]![0]).toBe("work");
  });

  it("uses a token the person gave it, without any setup", async () => {
    list = [saved(github, { headerKeys: ["Authorization"] })];
    await open(github);
    await press(github, "Connect");
    await answer({ ok: true });
    expect(field(github)).toBeNull();
    expect(button(github, "Disconnect")).toBeTruthy();
  });

  it("cannot be set up where the organization allows no servers of one's own", async () => {
    fixture.config = { managedPolicy: { mcp: { allowCustom: false, allowlist: [] } } };
    await open(github);
    await click(info()!);
    expect(field(github)!.disabled).toBe(true);
  });
});

describe("An app that gives a client secret", () => {
  const bySlug = (slug: string) => DIRECT_APPS.find((app) => app.slug === slug)!;
  const [slack, gmail, drive] = [bySlug("slack"), bySlug("gmail"), bySlug("googledrive")];

  it("needs both, hides the secret, and signs in with a return to Hattera", async () => {
    await open(slack, gmail);
    await press(gmail, "Connect");
    expect(button(gmail, "Open the registration page at Google Cloud")).toBeTruthy();
    await press(slack, "Connect");
    expect(secretField(slack)!.autocomplete).toBe("off");
    await type(field(slack)!, CLIENT_ID);
    expect(button(slack, "Save and connect").disabled).toBe(true);
    await type(secretField(slack)!, "   ");
    expect(button(slack, "Save and connect").disabled).toBe(true);
    await enter(slack, CLIENT_ID, ` ${CLIENT_SECRET} `);
    expect(requests("POST")[0]).toMatchObject(["/api/mcp/servers", { oauth: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, scopes: slack.setup!.scopes } }]);
    expect(requests("POST")[0]![1].oauth).not.toHaveProperty("device");
    expect(host.innerHTML).not.toContain(CLIENT_SECRET);
  });

  it("keeps a saved secret for the same client ID only, and takes a corrected one", async () => {
    list = [saved(slack, { oauth: { clientId: CLIENT_ID, clientSecretConfigured: true }, auth: "needs-sign-in" })];
    fixture.runMcpSignIn.mockResolvedValue({ phase: "failed", flowId: null, authorizationUrl: null, message: "Not accepted." });
    await open(slack);
    await press(slack, "Connect");
    const info = cards(slack)[0]!.querySelector<HTMLButtonElement>('button[aria-label="How to connect Slack"]')!;
    if (!field(slack)) { await act(async () => info.click()); await settle(); }
    expect(field(slack)!.value).toBe(CLIENT_ID);
    expect(secretField(slack)!.value).toBe("");
    expect(button(slack, "Save and connect").disabled).toBe(false);
    await type(field(slack)!, "another-app");
    expect(button(slack, "Save and connect").disabled).toBe(true);
    await enter(slack, CLIENT_ID, "corrected");
    expect(requests("PUT")).toMatchObject([["/api/mcp/servers/slack", { oauth: { clientId: CLIENT_ID, clientSecret: "corrected" } }]]);
  });

  it("asks nothing for a second app that takes the same registration", async () => {
    list = [saved(gmail, { oauth: { clientId: CLIENT_ID, clientSecretConfigured: true }, auth: "signed-in", enabled: true })];
    await open(drive, slack);
    await press(drive, "Connect");
    expect(field(drive)).toBeNull();
    expect(requests("POST")[0]).toMatchObject(["/api/mcp/servers", { url: drive.url, oauth: { clientId: CLIENT_ID, clientSecret: true, scopes: drive.setup!.scopes } }]);
    await answer({ ok: true });
    expect(button(drive, "Disconnect")).toBeTruthy();
    await press(slack, "Connect");
    expect(field(slack)!.value).toBe("");
  });
});

describe("An app that gives no secret and returns to Hattera", () => {
  it("asks for the client ID alone", async () => {
    const x = DIRECT_APPS.find((app) => app.slug === "twitter")!;
    await open(x);
    await press(x, "Connect");
    expect(button(x, "Open the registration page at X")).toBeTruthy();
    expect(secretField(x)).toBeNull();
    await enter(x, CLIENT_ID);
    expect(requests("POST")[0]![1].oauth).toEqual({ clientId: CLIENT_ID, scopes: x.setup!.scopes });
  });
});

describe("A registration that went wrong", () => {
  const bySlug = (slug: string) => DIRECT_APPS.find((app) => app.slug === slug)!;
  const [slack, gmail, drive] = [bySlug("slack"), bySlug("gmail"), bySlug("googledrive")];
  const registered = (clientId: string, scopes?: string[]) => ({ clientId, clientSecretConfigured: true, scopes: scopes ?? [], redirectUri: RETURN });
  const showSteps = async (app: DirectApp) => {
    const info = cards(app)[0]!.querySelector<HTMLButtonElement>('button[aria-label^="How to connect"]')!;
    if (!field(app)) { await act(async () => info.click()); await settle(); }
  };

  it("needs no secret for a client ID that works at another app of the group", async () => {
    list = [saved(gmail, { oauth: registered("right"), auth: "signed-in", enabled: true }), saved(drive, { oauth: registered("wrong"), auth: "needs-sign-in" })];
    await open(drive);
    await showSteps(drive);
    expect(field(drive)!.value).toBe("wrong");
    await enter(drive, "right");
    expect(requests("PUT")).toMatchObject([["/api/mcp/servers/googledrive", { oauth: { clientId: "right", clientSecret: true } }]]);
  });

  it("shows the steps by itself when the app refuses what was entered before", async () => {
    list = [saved(drive, { oauth: registered("mine"), auth: "needs-sign-in" })];
    fixture.runMcpSignIn.mockResolvedValueOnce({ phase: "failed", flowId: null, authorizationUrl: null, message: "Not accepted." });
    await open(drive);
    expect(field(drive)).toBeNull();
    await press(drive, "Connect");
    expect(alerts(drive)).toEqual(["Not accepted."]);
    expect(field(drive)!.value).toBe("mine");
    await showSteps(drive);
    await act(async () => cards(drive)[0]!.querySelector<HTMLButtonElement>('button[aria-label^="How to connect"]')!.click());
    expect(field(drive)).toBeNull();
  });

  it("leaves the steps closed when the sign-in only ran out of time", async () => {
    list = [saved(drive, { oauth: registered("mine"), auth: "needs-sign-in" })];
    fixture.runMcpSignIn.mockResolvedValueOnce({ phase: "expired", flowId: null, authorizationUrl: null, message: "Too late." });
    await open(drive);
    await press(drive, "Connect");
    expect(alerts(drive)).toEqual(["Too late."]);
    expect(field(drive)).toBeNull();
  });

  it("shows the address that the server which is there returns to", async () => {
    const hubspot = DIRECT_APPS.find((app) => app.slug === "hubspot")!;
    const url = "https://mcp.hubspot.com";
    list = [saved(hubspot, { url, auth: "needs-sign-in" })];
    await open(hubspot);
    await press(hubspot, "Connect");
    expect([...cards(hubspot)[0]!.querySelectorAll("[data-app-setup] code")].map((value) => value.textContent)).toEqual([mcpOAuthRedirectUri(url)]);
  });

  it("keeps what is being typed when another app of the group is registered meanwhile", async () => {
    await open(drive, gmail);
    await press(drive, "Connect");
    await type(field(drive)!, "typing");
    await type(secretField(drive)!, "typing too");
    await press(gmail, "Connect");
    await enter(gmail, CLIENT_ID, CLIENT_SECRET);
    await answer({ ok: true });
    expect([field(drive)!.value, secretField(drive)!.value]).toEqual(["typing", "typing too"]);
  });

  it("does not ask for other permissions while a sign-in from before stands", async () => {
    list = [saved(slack, { oauth: registered(CLIENT_ID, []), auth: "signed-in" })];
    await open(slack);
    await showSteps(slack);
    await press(slack, "Save and connect");
    expect(requests("PUT").map(([, body]) => body.oauth.scopes)).toEqual([[]]);
  });

  it("keeps permissions that were narrowed, for the same registration only", async () => {
    list = [saved(slack, { oauth: registered(CLIENT_ID, ["chat:write"]), auth: "needs-sign-in" })];
    fixture.runMcpSignIn.mockResolvedValue({ phase: "failed", flowId: null, authorizationUrl: null, message: "Not accepted." });
    await open(slack);
    await showSteps(slack);
    await enter(slack, CLIENT_ID, "corrected");
    await showSteps(slack);
    await enter(slack, "another-app", CLIENT_SECRET);
    expect(requests("PUT").map(([, body]) => body.oauth.scopes)).toEqual([["chat:write"], slack.setup!.scopes]);
  });

  it("asks for a secret that is missing", async () => {
    list = [saved(slack, { oauth: { clientId: CLIENT_ID }, auth: "needs-sign-in" })];
    await open(slack);
    await press(slack, "Connect");
    expect(field(slack)!.value).toBe(CLIENT_ID);
    expect(button(slack, "Save and connect").disabled).toBe(true);
    expect(fixture.runMcpSignIn).not.toHaveBeenCalled();
  });
});

describe("An app that signs in by code", () => {
  const PAGE = "https://app.example/device";
  beforeEach(() => {
    fixture.runMcpSignIn.mockImplementation((_name, deps) => {
      deps.onStarted({ phase: "waiting", flowId: SIGNED_IN.flowId, authorizationUrl: PAGE, userCode: "WDJB-MJHT" }, () => {});
      return new Promise(() => {});
    });
  });
  it("shows the code, and one button copies it and opens the page; there is no address to paste", async () => {
    await open(first);
    await press(first, "Connect");
    const [card] = cards(first);
    expect(card!.querySelector("[data-mcp-code]")!.textContent).toBe("WDJB-MJHT");
    expect(card!.querySelector("input")).toBeNull();
    expect(openExternalLink).not.toHaveBeenCalled();
    await press(first, `Copy the code and open ${first.label}`);
    expect(copyText).toHaveBeenCalledWith("WDJB-MJHT");
    expect(openExternalLink).toHaveBeenCalledWith(PAGE);
    expect(vi.mocked(copyText).mock.invocationCallOrder[0]!).toBeLessThan(vi.mocked(openExternalLink).mock.invocationCallOrder[0]!);
    expect(alerts(first)).toEqual([]);
  });
  it("still opens the page when the code cannot be copied, and says so", async () => {
    vi.mocked(copyText).mockResolvedValueOnce("failed");
    await open(first);
    await press(first, "Connect");
    await press(first, `Copy the code and open ${first.label}`);
    expect(openExternalLink).toHaveBeenCalledWith(PAGE);
    expect(alerts(first)).toEqual(["The code could not be copied. Select it and copy it yourself."]);
  });
});

describe("App cards that share one page", () => {
  it("shows one sign-in on every card of its app, each with a field of its own, and lets no second one start", async () => {
    fixture.runMcpSignIn.mockImplementation((_name, deps) => {
      deps.onStarted({ phase: "waiting", flowId: SIGNED_IN.flowId, authorizationUrl: "https://app.example/authorize", pasteBack: true }, () => {});
      return new Promise(() => {});
    });
    await open(first, second, first);
    await press(first, "Connect");
    const fields = cards(first).map((card) => card.querySelector<HTMLInputElement>('input[type="text"]')!.id);
    expect(new Set(fields).size).toBe(2);
    expect(cards(second)[0]!.querySelector("input")).toBeNull();
    expect(button(second, "Connect").disabled).toBe(true);
  });

  it("says what went wrong on the card it went wrong on, and Connect tries again", async () => {
    await open(first, second);
    addRefusal = "You can add at most 20 MCP servers.";
    await press(first, "Connect");
    expect(alerts(first)).toEqual(["You can add at most 20 MCP servers."]);
    expect(alerts(second)).toEqual([]);
    expect(fixture.runMcpSignIn).not.toHaveBeenCalled();
    addRefusal = null;
    await press(first, "Connect");
    expect(alerts(first)).toEqual([]);
    expect(fixture.runMcpSignIn).toHaveBeenCalledOnce();
  });

  it("leaves an unrelated server with the app's name alone", async () => {
    list = [saved(first, { url: "https://unrelated.example/mcp", enabled: true })];
    await open(first);
    await press(first, "Connect");
    expect(requests("POST")[0]![1]).toMatchObject({ name: `${first.slug}-2`, url: first.url });
  });

  it("uses a key the person gave it: no sign-in, one check, then on", async () => {
    list = [saved(first, { name: "mine", headerKeys: ["Authorization"] })];
    await open(first);
    await press(first, "Connect");
    await answer({ ok: true });
    expect(fixture.runMcpSignIn).not.toHaveBeenCalled();
    expect(list).toEqual([saved(first, { name: "mine", headerKeys: ["Authorization"], enabled: true })]);
    expect(button(first, "Disconnect")).toBeTruthy();
  });

  it("offers the sign-in when the app no longer takes that key", async () => {
    list = [saved(first, { headerKeys: ["Authorization"] })];
    await open(first);
    await press(first, "Connect");
    await answer({ ok: false, auth: "required" });
    expect(fixture.runMcpSignIn).toHaveBeenCalledOnce();
  });

  it("switches the app off before it signs out", async () => {
    list = [saved(first, { enabled: true, auth: "signed-in" })];
    await open(first);
    await press(first, "Disconnect");
    expect(fixture.api.mock.calls.slice(1).map(([path, init]) => `${init.method} ${path}`)).toEqual([
      `PATCH /api/mcp/servers/${first.slug}`, `POST /api/mcp/servers/${first.slug}/sign-out`,
    ]);
    expect(button(first, "Connect")).toBeTruthy();
  });

  it("says that a sign-in ended, and Connect renews it", async () => {
    list = [saved(first, { enabled: true, auth: "needs-sign-in" })];
    await open(first);
    expect(cards(first)[0]!.textContent).toContain("Needs sign-in");
    await press(first, "Connect");
    expect(fixture.runMcpSignIn).toHaveBeenCalledOnce();
    expect(list).toHaveLength(1);
  });

  it("does not stay on when a renewed sign-in brings no tools", async () => {
    list = [saved(first, { enabled: true, auth: "needs-sign-in" })];
    await open(first);
    await press(first, "Connect");
    await answer({ ok: false, error: "The server did not answer in time." });
    expect(list[0]!.enabled).toBe(false);
    expect(alerts(first)[0]).toContain("Please connect again");
    expect(button(first, "Connect").disabled).toBe(false);
  });

  it("offers a retry when the list could not be read, and no Connect", async () => {
    fixture.api.mockRejectedValueOnce(new Error("Failed to fetch"));
    await open(first);
    await press(first, "Retry");
    expect(button(first, "Connect").disabled).toBe(false);
  });

  it("cannot be pressed where the organization allows no servers of one's own", async () => {
    fixture.config = { managedPolicy: { mcp: { allowCustom: false, allowlist: [] } } };
    await open(first);
    expect(button(first, "Connect").disabled).toBe(true);
    expect(cards(first)[0]!.textContent).toContain("only MCP servers your organization has approved");
  });

  it("says that the organization blocks a server, and does not call it connected", async () => {
    list = [{ ...saved(first, { enabled: true, auth: "signed-in" }), managedBy: "Acme" } as Saved];
    await open(first);
    expect(button(first, "Connect").disabled).toBe(true);
    expect(cards(first)[0]!.textContent).toContain("Not approved by Acme");
    expect(cards(first)[0]!.querySelector('[aria-label="Connected"]')).toBeNull();
  });

  it("says what an app asks for before the sign-in, where there is something to know", async () => {
    const whop = DIRECT_APPS.find((app) => app.slug === "whop")!;
    await open(whop, first);
    expect(cards(whop)[0]!.textContent).toContain("no API key needed");
    expect(cards(whop)[0]!.textContent).toContain("admin access across businesses");
    expect(cards(first)[0]!.querySelector("details")).toBeNull();
  });
});

describe("Signing in to a server of one's own", () => {
  it("says that the other apps need a new sign-in when the saved ones were damaged", async () => {
    const docs = { ...saved(first), name: "docs", url: "https://mcp.example.com/mcp", auth: "needs-sign-in" };
    fixture.api.mockImplementation(() => Promise.resolve({ servers: [docs] }));
    for (const [startedOver, notice] of [[{ startedOver: true }, "Your other apps need a new sign-in."], [{}, "Test it, then turn it on."]] as const) {
      fixture.runMcpSignIn.mockResolvedValue({ phase: "succeeded", flowId: "00000000-0000-4000-8000-000000000000", authorizationUrl: null, ...startedOver });
      await act(async () => root.unmount());
      root = createRoot(host);
      await act(async () => root.render(createElement(() => McpServersPanel({}))));
      await settle();
      await act(async () => [...host.querySelectorAll("button")].find((element) => element.textContent?.trim() === "Sign in")!.click());
      await settle();
      expect([...host.querySelectorAll('[role="status"]')].map((element) => element.textContent).join(" ")).toContain(notice);
    }
  });
});
