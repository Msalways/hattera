import { mkdtempSync, rmSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RequestAuth, SignInElsewhere } from "../request-auth.ts";
import { SessionRegistry } from "../sessions.ts";
import { BROWSER_SIGN_IN_TTL_MS, browserSignInRefusal, createBrowserSignInRoutes } from "./browser-signin.ts";
import { PASS, type RouteContext } from "./table.ts";

const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const cli: RequestAuth = { kind: "loopback", scopes: ["admin", "client"], cliOwner: true };

describe("who may mint a browser sign-in link", () => {
  it("is the serving CLI at any time, even while bots work", () => {
    expect(browserSignInRefusal(cli, [])).toBeNull();
    expect(browserSignInRefusal(cli, ["Lumen"])).toBeNull();
  });

  it("is a bare local request on an owner-trust server only while no bot works", () => {
    expect(browserSignInRefusal(owner, [])).toBeNull();
    const refused = browserSignInRefusal(owner, ["Lumen"]);
    expect(refused?.status).toBe(409);
    expect(refused?.body).toMatchObject({ code: "widen_needs_person", workingBots: ["Lumen"] });
  });

  it("is never a signed-in session, which is sent only to a way that is there", () => {
    const session = { kind: "session", via: "cookie", scopes: ["admin", "client"], session: {} as never } as const;
    const refused = (servingTerminal: boolean) => browserSignInRefusal(session, [], { servingTerminal, openCommand: true, port: 8799, setupCode: "none", accountSignIn: false, pairingCode: true });
    expect(refused(true)).toMatchObject({ status: 403, body: { code: "already_signed_in", error: expect.stringContaining("terminal where Hattera runs") } });
    expect(refused(false)?.body.error).not.toContain("terminal");
  });
});

describe("POST /api/auth/browser-signin", () => {
  let dir = "";
  let clock = 1_000_000;
  let sessions: SessionRegistry;
  let working: string[] = [];
  let unavailable: SignInElsewhere | null = null;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-browser-signin-"));
    clock = 1_000_000;
    working = [];
    unavailable = null;
    sessions = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => clock });
  });
  afterEach(() => {
    sessions.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const call = async (auth: RequestAuth, method = "POST", path = "/api/auth/browser-signin") => {
    const route = createBrowserSignInRoutes({ sessions, unavailable: () => unavailable, workingBots: () => working });
    let answer: { status: number; body: any } | null = null;
    const headers: Record<string, string> = {};
    const res = { setHeader: (name: string, value: string) => { headers[name] = value; } } as unknown as ServerResponse;
    const out = await route({
      req: {} as never, res, url: new URL(path, "http://127.0.0.1"), path, method, auth,
      json: ((_res: unknown, status: number, body: unknown) => { answer = { status, body }; }) as unknown as RouteContext["json"],
      readBody: (async () => ({})) as unknown as RouteContext["readBody"],
    });
    return { out, answer: answer as { status: number; body: any } | null, headers };
  };
  const redeem = (credential: string, browser = true) =>
    sessions.exchange({ code: credential, label: "Chrome on Mac", source: "127.0.0.1", browser });

  it("hands the serving CLI a single-use browser link that expires within a minute", async () => {
    working = ["Lumen"];
    const { answer, headers } = await call(cli);
    expect(answer?.status).toBe(200);
    expect(headers["cache-control"]).toBe("no-store");
    expect(answer?.body.credential).toMatch(/^omb_pair_[A-Za-z0-9_-]{43}$/);
    expect(answer?.body.expiresAt).toBe(clock + BROWSER_SIGN_IN_TTL_MS);
    expect(BROWSER_SIGN_IN_TTL_MS).toBeLessThanOrEqual(60_000);
    // Only a browser sign-in redeems it, as a cookie-only session with the owner's scopes.
    expect(redeem(answer!.body.credential, false)).toMatchObject({ ok: false, status: 401 });
    const first = redeem(answer!.body.credential);
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.session.scopes).toEqual(["admin", "client"]);
    expect(sessions.list().find((session) => first.ok && session.id === first.session.id)).toBeTruthy();
    // Single use.
    expect(redeem(answer!.body.credential)).toMatchObject({ ok: false, status: 401 });
  });

  it("is worthless once it expires", async () => {
    const { answer } = await call(cli);
    clock += BROWSER_SIGN_IN_TTL_MS + 1;
    expect(redeem(answer!.body.credential)).toMatchObject({ ok: false, status: 401 });
  });

  it("refuses a bare local request while a bot works, naming it, and mints nothing", async () => {
    working = ["Pip"];
    const { answer } = await call(owner);
    expect(answer?.status).toBe(409);
    expect(answer?.body.error).toMatch(/^Pip is working/);
    expect(sessions.openPairings()).toHaveLength(0);
  });

  it("is off where the server has another sign-in, and leaves other paths alone", async () => {
    unavailable = { code: "desktop_app", error: "The desktop app is already signed in on this computer." };
    expect((await call(cli)).answer).toEqual({ status: 403, body: unavailable });
    unavailable = null;
    expect((await call(cli, "GET")).answer?.status).toBe(405);
    expect((await call(cli, "POST", "/api/auth/pairing")).out).toBe(PASS);
  });
});
