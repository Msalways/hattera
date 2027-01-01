import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { McpOAuthError, McpOAuthManager, mcpCallbackOrigin, type McpSignInStatus, withMcpSignIn, withoutPendingSignIn } from "./mcp-oauth.ts";
import { mcpOAuthRedirectUri } from "../shared/app-registrations.ts";
import type { McpOAuthClientConfig } from "./mcp-registry.ts";
import { startFakeHttpMcp, type FakeHttpMcp } from "./testing/fake-http-mcp-server.ts";
import { startFakeOAuth, type FakeOAuth, type FakeOAuthOptions } from "./testing/fake-oauth-server.ts";
import { sendTarget, UNPARSABLE_TARGETS } from "./testing/raw-target.ts";
import { withFreeSignInPort } from "./testing/ports.ts";

let dir: string;
let oauth: FakeOAuth;
let mcp: FakeHttpMcp;
let manager: McpOAuthManager;
/** the sign-in app config.json would hold for "docs" */
let registered: McpOAuthClientConfig | undefined;

async function setup(options: FakeOAuthOptions = {}, lifetimeMs?: number) {
  oauth = await startFakeOAuth(options);
  mcp = await startFakeHttpMcp({ acceptBearer: oauth.isValid, wwwAuthenticate: oauth.challenge });
  // a pre-registered app returns to the port derived from the URL: make it a free one
  if (options.preRegistered) mcp = { ...mcp, url: await withFreeSignInPort(mcp.url) };
  manager = new McpOAuthManager({
    file: join(dir, "mcp-oauth.json"),
    ...(lifetimeMs ? { lifetimeMs } : {}),
    clients: (name, url) => (name === "docs" && url === mcp.url ? registered : undefined),
  });
}

/** What the person's browser does: open the link, follow the approval
 * redirect back to the loopback callback. */
async function approve(status: McpSignInStatus) {
  return fetch(status.authorizationUrl!, { redirect: "follow" });
}

async function settled(name: string, flowId: string): Promise<McpSignInStatus> {
  for (let i = 0; i < 100; i++) {
    const status = manager.status(name, flowId);
    if (status && status.phase !== "waiting") return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("sign-in never settled");
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mcp-oauth-"));
  registered = undefined;
});
afterEach(async () => {
  manager?.dispose();
  await mcp?.close();
  await oauth?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("McpOAuthManager sign-in", () => {
  it("signs in through the browser and returns a working token", async () => {
    await setup();
    expect(manager.authState("docs", mcp.url)).toBe("none");
    const started = await manager.start("docs", mcp.url);
    expect(started.phase).toBe("waiting");
    const link = new URL(started.authorizationUrl!);
    expect(link.origin + link.pathname).toBe(`${oauth.issuer}/authorize`);
    expect(link.searchParams.get("code_challenge_method")).toBe("S256");
    expect(link.searchParams.get("resource")).toBe(mcp.url);
    expect(link.searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp-oauth\/callback$/);

    const page = await approve(started);
    expect(page.status).toBe(200);
    expect(await page.text()).toMatch(/Signed in/);
    expect((await settled("docs", started.flowId)).phase).toBe("succeeded");

    expect(manager.authState("docs", mcp.url)).toBe("signed-in");
    const token = await manager.accessToken("docs", mcp.url);
    expect(oauth.isValid(`Bearer ${token}`)).toBe(true);
  });

  it("reuses the waiting flow when sign-in is started twice", async () => {
    await setup();
    const [a, b] = await Promise.all([manager.start("docs", mcp.url), manager.start("docs", mcp.url)]);
    expect(a.flowId).toBe(b.flowId);
    expect(oauth.counts.register).toBe(1);
  });

  it("rejects a callback with the wrong state and keeps waiting", async () => {
    await setup();
    const started = await manager.start("docs", mcp.url);
    const redirect = new URL(new URL(started.authorizationUrl!).searchParams.get("redirect_uri")!);
    redirect.searchParams.set("state", "forged");
    redirect.searchParams.set("code", "stolen");
    const response = await fetch(redirect);
    expect(response.status).toBe(400);
    expect(manager.status("docs", started.flowId)?.phase).toBe("waiting");
  });

  it("refuses a callback whose target does not parse or names another host, and keeps waiting", async () => {
    await setup();
    const started = await manager.start("docs", mcp.url);
    const authorize = new URL(started.authorizationUrl!).searchParams;
    const redirect = new URL(authorize.get("redirect_uri")!);
    const valid = `${redirect.pathname}?state=${authorize.get("state")}&code=stolen`;
    for (const target of [...UNPARSABLE_TARGETS, `//elsewhere.test${valid}`, `http://elsewhere.test${valid}`]) {
      expect(await sendTarget({ host: "127.0.0.1", port: redirect.port }, target), target).toEqual({ status: 400, body: "Invalid sign-in callback. Return to Hattera and try again." });
    }
    expect(manager.status("docs", started.flowId)?.phase).toBe("waiting");
  });

  it("expires a sign-in nobody finishes and closes its listener", async () => {
    await setup({}, 100);
    const started = await manager.start("docs", mcp.url);
    expect((await settled("docs", started.flowId)).phase).toBe("expired");
    await expect(approve(started)).rejects.toThrow();
  });

  it("reports a denied sign-in", async () => {
    await setup({ deny: true });
    const started = await manager.start("docs", mcp.url);
    await approve(started);
    const status = await settled("docs", started.flowId);
    expect(status.phase).toBe("failed");
    expect(status.message).toMatch(/not approved/);
    expect(manager.authState("docs", mcp.url)).toBe("none");
  });

  it("explains a server that offers no client registration", async () => {
    await setup({ noRegistration: true });
    await expect(manager.start("docs", mcp.url)).rejects.toMatchObject({ code: "no-registration" });
  });

  it("refuses a server that does not use OAuth", async () => {
    await setup();
    const open = await startFakeHttpMcp();
    try {
      const error = await manager.start("open", open.url).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(McpOAuthError);
      expect(error).toMatchObject({ code: "not-oauth" });
    } finally {
      await open.close();
    }
  });
});

describe("McpOAuthManager tokens", () => {
  async function signedIn(options: FakeOAuthOptions = {}) {
    await setup(options);
    const started = await manager.start("docs", mcp.url);
    await approve(started);
    await settled("docs", started.flowId);
  }

  it("refreshes a token about to expire, once for concurrent callers", async () => {
    await signedIn({ expiresIn: 60 });
    const [a, b] = await Promise.all([manager.accessToken("docs", mcp.url), manager.accessToken("docs", mcp.url)]);
    expect(oauth.counts.refresh).toBe(1);
    expect(a).toBe(b);
    expect(oauth.isValid(`Bearer ${a}`)).toBe(true);
  });

  it("has one fingerprint per sign-in: through renewals and restarts, and never the same after the next one", async () => {
    await signedIn({ expiresIn: 60 });
    const entry = () => ({ type: "http" as const, url: mcp.url, headers: {} });
    const restarted = () => new McpOAuthManager({ file: join(dir, "mcp-oauth.json") });
    // Asked for while the token is being renewed: the number was there before.
    const renewing = manager.accessToken("docs", mcp.url);
    const first = manager.fingerprint("docs", entry());
    await renewing;
    expect(oauth.counts.refresh).toBe(1);
    expect(manager.fingerprint("docs", entry())).toBe(first);
    expect(restarted().fingerprint("docs", entry())).toBe(first);
    await manager.signOut("docs", mcp.url);
    const out = restarted().fingerprint("docs", entry());
    const started = await manager.start("docs", mcp.url);
    await approve(started);
    await settled("docs", started.flowId);
    expect(new Set([first, out, restarted().fingerprint("docs", entry())]).size).toBe(3);
    // Somebody else signs in without a sign-out before.
    const second = manager.fingerprint("docs", entry());
    const again = await manager.start("docs", mcp.url);
    await approve(again);
    await settled("docs", again.flowId);
    expect(restarted().fingerprint("docs", entry())).not.toBe(second);
  });

  it("does not refresh a token with time left", async () => {
    await signedIn({ expiresIn: 3600 });
    await manager.accessToken("docs", mcp.url);
    expect(oauth.counts.refresh).toBe(0);
  });

  it("renews a token the server refused although it had time left, once for all who were refused", async () => {
    await signedIn({ expiresIn: 3600 });
    const refused = (await manager.accessToken("docs", mcp.url))!;
    const [a, b] = await Promise.all([manager.accessToken("docs", mcp.url, refused), manager.accessToken("docs", mcp.url, refused)]);
    expect(a).not.toBe(refused);
    expect(b).toBe(a);
    expect(oauth.isValid(`Bearer ${a}`)).toBe(true);
    // One who hears of the refusal late gets the newer token; it is not renewed again.
    expect(await manager.accessToken("docs", mcp.url, refused)).toBe(a);
    expect(oauth.counts.refresh).toBe(1);
  });

  it("a refused token joins the refresh its age has started", async () => {
    await signedIn({ expiresIn: 60 });
    const old = (JSON.parse(readFileSync(join(dir, "mcp-oauth.json"), "utf8")) as { servers: { docs: { tokens: { access: string } } } }).servers.docs.tokens.access;
    const [aged, refused] = await Promise.all([manager.accessToken("docs", mcp.url), manager.accessToken("docs", mcp.url, old)]);
    expect(refused).toBe(aged);
    expect(refused).not.toBe(old);
    expect(oauth.counts.refresh).toBe(1);
  });

  it("a refused token is not given back by the refresh it joined, when that one failed", async () => {
    await signedIn({ expiresIn: 60, refreshStatus: 503 });
    const old = (await manager.accessToken("docs", mcp.url))!;
    // Whoever only found it old may go on with it for the time it has left.
    expect(await Promise.all([manager.accessToken("docs", mcp.url), manager.accessToken("docs", mcp.url, old)])).toEqual([old, null]);
  });

  it("asks for a new sign-in when a refused token cannot be renewed for good, and not when that may pass", async () => {
    await signedIn({ rejectRefresh: true });
    expect(await manager.accessToken("docs", mcp.url, (await manager.accessToken("docs", mcp.url))!)).toBeNull();
    expect(manager.authState("docs", mcp.url)).toBe("needs-sign-in");
    manager.dispose();
    await Promise.all([mcp.close(), oauth.close()]);

    await signedIn({ refreshStatus: 503 });
    const token = (await manager.accessToken("docs", mcp.url))!;
    // Never the refused token again, also for one who joined.
    expect(await Promise.all([manager.accessToken("docs", mcp.url, token), manager.accessToken("docs", mcp.url, token)])).toEqual([null, null]);
    expect(manager.authState("docs", mcp.url)).toBe("signed-in");
  });

  it("a sign-in finished during a refresh stays, whatever the refresh answers", async () => {
    for (const options of [{}, { rejectRefresh: true }]) {
      await signedIn(options);
      const refused = (await manager.accessToken("docs", mcp.url))!;
      const refreshing = manager.accessToken("docs", mcp.url, refused);
      const file = join(dir, "mcp-oauth.json");
      const data = JSON.parse(readFileSync(file, "utf8")) as { servers: { docs: { tokens: { access: string } } } };
      data.servers.docs.tokens.access = "from-a-new-sign-in";
      writeFileSync(file, JSON.stringify(data));
      expect(await refreshing).toBe("from-a-new-sign-in");
      expect(await manager.accessToken("docs", mcp.url)).toBe("from-a-new-sign-in");
      expect(oauth.counts.revoke).toBe(0);
      manager.dispose();
      await Promise.all([mcp.close(), oauth.close()]);
    }
  });

  it("a sign-out during a refresh is final, whether the refresh succeeds or cannot be answered", async () => {
    await signedIn({ expiresIn: 60 });
    oauth.options.beforeRefreshAnswer = () => manager.signOut("docs", mcp.url);
    expect(await manager.accessToken("docs", mcp.url)).toBeNull();
    // Those it had, and those that came too late.
    await expect.poll(() => oauth.counts.revoke).toBe(2);
    manager.dispose();
    await Promise.all([mcp.close(), oauth.close()]);

    await signedIn({ expiresIn: 60 });
    oauth.options.beforeRefreshAnswer = async () => { await manager.signOut("docs", mcp.url); await oauth.close(); };
    expect(await manager.accessToken("docs", mcp.url)).toBeNull();
    expect(manager.authState("docs", mcp.url)).toBe("none");
  });

  it("ends no newer sign-in under the same name, also when that is at another address", async () => {
    await signedIn({ expiresIn: 60 });
    oauth.options.beforeRefreshAnswer = async () => {
      const file = join(dir, "mcp-oauth.json");
      const data = JSON.parse(readFileSync(file, "utf8")) as { servers: { docs: { url: string } } };
      data.servers.docs.url = `${mcp.url}?moved`;
      writeFileSync(file, JSON.stringify(data));
    };
    expect(await manager.accessToken("docs", mcp.url)).toBeNull();
    await new Promise((passed) => setTimeout(passed, 100));
    expect(oauth.counts).toMatchObject({ refresh: 1, revoke: 0 });
    expect(manager.authState("docs", `${mcp.url}?moved`)).toBe("signed-in");
  });

  it("says when someone has signed in or out, and is signed out before the server has answered", async () => {
    const changed: string[] = [];
    const states: string[] = [];
    await signedIn();
    manager.dispose();
    manager = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), onChange: (name) => { changed.push(name); states.push(manager.authState(name, mcp.url)); } });
    const started = await manager.start("docs", mcp.url);
    await approve(started);
    await settled("docs", started.flowId);
    const leaving = manager.signOut("docs", mcp.url);
    expect(await manager.accessToken("docs", mcp.url)).toBeNull();
    await leaving;
    manager.forget("docs");
    expect(changed).toEqual(["docs", "docs", "docs"]);
    expect(states).toEqual(["signed-in", "none", "none"]);
  });

  it("marks the server as needing sign-in when refresh is refused", async () => {
    await signedIn({ expiresIn: 60, rejectRefresh: true });
    expect(await manager.accessToken("docs", mcp.url)).toBeNull();
    expect(manager.authState("docs", mcp.url)).toBe("needs-sign-in");
  });

  it("gives up on another refusal only once nothing works any more", async () => {
    await signedIn({ expiresIn: 60, rejectRefresh: "invalid_request" });
    const access = await manager.accessToken("docs", mcp.url);
    expect(access).toEqual(expect.any(String));
    expect(manager.authState("docs", mcp.url)).toBe("signed-in");
    // an answer that may pass ends nothing, whatever still works
    oauth.options.rejectRefresh = "temporarily_unavailable";
    expect(await manager.accessToken("docs", mcp.url, access!)).toBeNull();
    expect(manager.authState("docs", mcp.url)).toBe("signed-in");
    oauth.options.rejectRefresh = "invalid_request";
    expect(await manager.accessToken("docs", mcp.url, access!)).toBeNull();
    expect(manager.authState("docs", mcp.url)).toBe("needs-sign-in");
  });

  it("never hands a token to a different URL", async () => {
    await signedIn();
    expect(await manager.accessToken("docs", "https://elsewhere.example.com/mcp")).toBeNull();
    expect(manager.authState("docs", "https://elsewhere.example.com/mcp")).toBe("none");
  });

  it("signs out: revokes and forgets", async () => {
    await signedIn();
    await manager.signOut("docs", mcp.url);
    expect(oauth.counts.revoke).toBeGreaterThan(0);
    expect(manager.authState("docs", mcp.url)).toBe("none");
    expect(await manager.accessToken("docs", mcp.url)).toBeNull();
  });

  /** The file of the sign-ins out of reach, until the function is called. */
  const outOfReach = () => {
    const file = join(dir, "mcp-oauth.json");
    renameSync(file, `${file}.elsewhere`);
    mkdirSync(file);
    return () => { rmdirSync(file); renameSync(`${file}.elsewhere`, file); };
  };

  it("uses a renewed token that cannot be saved, and saves it when that is possible again", async () => {
    await signedIn({ expiresIn: 60 });
    let back = () => {};
    oauth.options.beforeRefreshAnswer = async () => { back = outOfReach(); };
    const renewed = await manager.accessToken("docs", mcp.url);
    expect(oauth.isValid(`Bearer ${renewed}`)).toBe(true);
    await new Promise((passed) => setTimeout(passed, 100));
    expect(oauth.counts).toMatchObject({ refresh: 1, revoke: 0 });
    expect(manager.fingerprint("docs", { type: "http", url: mcp.url, headers: {} })).toBeUndefined();
    back();
    oauth.options.beforeRefreshAnswer = undefined;
    // The one in the file was spent: only the newer one can be renewed.
    const next = await manager.accessToken("docs", mcp.url);
    expect(oauth.isValid(`Bearer ${next}`)).toBe(true);
    expect(oauth.counts.refresh).toBe(2);
    const restarted = new McpOAuthManager({ file: join(dir, "mcp-oauth.json") });
    expect(oauth.isValid(`Bearer ${await restarted.accessToken("docs", mcp.url)}`)).toBe(true);
  });

  it("gives an unsaved token up for a sign-out or a newer sign-in", async () => {
    for (const newer of [false, true]) {
      await signedIn({ expiresIn: 60 });
      let back = () => {};
      oauth.options.beforeRefreshAnswer = async () => { back = outOfReach(); };
      await manager.accessToken("docs", mcp.url);
      back();
      oauth.options.beforeRefreshAnswer = undefined;
      if (newer) {
        const file = join(dir, "mcp-oauth.json");
        const data = JSON.parse(readFileSync(file, "utf8")) as { servers: { docs: { tokens: { access: string; expiresAt?: number } } } };
        data.servers.docs.tokens = { access: "from-a-new-sign-in" };
        writeFileSync(file, JSON.stringify(data));
        expect(await manager.accessToken("docs", mcp.url)).toBe("from-a-new-sign-in");
      } else {
        await manager.signOut("docs", mcp.url);
        expect(await manager.accessToken("docs", mcp.url)).toBeNull();
        expect(oauth.counts.revoke).toBe(1);
      }
      manager.dispose();
      await Promise.all([mcp.close(), oauth.close()]);
    }
  });

  it("goes on when a refusal or a removal cannot be written down, and says so for a sign-out", async () => {
    await signedIn();
    const changed: string[] = [];
    manager = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), onChange: (name) => changed.push(name) });
    const back = outOfReach();
    expect(() => manager.markNeedsSignIn("docs", mcp.url)).not.toThrow();
    expect(() => manager.forget("docs")).not.toThrow();
    expect(changed).toEqual(["docs"]);
    await expect(manager.signOut("docs", mcp.url)).rejects.toThrow(/cannot be read, so nothing was changed/);
    back();
    expect(manager.authState("docs", mcp.url)).toBe("signed-in");
  });

  it("starts a new file for a person who signs in while the old one is damaged, and for nothing else", async () => {
    await setup();
    const file = join(dir, "mcp-oauth.json");
    writeFileSync(file, "{not json");
    manager.fingerprint("docs", { type: "http", url: mcp.url, headers: {} });
    manager.markNeedsSignIn("docs", mcp.url);
    manager.forget("docs");
    expect(await manager.accessToken("docs", mcp.url)).toBeNull();
    expect(readdirSync(dir)).toEqual(["mcp-oauth.json"]);
    expect(readFileSync(file, "utf8")).toBe("{not json");

    const started = await manager.start("docs", mcp.url);
    const page = await approve(started);
    expect(page.status).toBe(200);
    expect(await page.text()).toMatch(/^Signed in\. .*damaged.*other apps need a new sign-in/);
    expect(await settled("docs", started.flowId)).toMatchObject({ phase: "succeeded", startedOver: true });
    expect(manager.authState("docs", mcp.url)).toBe("signed-in");
    expect(readdirSync(dir).filter((name) => name.startsWith("mcp-oauth.json.damaged-"))).toHaveLength(1);
    const again = await manager.start("docs", mcp.url);
    expect(await (await approve(again)).text()).toBe("Signed in. You can close this tab and return to Hattera.");
    expect(await settled("docs", again.flowId)).not.toHaveProperty("startedOver");
  });

  it("says why a sign-in could not be saved, and gives its tokens back", async () => {
    await setup();
    mkdirSync(join(dir, "mcp-oauth.json"));
    const started = await manager.start("docs", mcp.url);
    await approve(started);
    expect(await settled("docs", started.flowId)).toMatchObject({ phase: "failed", message: "The saved sign-ins cannot be read, so nothing was changed." });
    await expect.poll(() => oauth.counts.revoke).toBe(1);
    expect(readdirSync(dir)).toEqual(["mcp-oauth.json"]);
  });

  it("remembers a server that needs sign-in until it is forgotten", async () => {
    await setup();
    manager.markNeedsSignIn("docs", mcp.url);
    expect(manager.authState("docs", mcp.url)).toBe("needs-sign-in");
    manager.forget("docs");
    expect(manager.authState("docs", mcp.url)).toBe("none");
  });
});

describe("the fingerprint of an app that is used with keys", () => {
  it("is another one for another key, environment, address or command, also one changed by hand", () => {
    const at = (file: string) => new McpOAuthManager({ file: join(dir, file) });
    const url = { type: "http" as const, url: "https://desk.example.com/mcp", headers: { Authorization: "Bearer a", "X-Team": "1" } };
    const local = { command: "desk-mcp", args: ["a"], env: { TOKEN: "a" } };
    const all = [url, { ...url, headers: { ...url.headers, Authorization: "Bearer b" } }, { ...url, headers: {} }, { ...url, url: "https://desk.example.com/other" },
      local, { ...local, env: { TOKEN: "b" } }, { ...local, env: { OTHER: "a" } }, { ...local, args: ["b"] }, { ...local, command: "other" }];
    const prints = all.map((server) => at("one.json").fingerprint("desk", server));
    expect(new Set(prints).size).toBe(all.length);
    // Read again after a start it is the same, in whatever order the keys were saved.
    expect(at("one.json").fingerprint("desk", { ...url, headers: { "X-Team": "1", Authorization: "Bearer a" } })).toBe(prints[0]);
    // It says nothing about the key to somebody who only has the fingerprint.
    expect(at("another.json").fingerprint("desk", url)).not.toBe(prints[0]);
  });

  it("has none while the sign-ins cannot be read, and leaves the file alone", () => {
    const file = join(dir, "broken.json");
    writeFileSync(file, "{not json");
    const manager = new McpOAuthManager({ file });
    expect(manager.fingerprint("desk", { type: "http", url: "https://desk.example.com/mcp", headers: {} })).toBeUndefined();
    expect(manager.fingerprint("desk", { command: "desk-mcp", args: [], env: {} })).toBeUndefined();
    expect(readFileSync(file, "utf8")).toBe("{not json");
  });
});

describe("turn servers", () => {
  const stdio = { command: "npx", args: ["notes"], env: {} };

  it("leaves out a URL server that needs sign-in, keeps the rest", async () => {
    await setup();
    manager.markNeedsSignIn("docs", mcp.url);
    const servers = { docs: { type: "http" as const, url: mcp.url, headers: {} }, notes: stdio };
    expect(withoutPendingSignIn(servers, manager)).toEqual({ notes: stdio });
  });

  it("sends a signed-in server its bearer token in place of any Authorization header", async () => {
    await setup();
    const started = await manager.start("docs", mcp.url);
    await approve(started);
    await settled("docs", started.flowId);
    const servers = {
      docs: { type: "http" as const, url: mcp.url, headers: { authorization: "Bearer stale", "X-Org": "acme" } },
      plain: { type: "http" as const, url: "https://plain.example.com/mcp", headers: { Authorization: "Bearer mine" } },
      notes: stdio,
    };
    const out = await withMcpSignIn(servers, manager);
    const token = await manager.accessToken("docs", mcp.url);
    expect(out.docs).toEqual({ type: "http", url: mcp.url, headers: { "X-Org": "acme", Authorization: `Bearer ${token}` } });
    expect(out.plain).toEqual(servers.plain);
    expect(out.notes).toEqual(stdio);
    expect(servers.docs.headers.authorization).toBe("Bearer stale");
  });

  it("drops a signed-in server whose token cannot be refreshed", async () => {
    await setup({ expiresIn: 60, rejectRefresh: true });
    const started = await manager.start("docs", mcp.url);
    await approve(started);
    await settled("docs", started.flowId);
    const out = await withMcpSignIn({ docs: { type: "http" as const, url: mcp.url, headers: {} } }, manager);
    expect(out).toEqual({});
  });
  it("refreshes every signed-in server's token at once, keeping server order", async () => {
    let inFlight = 0;
    let most = 0;
    const fake = {
      authState: () => "signed-in" as const,
      accessToken: async (name: string) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, name === "first" ? 30 : 5));
        inFlight -= 1;
        return name === "gone" ? null : `token-${name}`;
      },
    } as unknown as McpOAuthManager;
    const url = (name: string) => ({ type: "http" as const, url: `https://${name}.example.com/mcp`, headers: {} });
    const out = await withMcpSignIn({ first: url("first"), gone: url("gone"), notes: stdio, last: url("last") }, fake);
    expect(most).toBe(3);
    expect(Object.keys(out)).toEqual(["first", "notes", "last"]);
    expect(out.last).toEqual({ ...url("last"), headers: { Authorization: "Bearer token-last" } });
  });
});

describe("review fixes", () => {
  it("keeps no tokens when the server is removed while the code is being exchanged", async () => {
    await setup({ tokenDelayMs: 150 });
    const started = await manager.start("docs", mcp.url);
    const browser = approve(started);
    await new Promise((resolve) => setTimeout(resolve, 50));
    manager.forget("docs");
    await browser;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(manager.authState("docs", mcp.url)).toBe("none");
  });

  it("keeps no tokens when sign-in is cancelled while the code is being exchanged", async () => {
    await setup({ tokenDelayMs: 150 });
    const started = await manager.start("docs", mcp.url);
    const browser = approve(started);
    await new Promise((resolve) => setTimeout(resolve, 50));
    manager.cancel("docs");
    await browser;
    expect(manager.status("docs", started.flowId)?.phase).toBe("cancelled");
    expect(manager.authState("docs", mcp.url)).toBe("none");
  });

  it("does not expire a sign-in whose code is already being exchanged", async () => {
    await setup({ tokenDelayMs: 200 }, 100);
    const started = await manager.start("docs", mcp.url);
    await approve(started);
    expect((await settled("docs", started.flowId)).phase).toBe("succeeded");
    expect(manager.authState("docs", mcp.url)).toBe("signed-in");
  });

  it("stays signed in when a refresh fails for a reason other than a dead grant", async () => {
    await setup({ expiresIn: 60, refreshStatus: 429 });
    const started = await manager.start("docs", mcp.url);
    await approve(started);
    await settled("docs", started.flowId);
    const token = await manager.accessToken("docs", mcp.url);
    expect(oauth.isValid(`Bearer ${token}`)).toBe(true);
    expect(manager.authState("docs", mcp.url)).toBe("signed-in");
  });

  it("registers a fresh client for every sign-in", async () => {
    await setup();
    for (let i = 0; i < 2; i++) {
      const started = await manager.start("docs", mcp.url);
      await approve(started);
      await settled("docs", started.flowId);
    }
    expect(oauth.counts.register).toBe(2);
  });

  it("refuses metadata that claims another issuer", async () => {
    await setup({ claimIssuer: "https://someone-else.example.com" });
    await expect(manager.start("docs", mcp.url)).rejects.toMatchObject({ code: "not-oauth" });
  });
});

describe("a sign-in app registered in advance", () => {
  async function signIn(): Promise<McpSignInStatus> {
    const started = await manager.start("docs", mcp.url);
    await approve(started);
    return settled("docs", started.flowId);
  }

  it("signs in as a public app on a server without registration, with its own scopes", async () => {
    await setup({ noRegistration: true, preRegistered: { "entra-app": null } });
    registered = { clientId: "entra-app", scopes: ["api://mcp/read", "offline_access"] };
    const started = await manager.start("docs", mcp.url);
    const link = new URL(started.authorizationUrl!);
    expect(link.searchParams.get("client_id")).toBe("entra-app");
    expect(link.searchParams.get("scope")).toBe("api://mcp/read offline_access");
    expect(link.searchParams.get("redirect_uri")).toBe(mcpOAuthRedirectUri(mcp.url));
    await approve(started);
    expect((await settled("docs", started.flowId)).phase).toBe("succeeded");
    expect(oauth.counts.register).toBe(0);
    expect(oauth.clientAuths).toEqual([{ method: "none", clientId: "entra-app" }]);
    expect(oauth.isValid(`Bearer ${await manager.accessToken("docs", mcp.url)}`)).toBe(true);
  });

  it("asks Google and Dropbox, and nobody else, for a sign-in that can be renewed", async () => {
    const extras = async (authorizationEndpoint: string) => {
      await setup({ authorizationEndpoint });
      const { searchParams } = new URL((await manager.start("docs", mcp.url)).authorizationUrl!);
      manager.dispose();
      await Promise.all([mcp.close(), oauth.close()]);
      return [searchParams.get("access_type"), searchParams.get("prompt"), searchParams.get("token_access_type")];
    };
    expect(await extras("https://accounts.google.com/o/oauth2/v2/auth")).toEqual(["offline", "consent", null]);
    expect(await extras("https://www.dropbox.com/oauth2/authorize")).toEqual([null, null, "offline"]);
    expect(await extras("https://accounts.google.com.example/auth")).toEqual([null, null, null]);
  });

  it("accepts the return of a sign-in server whose name the MCP server writes with a slash", async () => {
    await setup({ slashInResource: true });
    const { authorizationUrl, flowId } = await manager.start("docs", mcp.url);
    const back = (await fetch(authorizationUrl!, { redirect: "manual" })).headers.get("location")!;
    expect((await fetch(`${back}&iss=${encodeURIComponent(oauth.issuer)}`)).status).toBe(200);
    expect((await settled("docs", flowId)).phase).toBe("succeeded");
  });

  it("returns to the address that was told to people before", () => {
    // Registered by hand at the providers, so these may never change.
    expect(mcpOAuthRedirectUri("https://mcp.example.com/mcp")).toBe("http://127.0.0.1:25934/mcp-oauth/callback");
    for (const slash of ["", "/"]) expect(mcpOAuthRedirectUri(`https://sheetsmcp.googleapis.com/mcp/v1self${slash}`)).toBe("http://127.0.0.1:20690/mcp-oauth/callback");
  });

  it("uses the app in place of registration even when the server offers it", async () => {
    await setup({ preRegistered: { mine: null } });
    registered = { clientId: "mine" };
    expect((await signIn()).phase).toBe("succeeded");
    expect(oauth.counts.register).toBe(0);
    // no scopes of its own: the server's advertised ones
    expect(oauth.lastAuthorize?.get("scope")).toBe("mcp");
  });

  it("proves a secret with HTTP Basic by default, on sign-in, refresh and sign-out, and never stores it", async () => {
    const secret = "s3cret:with/odd+chars";
    await setup({ noRegistration: true, expiresIn: 60, preRegistered: { corp: secret } });
    registered = { clientId: "corp", clientSecret: secret };
    expect((await signIn()).phase).toBe("succeeded");
    const token = await manager.accessToken("docs", mcp.url);
    expect(oauth.counts.refresh).toBe(1);
    expect(oauth.isValid(`Bearer ${token}`)).toBe(true);
    await manager.signOut("docs", mcp.url);
    expect(oauth.counts.revoke).toBe(1);
    expect(oauth.clientAuths).toEqual([
      { method: "basic", clientId: "corp" },
      { method: "basic", clientId: "corp" },
      { method: "basic", clientId: "corp" },
    ]);
    expect(oauth.lastAuthorize?.has("client_secret")).toBe(false);
  });

  it("sends the secret in the form when the server only takes that", async () => {
    const secret = "app-secret-never-stored";
    await setup({ noRegistration: true, preRegistered: { corp: secret }, tokenAuthMethods: ["client_secret_post"] });
    registered = { clientId: "corp", clientSecret: secret };
    expect((await signIn()).phase).toBe("succeeded");
    expect(oauth.clientAuths).toEqual([{ method: "post", clientId: "corp" }]);
    const stored = readFileSync(join(dir, "mcp-oauth.json"), "utf8");
    expect(stored).not.toContain(secret);
    expect(JSON.parse(stored).servers.docs).toMatchObject({ clientId: "corp", tokenAuth: "client_secret_post" });
  });

  it("reports a refused secret as a failed sign-in", async () => {
    await setup({ noRegistration: true, preRegistered: { corp: "right" } });
    registered = { clientId: "corp", clientSecret: "wrong" };
    const status = await signIn();
    expect(status.phase).toBe("failed");
    expect(manager.authState("docs", mcp.url)).toBe("none");
  });

  it("does not refresh with a secret once the app is no longer configured", async () => {
    await setup({ noRegistration: true, expiresIn: 60, preRegistered: { corp: "pw" } });
    registered = { clientId: "corp", clientSecret: "pw" };
    await signIn();
    registered = { clientId: "another-app", clientSecret: "pw" };
    // still valid for a minute: kept, but nothing is sent on another app's behalf
    expect(oauth.isValid(`Bearer ${await manager.accessToken("docs", mcp.url)}`)).toBe(true);
    expect(oauth.counts.refresh).toBe(0);
  });

  it("explains a busy redirect port instead of moving to another one", async () => {
    await setup({ noRegistration: true, preRegistered: { corp: null } });
    registered = { clientId: "corp" };
    const blocker = createServer();
    const port = Number(new URL(mcpOAuthRedirectUri(mcp.url)).port);
    await new Promise<void>((resolve) => {
      blocker.once("error", () => resolve());
      blocker.listen(port, "127.0.0.1", resolve);
    });
    try {
      await expect(manager.start("docs", mcp.url)).rejects.toMatchObject({ code: "port-busy" });
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe("MCP sign-in from another computer", () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
  }
  async function redirect(status: McpSignInStatus): Promise<string> {
    const response = await fetch(status.authorizationUrl!, { redirect: "manual" });
    return response.headers.get("location")!;
  }

  it.each(["none", "basic", "post"] as const)("completes a pre-registered %s app remotely and retains its refresh authentication", async (method) => {
    const secret = method === "none" ? undefined : "private-client-secret";
    await setup({
      noRegistration: true, expiresIn: 60, preRegistered: { corp: secret ?? null },
      ...(method === "post" ? { tokenAuthMethods: ["client_secret_post"] } : {}),
    });
    registered = { clientId: "corp", scopes: ["mcp", "offline_access"], ...(secret ? { clientSecret: secret } : {}) };
    const started = await manager.start("docs", mcp.url, undefined, "alice");
    const callback = await redirect(started);
    await expect(manager.completeCallback("docs", started.flowId, callback, "bob")).rejects.toMatchObject({ status: 404 });
    expect((await manager.completeCallback("docs", started.flowId, callback, "alice")).phase).toBe("succeeded");
    expect(oauth.counts.register).toBe(0);
    expect(oauth.isValid(`Bearer ${await manager.accessToken("docs", mcp.url)}`)).toBe(true);
    expect(oauth.counts.refresh).toBe(1);
    await manager.signOut("docs", mcp.url);
    expect(oauth.clientAuths).toEqual(Array.from({ length: 3 }, () => ({ method, clientId: "corp" })));
    expect(oauth.counts.revoke).toBe(1);
  });

  it("completes a pasted redirect with PKCE, without visiting the loopback listener", async () => {
    await setup();
    const started = await manager.start("docs", mcp.url, undefined, "alice");
    const callback = await redirect(started);
    const result = await manager.completeCallback("docs", started.flowId, callback, "alice");
    expect(result).toMatchObject({ phase: "succeeded", authorizationUrl: null });
    expect(oauth.isValid(`Bearer ${await manager.accessToken("docs", mcp.url)}`)).toBe(true);
    await expect(manager.completeCallback("docs", started.flowId, callback, "alice")).rejects.toMatchObject({ status: 409 });
    expect(oauth.counts.token).toBe(1);
  });

  it("isolates starts, status, cancellation and completion by owner", async () => {
    await setup();
    const starting = manager.start("docs", mcp.url, undefined, "alice");
    await expect(manager.start("docs", mcp.url, undefined, "bob")).rejects.toMatchObject({ status: 409 });
    const started = await starting;
    const callback = await redirect(started);
    await expect(manager.start("docs", mcp.url, undefined, "bob")).rejects.toMatchObject({ status: 409 });
    expect(manager.status("docs", started.flowId, "bob")).toBeUndefined();
    expect(() => manager.cancelFlow("docs", "bob", started.flowId)).toThrow();
    await expect(manager.completeCallback("docs", started.flowId, callback, "bob")).rejects.toMatchObject({ status: 404 });
    expect(oauth.counts.token).toBe(0);
    expect((await manager.completeCallback("docs", started.flowId, callback, "alice")).phase).toBe("succeeded");
  });

  it("rejects malformed callbacks without spending the flow or requesting their addresses", async () => {
    await setup();
    const started = await manager.start("docs", mcp.url);
    const callback = await redirect(started);
    const variants = [
      "not a URL", "x".repeat(16_385),
      callback.replace("127.0.0.1", "attacker.example"),
      callback.replace("http:", "https:"),
      callback.replace("127.0.0.1", "user:pass@127.0.0.1"),
      callback.replace("/mcp-oauth/callback", "/other"),
      callback + "#fragment", callback + "&code=duplicate", callback + "&error=access_denied",
      callback + "&iss=https%3A%2F%2Fwrong.example",
    ];
    const wrongState = new URL(callback);
    wrongState.searchParams.set("state", "wrong");
    variants.push(wrongState.href);
    const wrongPort = new URL(callback);
    wrongPort.port = String(Number(wrongPort.port) + 1);
    variants.push(wrongPort.href);
    for (const invalid of variants) {
      await expect(manager.completeCallback("docs", started.flowId, invalid)).rejects.toMatchObject({ status: 400 });
      expect(manager.status("docs", started.flowId)?.phase).toBe("waiting");
    }
    expect(oauth.counts.token).toBe(0);
    expect((await manager.completeCallback("docs", started.flowId, callback)).phase).toBe("succeeded");
  });

  it("reports a pasted provider denial without exposing its error description", async () => {
    await setup({ deny: true });
    const started = await manager.start("docs", mcp.url);
    const result = await manager.completeCallback("docs", started.flowId, await redirect(started) + "&error_description=private");
    expect(result).toMatchObject({ phase: "failed", message: "Sign-in was not approved." });
    expect(JSON.stringify(result)).not.toContain("private");
    expect(oauth.counts.token).toBe(0);
  });

  it.each(["cancel", "revoke", "forget", "expire"])("rejects a pasted callback after %s", async (action) => {
    await setup({}, action === "expire" ? 100 : undefined);
    const started = await manager.start("docs", mcp.url);
    const callback = await redirect(started);
    if (action === "cancel") manager.cancelFlow("docs", "loopback", started.flowId);
    if (action === "revoke") manager.revokeOwner("loopback");
    if (action === "forget") manager.forget("docs");
    if (action === "expire") await expect.poll(() => manager.status("docs", started.flowId)?.phase).toBe("expired");
    await expect(manager.completeCallback("docs", started.flowId, callback)).rejects.toThrow();
    expect(oauth.counts.token).toBe(0);
    expect(manager.authState("docs", mcp.url)).toBe("none");
  });

  it("checks session expiry even before its revocation event is delivered", async () => {
    await setup();
    manager.dispose();
    let live = true;
    manager = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), isOwnerLive: () => live });
    const started = await manager.start("docs", mcp.url, undefined, "alice");
    const callback = await redirect(started);
    live = false;
    await expect(manager.completeCallback("docs", started.flowId, callback, "alice")).rejects.toMatchObject({ status: 409 });
    expect(oauth.counts.token).toBe(0);
  });

  it("releases a dead owner's waiting flow before accepting another admin's start", async () => {
    await setup();
    manager.dispose();
    let aliceLive = true;
    manager = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), isOwnerLive: (owner) => owner !== "alice" || aliceLive });
    const old = await manager.start("docs", mcp.url, undefined, "alice");
    aliceLive = false;
    const current = await manager.start("docs", mcp.url, undefined, "bob");
    expect(current.phase).toBe("waiting");
    expect(current.flowId).not.toBe(old.flowId);
    expect(manager.status("docs", current.flowId, "bob")?.phase).toBe("waiting");
    expect(manager.status("docs", old.flowId, "alice")).toBeUndefined();
  });

  it("does not let an old cancellation cancel a new attempt", async () => {
    await setup();
    const old = await manager.start("docs", mcp.url);
    manager.cancel("docs");
    const current = await manager.start("docs", mcp.url);
    expect(() => manager.cancelFlow("docs", "loopback", old.flowId)).toThrow();
    expect(manager.status("docs", current.flowId)?.phase).toBe("waiting");
  });

  it("revokes a start still waiting for registration", async () => {
    const entered = deferred();
    const release = deferred();
    await setup({ beforeRegister: async () => { entered.resolve(); await release.promise; } });
    const started = manager.start("docs", mcp.url, undefined, "alice");
    const rejected = expect(started).rejects.toMatchObject({ status: 409 });
    await entered.promise;
    manager.revokeOwner("alice");
    release.resolve();
    await rejected;
    expect(manager.authState("docs", mcp.url)).toBe("none");
  });

  it("spends one code when pasted and listener callbacks race, and discards tokens on logout", async () => {
    const entered = deferred();
    const release = deferred();
    await setup({ beforeToken: async () => { entered.resolve(); await release.promise; } });
    const started = await manager.start("docs", mcp.url, undefined, "alice");
    const callback = await redirect(started);
    const completing = manager.completeCallback("docs", started.flowId, callback, "alice");
    const rejected = expect(completing).rejects.toMatchObject({ status: 409 });
    await entered.promise;
    expect((await fetch(callback)).status).toBe(409);
    await expect(manager.completeCallback("docs", started.flowId, callback, "alice")).rejects.toMatchObject({ status: 409 });
    manager.revokeOwner("alice");
    release.resolve();
    await rejected;
    expect(oauth.counts.token).toBe(1);
    expect(manager.authState("docs", mcp.url)).toBe("none");
    await expect.poll(() => oauth.counts.revoke).toBe(1);
  });
});

describe("McpOAuthManager sign-in from a browser on another computer", () => {
  const elsewhere = { remote: true, origin: "https://cloud.example" };

  /** Where the approval sends the browser, without following it. */
  async function returnAddress(status: McpSignInStatus): Promise<URL> {
    return new URL((await fetch(status.authorizationUrl!, { redirect: "manual" })).headers.get("location")!);
  }

  const portFree = (port: number) => new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });

  it("registers for this server's https address and listens on no loopback port", async () => {
    await setup();
    mcp = { ...mcp, url: await withFreeSignInPort(mcp.url) };
    const started = await manager.start("docs", mcp.url, undefined, "alice", elsewhere);
    const link = new URL(started.authorizationUrl!);
    expect(link.searchParams.get("redirect_uri")).toBe("https://cloud.example/mcp-oauth/callback");
    expect(started.pasteBack).toBeUndefined();
    expect(await portFree(Number(new URL(mcpOAuthRedirectUri(mcp.url)).port))).toBe(true);

    const callback = await returnAddress(started);
    expect(callback.origin + callback.pathname).toBe("https://cloud.example/mcp-oauth/callback");
    const page = await manager.publicCallback("cloud.example", callback.search);
    expect(page).toEqual({ status: 200, text: "Signed in. You can close this tab and return to Hattera." });
    expect(manager.status("docs", started.flowId, "alice")?.phase).toBe("succeeded");
    expect(oauth.isValid(`Bearer ${await manager.accessToken("docs", mcp.url)}`)).toBe(true);

    // the same address again: the code is spent, and never echoed
    const replay = await manager.publicCallback("cloud.example", callback.search);
    expect(replay.status).toBe(409);
    expect(replay.text).not.toContain(callback.searchParams.get("code"));
    expect(oauth.counts.token).toBe(1);
  });

  it("answers a wrong state or another address with a plain 400 and keeps waiting", async () => {
    await setup();
    const started = await manager.start("docs", mcp.url, undefined, "alice", elsewhere);
    const callback = await returnAddress(started);
    const forged = new URLSearchParams(callback.search);
    forged.set("state", "forged");
    for (const [host, search] of [["cloud.example", `?${forged}`], ["attacker.example", callback.search], [undefined, callback.search], ["cloud.example", ""]] as const) {
      expect(await manager.publicCallback(host, search)).toEqual({ status: 400, text: "Invalid sign-in callback. Return to Hattera and try again." });
    }
    expect(manager.status("docs", started.flowId, "alice")?.phase).toBe("waiting");
    expect(oauth.counts.token).toBe(0);
    expect((await manager.publicCallback("CLOUD.example", callback.search)).status).toBe(200);
  });

  it("refuses a callback after the sign-in expired", async () => {
    await setup({}, 100);
    const started = await manager.start("docs", mcp.url, undefined, "alice", elsewhere);
    const callback = await returnAddress(started);
    await expect.poll(() => manager.status("docs", started.flowId, "alice")?.phase).toBe("expired");
    expect((await manager.publicCallback("cloud.example", callback.search)).status).toBe(409);
    expect(oauth.counts.token).toBe(0);
  });

  it("reports a denied approval on the page without the server's own words", async () => {
    await setup({ deny: true });
    const started = await manager.start("docs", mcp.url, undefined, "alice", elsewhere);
    const callback = await returnAddress(started);
    const page = await manager.publicCallback("cloud.example", `${callback.search}&error_description=private`);
    expect(page).toEqual({ status: 400, text: "Sign-in was not approved. You can close this tab." });
    expect(manager.status("docs", started.flowId, "alice")?.phase).toBe("failed");
  });

  it("never completes a loopback sign-in through the public address", async () => {
    await setup();
    const started = await manager.start("docs", mcp.url, undefined, "alice");
    const callback = await returnAddress(started);
    expect((await manager.publicCallback(callback.host, callback.search)).status).toBe(400);
    expect(manager.status("docs", started.flowId, "alice")?.phase).toBe("waiting");
  });

  it("falls back to the loopback callback, pasted, when the server refuses the https address", async () => {
    await setup({ refuseRedirect: (uri) => uri.startsWith("https:") });
    const started = await manager.start("docs", mcp.url, undefined, "alice", elsewhere);
    expect(new URL(started.authorizationUrl!).searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp-oauth\/callback$/);
    expect(started.pasteBack).toBe(true);
    expect(oauth.counts.register).toBe(2);
    const callback = await returnAddress(started);
    expect((await manager.completeCallback("docs", started.flowId, callback.href, "alice")).phase).toBe("succeeded");
  });

  it("keeps an app registered in advance on its loopback redirect, pasted", async () => {
    await setup({ noRegistration: true, preRegistered: { corp: null } });
    registered = { clientId: "corp" };
    const started = await manager.start("docs", mcp.url, undefined, "alice", elsewhere);
    expect(new URL(started.authorizationUrl!).searchParams.get("redirect_uri")).toBe(mcpOAuthRedirectUri(mcp.url));
    expect(started.pasteBack).toBe(true);
    expect(oauth.counts.register).toBe(0);
  });

  it("asks a browser on this machine to paste nothing", async () => {
    await setup();
    const started = await manager.start("docs", mcp.url, undefined, "loopback", { remote: false, origin: "https://cloud.example" });
    expect(new URL(started.authorizationUrl!).searchParams.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:/);
    expect(started.pasteBack).toBeUndefined();
  });
});

describe("mcpCallbackOrigin", () => {
  it("uses the origin the browser proved when nothing is configured or it is configured", () => {
    expect(mcpCallbackOrigin("https://me.fly.dev", [])).toBe("https://me.fly.dev");
    expect(mcpCallbackOrigin("https://bots.acme.com", ["https://me.fly.dev", "https://bots.acme.com"])).toBe("https://bots.acme.com");
  });

  it("prefers a configured address over one nobody vouched for", () => {
    expect(mcpCallbackOrigin("https://elsewhere.example", ["https://me.fly.dev"])).toBe("https://me.fly.dev");
    expect(mcpCallbackOrigin(null, [null, undefined, "https://me.fly.dev/"])).toBe("https://me.fly.dev");
  });

  it("returns null for plain http, a path or credentials", () => {
    expect(mcpCallbackOrigin("http://192.168.1.5:3000", [])).toBeNull();
    expect(mcpCallbackOrigin(null, ["http://me.example", "https://me.example/omb", "https://user:pw@me.example", "not a url"])).toBeNull();
    expect(mcpCallbackOrigin(null, [])).toBeNull();
  });
});

describe("a sign-in by code", () => {
  const POLL_MS = 20;
  /** An app that knows Hattera only as registered by hand, and takes no secret. */
  async function setupByCode(options: FakeOAuthOptions = {}, extra: { isOwnerLive?: (owner: string) => boolean } = {}) {
    await setup({ noRegistration: true, preRegistered: { hattera: null }, device: { interval: POLL_MS / 1000 }, ...options });
    registered = { clientId: "hattera", scopes: ["repo", "read:org"], device: true };
    manager = new McpOAuthManager({ file: join(dir, "mcp-oauth.json"), pollMs: POLL_MS, clients: () => registered, ...extra });
  }
  const asked = async (times: number) => {
    for (let i = 0; i < 200 && oauth.deviceAsked.length < times; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(oauth.deviceAsked.length).toBeGreaterThanOrEqual(times);
  };
  const quiet = async () => {
    const before = oauth.deviceAsked.length;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS * 5));
    expect(oauth.deviceAsked.length).toBe(before);
  };

  it("shows a code and its page, asks until the person approved, and signs in without a secret", async () => {
    await setupByCode();
    const started = await manager.start("docs", mcp.url, undefined, "someone", { remote: true, origin: "https://hattera.example.com" });
    // The same wherever the browser is: nothing comes back to this machine.
    expect(started).toMatchObject({ phase: "waiting", userCode: "WDJB-MJHT", authorizationUrl: `${oauth.issuer}/device` });
    expect(started.pasteBack).toBeUndefined();
    expect(Object.fromEntries(oauth.lastDevice!)).toMatchObject({ client_id: "hattera", scope: "repo read:org" });
    await asked(2);
    expect(manager.authState("docs", mcp.url)).toBe("none");
    oauth.deviceAnswer = "approved";
    await expect.poll(() => manager.status("docs", started.flowId, "someone")?.phase).toBe("succeeded");
    const ended = manager.status("docs", started.flowId, "someone")!;
    expect([ended.userCode, ended.authorizationUrl]).toEqual([undefined, null]);
    expect(oauth.isValid(`Bearer ${await manager.accessToken("docs", mcp.url)}`)).toBe(true);
    expect(new Set(oauth.clientAuths.map((auth) => `${auth.method} ${auth.clientId}`))).toEqual(new Set(["none hattera"]));
    expect(oauth.counts.register).toBe(0);
    await quiet();
  });

  it("gives the same code to a second start, and none to another browser", async () => {
    await setupByCode();
    const [first, second] = await Promise.all([manager.start("docs", mcp.url), manager.start("docs", mcp.url)]);
    expect([second.flowId, second.userCode]).toEqual([first.flowId, first.userCode]);
    await expect(manager.start("docs", mcp.url, undefined, "other")).rejects.toMatchObject({ status: 409 });
    expect(manager.status("docs", first.flowId, "other")).toBeUndefined();
  });

  it("waits longer each time the server finds it too often", async () => {
    await setupByCode({ errorsAs200: true });
    oauth.deviceAnswer = "slow_down";
    await manager.start("docs", mcp.url);
    await asked(4);
    const gaps = oauth.deviceAsked.slice(1).map((at, index) => at - oauth.deviceAsked[index]!);
    // 2, 3 and 4 times the first interval; a timer may fire a moment early.
    gaps.slice(0, 3).forEach((gap, index) => expect(gap).toBeGreaterThan(POLL_MS * (index + 2) - 3));
  });

  it("goes on while the server has trouble of its own, and no longer waits for it afterwards", async () => {
    await setupByCode();
    oauth.deviceAnswer = 503;
    const started = await manager.start("docs", mcp.url);
    await asked(4);
    oauth.deviceAnswer = "authorization_pending";
    await asked(7);
    const gaps = oauth.deviceAsked.slice(1).map((at, index) => at - oauth.deviceAsked[index]!);
    expect(gaps[2]!).toBeGreaterThan(POLL_MS * 8 - 3);
    // The fifth question ends the trouble; from then on the first interval counts.
    expect(gaps[5]!).toBeLessThan(POLL_MS * 6);
    expect(manager.status("docs", started.flowId)?.phase).toBe("waiting");
    oauth.deviceAnswer = "approved";
    expect((await settled("docs", started.flowId)).phase).toBe("succeeded");
  });

  it.each([
    ["access_denied", "failed", /not approved/],
    ["expired_token", "expired", /expired/],
    ["incorrect_device_code", "failed", /did not accept/],
  ])("ends with %s, and asks no more", async (answer, phase, message) => {
    await setupByCode({ errorsAs200: true });
    oauth.deviceAnswer = answer;
    const started = await manager.start("docs", mcp.url);
    const ended = await settled("docs", started.flowId);
    expect(ended.phase).toBe(phase);
    expect(ended.message).toMatch(message);
    expect(manager.authState("docs", mcp.url)).toBe("none");
    await quiet();
  });

  it("stops asking when the code has run out, or the person cancels or leaves", async () => {
    let live = true;
    await setupByCode({ device: { interval: POLL_MS / 1000, expiresIn: 0.1 } }, { isOwnerLive: () => live });
    const started = await manager.start("docs", mcp.url);
    expect((await settled("docs", started.flowId)).phase).toBe("expired");
    await quiet();
    oauth.options.device!.expiresIn = 900;
    const second = await manager.start("docs", mcp.url);
    manager.cancelFlow("docs", "loopback", second.flowId);
    await quiet();
    const third = await manager.start("docs", mcp.url);
    live = false;
    expect((await settled("docs", third.flowId)).phase).toBe("cancelled");
    await quiet();
  });

  it.each([2_147_484, 1e300])("does not ask without a pause when the server wants %s seconds between questions", async (interval) => {
    await setupByCode({ device: { interval } });
    const started = await manager.start("docs", mcp.url);
    await quiet();
    expect(oauth.deviceAsked).toEqual([]);
    expect(manager.status("docs", started.flowId)?.phase).toBe("waiting");
  });

  it("takes an approval whose tokens are on their way when the code ends", async () => {
    await setupByCode({ device: { interval: POLL_MS / 1000, expiresIn: 0.15 }, beforeToken: () => new Promise((resolve) => setTimeout(resolve, 200)) });
    oauth.deviceAnswer = "approved";
    const started = await manager.start("docs", mcp.url);
    expect((await settled("docs", started.flowId)).phase).toBe("succeeded");
    expect(manager.authState("docs", mcp.url)).toBe("signed-in");
  });

  it("keeps no tokens that arrive after a cancellation, and gives them back", async () => {
    let arrive!: () => void;
    const gate = new Promise<void>((resolve) => { arrive = resolve; });
    await setupByCode({ beforeToken: () => gate });
    oauth.deviceAnswer = "approved";
    const started = await manager.start("docs", mcp.url);
    await asked(1);
    manager.cancelFlow("docs", "loopback", started.flowId);
    arrive();
    await expect.poll(() => oauth.counts.revoke).toBe(1);
    expect(manager.authState("docs", mcp.url)).toBe("none");
    expect(manager.status("docs", started.flowId)?.phase).toBe("cancelled");
  });

  it("takes no redirect URL, pasted or at its own address", async () => {
    await setupByCode();
    const started = await manager.start("docs", mcp.url);
    await expect(manager.completeCallback("docs", started.flowId, "http://127.0.0.1:20000/mcp-oauth/callback?state=&code=x")).rejects.toMatchObject({ status: 400 });
    expect((await manager.publicCallback("127.0.0.1", "?state=&code=x")).status).toBe(400);
    expect(manager.status("docs", started.flowId)?.phase).toBe("waiting");
  });

  it("says so when the server has no codes, or gives none that can be used", async () => {
    await setupByCode({ device: undefined });
    await expect(manager.start("docs", mcp.url)).rejects.toMatchObject({ code: "no-device-sign-in" });
    for (const answer of [{ error: "device_flow_disabled", device_code: undefined }, { verification_uri: "http://elsewhere.test/device" }, { user_code: "a\nb" }, { user_code: "x".repeat(65) }]) {
      manager.dispose();
      await mcp.close();
      await oauth.close();
      await setupByCode({ device: { answer } });
      await expect(manager.start("docs", mcp.url), JSON.stringify(answer)).rejects.toMatchObject({ code: "no-device-sign-in" });
    }
  });

  it("renews without a secret, and sees that a sign-in is over when the server says so with a 200", async () => {
    await setupByCode({ expiresIn: 60, errorsAs200: true });
    oauth.deviceAnswer = "approved";
    const started = await manager.start("docs", mcp.url);
    expect((await settled("docs", started.flowId)).phase).toBe("succeeded");
    const token = await manager.accessToken("docs", mcp.url);
    expect(oauth.isValid(`Bearer ${token}`)).toBe(true);
    expect(oauth.counts.refresh).toBe(1);
    oauth.options.rejectRefresh = true;
    expect(await manager.accessToken("docs", mcp.url, token!)).toBeNull();
    expect(manager.authState("docs", mcp.url)).toBe("needs-sign-in");
  });
});
