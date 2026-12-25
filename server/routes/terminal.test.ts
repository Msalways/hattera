// K4: the Terminal tab's ticket route and WebSocket. A plain HTTP server on
// 127.0.0.1 runs only this route module, and the pty is a fake: no Hattera
// server and no shell start here (the real shell is pty.e2e.test.ts, in CI).
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import type { TerminalShell } from "../terminal/env.ts";
import type { Pty } from "../terminal/pty.ts";
import { createTerminalSessions, type TerminalAudit } from "../terminal/sessions.ts";
import { attachUpgrades } from "../upgrade-routes.ts";
import { createTerminalRoutes, parseClientFrame, terminalOwner, terminalSize } from "./terminal.ts";

class FakePty {
  readonly pid = 4242;
  written: string[] = [];
  size: [number, number];
  cwd: string;
  private data = new Set<(chunk: string) => void>();
  constructor(cwd: string, cols: number, rows: number) { this.cwd = cwd; this.size = [cols, rows]; }
  onData = (listener: (chunk: string) => void) => { this.data.add(listener); return { dispose: () => this.data.delete(listener) }; };
  onExit = () => ({ dispose: () => {} });
  write(data: string) { this.written.push(data); for (const listener of this.data) listener(`echo:${data}`); }
  resize(cols: number, rows: number) { this.size = [cols, rows]; }
  kill() {}
  pause() {}
  resume() {}
}

const session = (id: string, scopes: SessionRecord["scopes"]) => ({ id, scopes, label: id } as unknown as SessionRecord);
/** Who the test's requests are, by header: the auth gate is tested in request-auth.test.ts. */
const AUTH: Record<string, RequestAuth> = {
  desktop: { kind: "loopback", scopes: ["admin", "client"] },
  service: { kind: "loopback", scopes: ["client"], trust: "service" },
  owner: { kind: "session", session: session("s-owner", ["admin", "client"]), via: "cookie", scopes: ["admin", "client"] },
  other: { kind: "session", session: session("s-other", ["admin", "client"]), via: "cookie", scopes: ["admin", "client"] },
  phone: { kind: "session", session: session("s-phone", ["client"]), via: "bearer", scopes: ["client"] },
};

let server: Server;
let port: number;
let ptys: FakePty[];
let audits: TerminalAudit[];
let enabled: boolean;
let desktopManaged: boolean;
let folders: Record<string, { botId: string; folder: string } | "no_folder">;
let ptyOk: boolean;
let routes: ReturnType<typeof createTerminalRoutes<string>>;
/** The fake workspace's lease holder (SV-05). */
let holder: "free" | "owner" | "run";
/** Set to make the next lease read fail, as a database error does. */
let leaseFails: boolean;
let auditFails: boolean;
let spawnedEnv: Record<string, string>[];
let sessions: ReturnType<typeof createTerminalSessions<string>>;

const shell: TerminalShell = { file: "/bin/zsh", args: ["-l"], env: { HOME: "/Users/owner" } };

beforeEach(async () => {
  ptys = [];
  audits = [];
  enabled = true;
  desktopManaged = true;
  ptyOk = true;
  folders = { t1: { botId: "pepper", folder: "/work/app" }, personal: "no_folder", home: { botId: "pepper", folder: "/home-itself" }, ws: { botId: "pepper", folder: "/work/ws" } };
  holder = "free";
  leaseFails = auditFails = false;
  spawnedEnv = [];
  sessions = createTerminalSessions<string>({
    spawn: (spawnShell, cwd, cols, rows) => { spawnedEnv.push(spawnShell.env); const pty = new FakePty(cwd, cols, rows); ptys.push(pty); return pty as unknown as Pty; },
    audit: (event) => { if (auditFails) throw new Error("audit-detail"); audits.push(event); },
    killGroup: () => {},
  });
  routes = createTerminalRoutes<string>({
    enabled: () => enabled,
    get desktopManaged() { return desktopManaged; },
    threadFolder: (threadId) => folders[threadId] ?? null,
    checkFolder: (folder) => folder === "/home-itself" ? { ok: false, reason: "the terminal does not open in the home folder itself" } : { ok: true, folder },
    pty: () => ptyOk ? { ok: true, pty: { spawn: () => { throw new Error("unused"); } } as never } : { ok: false, reason: "not built" },
    shell: () => shell,
    shellFor: (folder) => folder === "/work/ws" ? { ...shell, env: { ...shell.env, GIT_CONFIG_COUNT: "2" } } : shell,
    workspace: (folder) => {
      if (folder !== "/work/ws") return null;
      const view = () => { if (leaseFails) throw new Error("lease-detail"); return { workspaceId: "ws-1", holder, ...(holder === "run" ? { runId: "run-1" } : {}), writable: holder !== "run" }; };
      return { workspaceId: "ws-1", lease: view, takeOver: () => { holder = "owner"; return view(); }, handBack: () => { holder = "free"; return view(); } };
    },
    history: (folder) => folder === "/work/ws" ? [{ by: { kind: "bot", botId: "builder", threadId: "t9" }, command: "pnpm test", exitCode: 1, tail: "1 failed", at: 5 }] : [],
    sessions,
    actor: (auth) => auth.kind === "session" ? auth.session.id : "desktop",
  });
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url!, "http://localhost");
    const auth = AUTH[String(req.headers["x-test-auth"] ?? "desktop")]!;
    const answered = await routes.route({ req, res, url, path: url.pathname, method: req.method!, auth, json, readBody });
    if (typeof answered === "symbol") json(res, 404, { error: "not found" });
  };
  server = createServer((req, res) => void handle(req, res));
  attachUpgrades(server, handle, [routes.upgrade]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  routes.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || "{}") }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

const ticketFor = (threadId: string, headers: Record<string, string> = {}) => post(`/api/threads/${threadId}/terminal/ticket`, { cols: 100, rows: 30 }, headers);

/** Open the socket; resolves with the frames and the close, or the refusal status. */
function connect(ticket: string, headers: Record<string, string> = {}, path = "/api/terminal/socket") {
  const socket = new WebSocket(`ws://127.0.0.1:${port}${path}?ticket=${encodeURIComponent(ticket)}`, { headers });
  const frames: unknown[] = [];
  const output: string[] = [];
  const opened = new Promise<number>((resolve) => {
    socket.on("open", () => resolve(101));
    socket.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    socket.on("error", () => resolve(0));
  });
  const closed = new Promise<{ code: number }>((resolve) => socket.on("close", (code) => resolve({ code })));
  socket.on("message", (data, binary) => {
    if (binary) output.push(Buffer.from(data as Buffer).toString("utf8"));
    else frames.push(JSON.parse(String(data)));
  });
  return { socket, frames, output, opened, closed };
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(check()).toBe(true);
};

describe("who may open a terminal", () => {
  const req = (headers: Record<string, string> = {}) => ({ headers, socket: { remoteAddress: "127.0.0.1", remoteFamily: "IPv4" } } as unknown as IncomingMessage);

  it("is the desktop app's owner, or a signed-in admin session, on this computer", () => {
    expect(terminalOwner(req(), AUTH.desktop!, true)).toBe("desktop");
    expect(terminalOwner(req(), AUTH.owner!, false)).toBe("s-owner");
  });

  it("is never a bare loopback caller outside the desktop app: it may be a bot's shell", () => {
    expect(terminalOwner(req(), AUTH.desktop!, false)).toBeNull();
    expect(terminalOwner(req(), AUTH.service!, true)).toBeNull();
    expect(terminalOwner(req(), { kind: "loopback", scopes: ["admin", "client"], cliOwner: true }, true)).toBeNull();
  });

  it("is never a client-role device", () => {
    expect(terminalOwner(req(), AUTH.phone!, true)).toBeNull();
  });

  it("is never anyone through a proxy: a tunnel, a tailnet peer, the phone relay", () => {
    expect(terminalOwner(req({ "x-forwarded-for": "100.64.0.2" }), AUTH.owner!, true)).toBeNull();
    expect(terminalOwner(req({ forwarded: "for=100.64.0.2" }), AUTH.desktop!, true)).toBeNull();
    const ipc = { headers: {}, socket: {} } as unknown as IncomingMessage;
    expect(terminalOwner(ipc, AUTH.owner!, true)).toBeNull();
    expect(terminalOwner(req({ "x-openmausbot-companion": "1" }), AUTH.desktop!, true)).toBeNull();
  });
});

describe("terminal frames", () => {
  it("accepts input and a bounded resize, nothing else", () => {
    expect(parseClientFrame('{"type":"input","data":"ls\\r"}')).toEqual({ type: "input", data: "ls\r" });
    expect(parseClientFrame('{"type":"resize","cols":120,"rows":40}')).toEqual({ type: "resize", cols: 120, rows: 40 });
    expect(parseClientFrame('{"type":"resize","cols":0,"rows":40}')).toBeNull();
    expect(parseClientFrame('{"type":"resize","cols":12.5,"rows":40}')).toBeNull();
    expect(parseClientFrame('{"type":"input","data":5}')).toBeNull();
    expect(parseClientFrame('{"type":"exec","cmd":"rm"}')).toBeNull();
    expect(parseClientFrame("not json")).toBeNull();
    expect(terminalSize(1001, 40)).toBeNull();
    expect(terminalSize(80, 501)).toBeNull();
  });
});

describe("the ticket", () => {
  it("names the folder the server resolved and a single-use ticket", async () => {
    const answer = await ticketFor("t1");
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ folder: "/work/app", socketPath: "/api/terminal/socket" });
    expect(String(answer.body.ticket)).toMatch(/^[\w-]{43}$/);
  });

  it("is refused to anyone but the owner on this computer", async () => {
    expect(await ticketFor("t1", { "x-test-auth": "phone" })).toMatchObject({ status: 403, body: { code: "not_owner" } });
    expect(await ticketFor("t1", { "x-test-auth": "service" })).toMatchObject({ status: 403, body: { code: "not_owner" } });
    expect(await ticketFor("t1", { "x-test-auth": "owner", "x-forwarded-for": "100.64.0.2" })).toMatchObject({ status: 403, body: { code: "not_owner" } });
  });

  it("is refused on a hosted or shared workspace", async () => {
    enabled = false;
    expect(await ticketFor("t1")).toMatchObject({ status: 403, body: { code: "hosted" } });
  });

  it("is refused without a project folder, in a refused folder, or with no pty in this build", async () => {
    expect(await ticketFor("personal")).toMatchObject({ status: 409, body: { code: "no_folder" } });
    expect(await ticketFor("nobody")).toMatchObject({ status: 404 });
    expect(await ticketFor("home")).toMatchObject({ status: 409, body: { code: "folder_refused" } });
    ptyOk = false;
    expect(await ticketFor("t1")).toMatchObject({ status: 503, body: { code: "unavailable" } });
  });

  it("needs a size in range", async () => {
    expect((await post("/api/threads/t1/terminal/ticket", { cols: 0, rows: 30 })).status).toBe(400);
  });
});

describe("the socket", () => {
  it("starts the shell in the ticket's folder at its size, and carries input and output", async () => {
    const { ticket } = (await ticketFor("t1")).body as { ticket: string };
    const client = connect(ticket);
    expect(await client.opened).toBe(101);
    await until(() => client.frames.length > 0);
    expect(client.frames[0]).toEqual({ type: "ready", folder: "/work/app", shell: "/bin/zsh" });
    expect(ptys[0]).toMatchObject({ cwd: "/work/app", size: [100, 30] });
    client.socket.send(JSON.stringify({ type: "input", data: "pwd\r" }));
    client.socket.send(JSON.stringify({ type: "resize", cols: 90, rows: 20 }));
    await until(() => client.output.join("") === "echo:pwd\r");
    await until(() => ptys[0]!.size[0] === 90);
    client.socket.close(1000);
    await client.closed;
    await until(() => audits.some((event) => event.kind === "end"));
    expect(audits.find((event) => event.kind === "end")).toMatchObject({ reason: "closed", owner: "desktop", bytesIn: 4, bytesOut: 9 });
  });

  it("takes a ticket once", async () => {
    const { ticket } = (await ticketFor("t1")).body as { ticket: string };
    const first = connect(ticket);
    expect(await first.opened).toBe(101);
    const second = connect(ticket);
    expect(await second.opened).toBe(403);
    first.socket.close();
    await first.closed;
  });

  it("refuses a ticket another owner was given", async () => {
    const { ticket } = (await ticketFor("t1", { "x-test-auth": "owner" })).body as { ticket: string };
    expect(await connect(ticket, { "x-test-auth": "other" }).opened).toBe(403);
    expect(ptys).toHaveLength(0);
  });

  it("refuses when the conversation's folder changed after the ticket", async () => {
    const { ticket } = (await ticketFor("t1")).body as { ticket: string };
    folders.t1 = { botId: "pepper", folder: "/elsewhere" };
    expect(await connect(ticket).opened).toBe(409);
    expect(ptys).toHaveLength(0);
  });

  it("closes on a malformed frame", async () => {
    const { ticket } = (await ticketFor("t1")).body as { ticket: string };
    const client = connect(ticket);
    await client.opened;
    client.socket.send("rm -rf /");
    expect((await client.closed).code).toBe(1003);
    expect(ptys[0]!.written).toEqual([]);
  });

  it("ends the shell when its owner signs out", async () => {
    const { ticket } = (await ticketFor("t1", { "x-test-auth": "owner" })).body as { ticket: string };
    const client = connect(ticket, { "x-test-auth": "owner" });
    await client.opened;
    await until(() => sessions.count() === 1);
    sessions.closeForOwner("s-owner");
    await client.closed;
    expect(client.frames).toContainEqual({ type: "end", reason: "signed_out" });
  });

  it("refuses a socket path no route claims", async () => {
    expect(await connect("x", {}, "/api/elsewhere").opened).toBe(404);
  });
});

describe("the terminal in a workspace (SV-05)", () => {
  it("starts with the workspace's identity, and is read-only while a run holds the lease until the owner takes over", async () => {
    holder = "run";
    const ticket = await ticketFor("ws");
    const { socket, frames, opened } = connect(String(ticket.body.ticket));
    expect(await opened).toBe(101);
    await until(() => frames.some((frame) => (frame as { type: string }).type === "lease"));
    expect(spawnedEnv.at(-1)).toMatchObject({ GIT_CONFIG_COUNT: "2" });
    expect(frames).toContainEqual({ type: "lease", workspaceId: "ws-1", holder: "run", runId: "run-1", writable: false });
    socket.send(JSON.stringify({ type: "input", data: "rm -rf build\r" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ptys.at(-1)!.written).toEqual([]);
    // Take over: the owner holds the lease, the socket is told, typing goes through.
    expect(await post("/api/threads/ws/terminal/take-over", {})).toMatchObject({ status: 200, body: { holder: "owner", writable: true } });
    await until(() => frames.some((frame) => (frame as { holder?: string }).holder === "owner"));
    socket.send(JSON.stringify({ type: "input", data: "ls\r" }));
    await until(() => ptys.at(-1)!.written.length === 1);
    expect(await post("/api/threads/ws/terminal/hand-back", {})).toMatchObject({ status: 200, body: { holder: "free" } });
    socket.close();
  });

  it("ends the shell and the socket, and logs why, when the lease cannot be read as it opens or on a key press", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      leaseFails = true;
      const first = connect(String((await ticketFor("ws")).body.ticket));
      expect(await first.opened).toBe(101);
      await first.closed;
      expect(sessions.count()).toBe(0);
      expect(audits.at(-1)).toMatchObject({ kind: "end", reason: "error" });

      leaseFails = false;
      const second = connect(String((await ticketFor("ws")).body.ticket));
      expect(await second.opened).toBe(101);
      await until(() => second.frames.some((frame) => (frame as { type: string }).type === "lease"));
      leaseFails = true;
      second.socket.send(JSON.stringify({ type: "input", data: "ls\r" }));
      await second.closed;
      expect(sessions.count()).toBe(0);
      expect(ptys.at(-1)!.written).toEqual([]);
      expect(second.frames).toContainEqual({ type: "end", reason: "error" });
      expect(logged.mock.calls.flat().join().match(/terminal: a socket failed: Error: lease-detail/g)).toHaveLength(2);

      // The server goes on, and so does the next terminal.
      leaseFails = false;
      const third = connect(String((await ticketFor("ws")).body.ticket));
      expect(await third.opened).toBe(101);
      third.socket.close();
      await third.closed;
    } finally {
      logged.mockRestore();
    }
  });

  it("leaves no shell running when its start or its end cannot be recorded", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      auditFails = true;
      const refused = connect(String((await ticketFor("t1")).body.ticket));
      expect(await refused.opened).toBe(101);
      await refused.closed;
      expect(sessions.count()).toBe(0);
      expect(logged.mock.calls.flat().join()).toContain("the shell did not start: Error: audit-detail");

      auditFails = false;
      const open = connect(String((await ticketFor("t1")).body.ticket));
      expect(await open.opened).toBe(101);
      await until(() => sessions.count() === 1);
      auditFails = true;
      open.socket.close();
      await until(() => sessions.count() === 0);
      expect(logged.mock.calls.flat().join()).toMatch(/the end of .* was not recorded: Error: audit-detail/);
    } finally {
      logged.mockRestore();
    }
  });

  it("lists agents' commands with the lease, for the owner only; a plain folder has no lease", async () => {
    const get = (path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers }, (res) => {
        let text = "";
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || "{}") }));
      });
      req.on("error", reject);
      req.end();
    });
    expect(await get("/api/threads/ws/terminal/history")).toMatchObject({ status: 200, body: { workspaceId: "ws-1", lease: { holder: "free" },
      entries: [{ command: "pnpm test", exitCode: 1, by: { kind: "bot", botId: "builder" } }] } });
    expect(await get("/api/threads/t1/terminal/history")).toMatchObject({ status: 200, body: { workspaceId: null, entries: [], lease: null } });
    expect(await get("/api/threads/ws/terminal/history", { "x-test-auth": "phone" })).toMatchObject({ status: 403 });
    expect(await post("/api/threads/t1/terminal/take-over", {})).toMatchObject({ status: 409 });
    expect(await post("/api/threads/ws/terminal/take-over", {}, { "x-test-auth": "phone" })).toMatchObject({ status: 403 });
  });
});
