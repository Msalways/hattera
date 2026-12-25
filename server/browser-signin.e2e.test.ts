// The owner's own browser on this computer, signed in by the CLI that started
// the server (server/routes/browser-signin.ts), on the real server with the
// fake Claude CLI. While one bot (Pip) works:
//
// - a bare local request, which is what a bot's own shell sends, still may
//   not raise another bot's level, nor mint itself a pairing code or a
//   sign-in link to get around that; the refusal names Pip;
// - the serving CLI's secret mints a single-use link; only a browser on this
//   server's own page redeems it, into a session cookie;
// - that browser session raises Ada from Ask to Approve for me;
// - neither the secret nor the link reaches the engine's environment or
//   arguments, or the server's output.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { verificationServerEnvironment } from "../scripts/control-hattera.ts";
import { findLocalRuntime, readLocalRuntime } from "./local-runtime.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const CLI_SECRET = randomBytes(32).toString("base64url");

let child: ChildProcess;
let home = "";
let base = "";
let origin = "";
let log = "";
let dump = "";

type Answer = { status: number; body: any; headers: Headers };
const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Answer> => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => ({})), headers: res.headers };
};

async function until<T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${log.slice(-3_000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function makeBot(name: string) {
  const created = await call("POST", "/api/bots", { name });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const patched = await call("PATCH", `/api/bots/${created.body.bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-fake" }, approvalMode: "ask" });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return patched.body.bot as { id: string; name: string; threadId: string };
}

const level = async (id: string) =>
  ((await call("GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; approvalMode?: string }>).find((bot) => bot.id === id)?.approvalMode ?? "ask";

posixOnly("signing in the owner's browser while a bot works", () => {
  let ada: { id: string; name: string };
  let pip: { id: string; name: string };

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-browser-signin-"));
    dump = join(home, "fake-claude-dump.json");
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE } } } }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    origin = base;
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
        OMB_LOOPBACK_TRUST: "owner", TMPDIR: tmpdir(), OMB_CLI_OWNER_STDIN: "1",
        FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP: dump,
      },
      // The secret arrives as `hattera serve` sends it: one line on stdin.
      stdio: ["pipe", "pipe", "pipe"],
    });
    child.stdin!.end(`${CLI_SECRET}\n`);
    child.stdout!.on("data", (chunk) => (log += chunk));
    child.stderr!.on("data", (chunk) => (log += chunk));
    await until(async () => (await fetch(`${base}/api/health`).catch(() => null))?.ok, "the server to come up", 90_000);
    ada = await makeBot("Ada");
    pip = await makeBot("Pip");
    expect((await call("POST", `/api/bots/${pip.id}/messages`, { text: "keep working" })).status).toBe(202);
    await until(async () => ((await call("GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; busy?: boolean }>)
      .find((bot) => bot.id === pip.id)?.busy, "Pip to be working");
    await until(async () => existsSync(dump), "the engine to start");
  }, 120_000);

  afterAll(async () => {
    if (pip) await call("POST", `/api/bots/${pip.id}/interrupt`, {}).catch(() => undefined);
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    if (home) await removeTempDir(home);
  });

  it("still refuses a bare local request, the way a bot's shell would send it, and names the working bot", async () => {
    for (const headers of [{}, { origin, "sec-fetch-site": "same-origin" }] as Array<Record<string, string>>) {
      const raised = await call("PATCH", `/api/bots/${ada.id}`, { approvalMode: "auto" }, headers);
      expect(raised.status, JSON.stringify(raised.body)).toBe(409);
      expect(raised.body).toMatchObject({ code: "widen_needs_person", workingBots: ["Pip"] });
      expect(raised.body.error).toMatch(/^Pip is working, and this browser is not signed in/);
    }
    expect(await level(ada.id)).toBe("ask");
    // Nor may it mint itself a credential that would prove a person.
    const pairing = await call("POST", "/api/auth/pairing", {});
    expect(pairing.status).toBe(409);
    expect(pairing.body.code).toBe("widen_needs_person");
    const link = await call("POST", "/api/auth/browser-signin", {});
    expect(link.status).toBe(409);
    expect(link.body.workingBots).toEqual(["Pip"]);
    // A guessed secret is a bare local request.
    expect((await call("POST", "/api/auth/browser-signin", {}, { "x-openmausbot-cli-owner": "x".repeat(43) })).status).toBe(409);
  });

  it("signs the owner's browser in with the serving CLI's link, and that browser may raise Ada while Pip works", async () => {
    const minted = await call("POST", "/api/auth/browser-signin", {}, { "x-openmausbot-cli-owner": CLI_SECRET });
    expect(minted.status, JSON.stringify(minted.body)).toBe(200);
    const credential: string = minted.body.credential;
    expect(credential).toMatch(/^omb_pair_[A-Za-z0-9_-]{43}$/);
    expect(minted.body.expiresAt - Date.now()).toBeLessThanOrEqual(60_000);
    const exchange = (headers: Record<string, string>, attemptId = randomBytes(8).toString("hex")) =>
      call("POST", "/api/auth/pair", { code: credential, browser: true, cookie: true, label: "Chrome on Mac", attemptId }, headers);

    // The page says whose sign-in it is before anything is spent: nobody's account.
    expect((await call("POST", "/api/auth/pair", { code: credential, browser: true, preview: true })).body).toMatchObject({ owner: null });
    // Not a browser on this server's page: a client that says nothing, or another site.
    expect((await exchange({})).status).toBe(403);
    expect((await exchange({ origin: "https://evil.example" })).status).toBe(403);
    expect((await exchange({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    // Nor as an app's bearer token, which a browser sign-in never is.
    expect((await call("POST", "/api/auth/pair", { code: credential, label: "curl" }, { origin })).status).toBe(401);

    const signedIn = await exchange({ origin, "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" });
    expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
    const cookie = signedIn.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    const sessionCookie = cookie.split(";")[0]!;
    // Single use.
    expect((await exchange({ origin })).status).toBe(401);

    const browser = { cookie: sessionCookie, origin, "sec-fetch-site": "same-origin" };
    expect((await call("GET", "/api/auth/session", undefined, browser)).body).toMatchObject({ kind: "session", scopes: ["admin", "client"] });
    const raised = await call("PATCH", `/api/bots/${ada.id}`, { approvalMode: "auto" }, browser);
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    expect(await level(ada.id)).toBe("auto");
    // Its token is a cookie, never a bearer, and its changes come only from its own page.
    const token = sessionCookie.split("=")[1]!;
    expect((await call("PATCH", `/api/bots/${ada.id}`, { approvalMode: "ask" }, { authorization: `Bearer ${token}` })).status).toBe(401);
    expect((await call("PATCH", `/api/bots/${ada.id}`, { approvalMode: "ask" }, { cookie: sessionCookie })).status).toBe(403);

    // The serving CLI may also print a phone pairing code while Pip works.
    expect((await call("POST", "/api/auth/pairing", {}, { "x-openmausbot-cli-owner": CLI_SECRET })).status).toBe(200);

    // Neither secret reached the working engine or the server's output.
    const engine = readFileSync(dump, "utf8");
    for (const secret of [CLI_SECRET, credential, token]) {
      expect(engine).not.toContain(secret);
      expect(log).not.toContain(secret);
    }
    const seen = JSON.parse(engine) as { env?: Record<string, string>; argv?: string[] };
    expect(seen.env).toBeTruthy();
    expect(Object.keys(seen.env!)).not.toContain("OMB_CLI_OWNER_STDIN");
    expect(JSON.stringify(seen.argv ?? [])).not.toContain("omb_pair_");
  });
});

// The whole way the owner goes: `hattera web` itself, with the system's opener
// replaced by a script on PATH that keeps the page it was asked to open.
// CI only: it runs the real command, which leaves a real server running until
// the test stops it. On an owner's Mac such a server may reach for the login
// keychain, and a local related run must never start one.
const onCi = describe.skipIf(process.platform === "win32" || process.env.CI !== "true");
onCi("hattera web, from the command to a raised level", () => {
  it("signs the browser in, which then raises a level while a bot works; a second run cannot, and says so", async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    const webHome = mkdtempSync(join(tmpdir(), "omb-web-signin-"));
    const bin = join(webHome, "bin");
    const openedFile = join(webHome, "opened");
    mkdirSync(bin);
    mkdirSync(join(webHome, "tmp"));
    for (const name of ["open", "xdg-open"]) {
      writeFileSync(join(bin, name), `#!/bin/sh\nif [ -f "$1" ]; then /bin/cat "$1" > "${openedFile}"; else printf %s "$1" > "${openedFile}"; fi\n`, { mode: 0o755 });
    }
    writeFileSync(join(webHome, "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE } } } }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    const environment = verificationServerEnvironment({ FAKE_CLAUDE_MODE: "hang" }, webHome, port);
    delete environment.OMB_LOOPBACK_TRUST;
    Object.assign(environment, { PATH: `${bin}:${environment.PATH}`, DISPLAY: ":0" });
    const web = async () => {
      let output = "";
      const command = spawn(process.execPath, ["--experimental-strip-types", join(SERVER_DIR, "hattera.ts"), "web", "--port", String(port), "--data-dir", webHome], { env: environment, stdio: ["ignore", "pipe", "pipe"] });
      command.stdout.on("data", (chunk) => (output += chunk));
      command.stderr.on("data", (chunk) => (output += chunk));
      const code = await new Promise((resolve) => command.once("close", resolve));
      expect(code, output).toBe(0);
      return { output, opened: readFileSync(openedFile, "utf8") };
    };
    try {
      const first = await web();
      const credential = /#signin=(omb_pair_[A-Za-z0-9_-]{43})"/.exec(first.opened)?.[1];
      expect(credential, first.output).toBeTruthy();
      expect(first.output).not.toContain("omb_pair_");
      const page = { origin: base, "sec-fetch-site": "same-origin" };
      const signedIn = await call("POST", "/api/auth/pair", { code: credential, browser: true, cookie: true, label: "Chrome on Mac", attemptId: randomBytes(8).toString("hex") }, page);
      expect(signedIn.status, JSON.stringify(signedIn.body)).toBe(200);
      const browser = { ...page, cookie: (signedIn.headers.get("set-cookie") ?? "").split(";")[0]! };

      const ada = await makeBot("Ada");
      const pip = await makeBot("Pip");
      expect((await call("POST", `/api/bots/${pip.id}/messages`, { text: "keep working" })).status).toBe(202);
      await until(async () => ((await call("GET", "/api/bots?messages=0")).body.bots as Array<{ id: string; busy?: boolean }>).find((bot) => bot.id === pip.id)?.busy, "Pip to be working");

      const refused = await call("PATCH", `/api/bots/${ada.id}`, { approvalMode: "auto" });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ code: "widen_needs_person", signIn: { servingTerminal: false, openCommand: true, port, setupCode: "none" } });
      expect(refused.body.error).toContain(`hattera open --port ${port}`);
      // Told on this computer only: a request that came through a proxy learns neither.
      const environmentPath = "/.well-known/openmausbot/environment";
      expect((await call("GET", environmentPath)).body.localSignIn).toMatchObject({ servingTerminal: false, openCommand: true, port, setupCode: "none" });
      expect((await call("GET", environmentPath, undefined, { "x-forwarded-for": "203.0.113.20" })).body).not.toHaveProperty("localSignIn");
      expect((await call("PATCH", `/api/bots/${ada.id}`, { approvalMode: "auto" }, browser)).status).toBe(200);
      expect(await level(ada.id)).toBe("auto");

      const second = await web();
      expect(second.opened).toBe(base);
      expect(second.output).toContain("Opened Hattera without a new sign-in link: Pip is working.");
      expect(second.output).not.toMatch(/press Enter/i);
      await call("POST", `/api/bots/${pip.id}/interrupt`, {});
    } finally {
      const running = await findLocalRuntime(webHome);
      if (running) {
        await call("POST", "/api/local-runtime/stop", { pid: running.pid, environmentId: running.environmentId });
        await expect.poll(() => readLocalRuntime(webHome), { timeout: 30_000 }).toBeNull();
      }
      await removeTempDir(webHome);
    }
  }, 180_000);
});

// CI only, for the reason above.
onCi("a server that does not trust commands on this computer", () => {
  it("refuses a sign-in link with its code and the ways that it has, which follow its state", async () => {
    const serviceHome = mkdtempSync(join(tmpdir(), "omb-service-signin-"));
    mkdirSync(join(serviceHome, "tmp"));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    const environment = verificationServerEnvironment({}, serviceHome, port);
    environment.OMB_LOOPBACK_TRUST = "service";
    environment.OMB_CLI_OWNER_STDIN = "1";
    let output = "";
    const server = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), env: environment, stdio: ["pipe", "pipe", "pipe"] });
    server.stdout.on("data", (chunk) => (output += chunk));
    server.stderr.on("data", (chunk) => (output += chunk));
    const refused = async () => call("POST", "/api/auth/browser-signin", {});
    try {
      server.stdin.write(`${CLI_SECRET}\n`);
      await until(async () => (await fetch(`${base}/api/health`).catch(() => null))?.ok, "the server to come up", 90_000);
      const first = await refused();
      expect(first.status).toBe(403);
      expect(first.body).toMatchObject({ code: "service_trust", signIn: { servingTerminal: null, openCommand: false, port, setupCode: "open", accountSignIn: false, pairingCode: false } });
      server.stdin.write("enter on\n");
      await until(async () => (await refused()).body.signIn?.servingTerminal === true, "Enter to be named");
      // The first owner device pairs with the setup code, which is then gone.
      const code = /setup code: ([A-Z0-9-]+)/.exec(output)![1]!;
      expect((await call("POST", "/api/auth/pair", { code, label: "first device" })).status).toBe(200);
      expect((await refused()).body.signIn).toMatchObject({ setupCode: "none", pairingCode: true });
      // The serving process is gone, and its terminal with it.
      server.stdin.end();
      await until(async () => (await refused()).body.signIn?.servingTerminal === false, "the terminal to be forgotten");
    } finally {
      await waitForExit(server, { signal: "SIGTERM" });
      await removeTempDir(serviceHome);
    }
  }, 150_000);
});
