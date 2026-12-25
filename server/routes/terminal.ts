// The Terminal tab (K4): an interactive shell in a thread's working folder.
// Contracts in shared/api/terminal.ts; the shell and its environment in
// server/terminal/env.ts; live sessions in server/terminal/sessions.ts.
//
// POST /api/threads/:t/terminal/ticket      body { cols, rows }: a single-use ticket
// GET  /api/terminal/socket?ticket=...      the WebSocket (upgrade only)
// GET  /api/threads/:t/terminal/history     agents' commands in the folder, and the lease (SV-05)
// POST /api/threads/:t/terminal/take-over   the owner takes the workspace's lease (SV-05)
// POST /api/threads/:t/terminal/hand-back   the owner releases it
//
// In a workspace (SV-05) the shell starts in the workspace's folder with its
// commit identity, and typing needs the writer lease: while a run holds it,
// input is held back and the client is told (a `lease` frame), until the
// owner takes over, which pauses the run after its current turn (P2-18).
//
// A terminal is code execution as the owner, so both routes answer only the
// owner on this machine (terminalOwner below), only where the terminal is on
// at all (never on a hosted or shared workspace), and only for a folder the
// server resolved itself from the thread. The ticket binds the owner, the
// thread and the folder; the socket must come from the same owner within
// seconds, and the folder is checked again before the shell starts. Both
// paths also need the desktop app's owner capability on loopback
// (request-auth.ts mutatingPublicRoute), so a bot's shell on this machine
// cannot open one.
import { randomBytes } from "node:crypto";
import { ServerResponse, type IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import {
  TERMINAL_SIZE,
  TERMINAL_SOCKET_PATH,
  type TerminalClientFrame,
  type TerminalHistoryEntry,
  type TerminalHistoryResponse,
  type TerminalLease,
  type TerminalRefusal,
  type TerminalServerFrame,
  type TerminalTicketResponse,
} from "../../shared/api/terminal.ts";
import { describeFailure, holdCallback } from "../../shared/request-listener.mjs";
import { isProxied, type RequestAuth } from "../request-auth.ts";
import type { TerminalShell } from "../terminal/env.ts";
import type { TerminalFolder } from "../terminal/folder.ts";
import type { PtyModule } from "../terminal/pty.ts";
import type { TerminalSession, TerminalSessions } from "../terminal/sessions.ts";
import { holdUpgradeRequest, type UpgradeRoute } from "../upgrade-routes.ts";
import { PASS, type RouteHandler } from "./table.ts";

const TICKET_ROUTE = /^\/api\/threads\/([\w-]+)\/terminal\/ticket$/;
const WORKSPACE_ROUTE = /^\/api\/threads\/([\w-]+)\/terminal\/(history|take-over|hand-back)$/;
const TICKET_TTL_MS = 30_000;
const MAX_PENDING_TICKETS = 16;
const HANDSHAKE_MS = 10_000;
/** Largest frame the client may send: typed or pasted input, a resize. */
const MAX_CLIENT_FRAME = 64 * 1024;
/** Stop reading the shell while this much output waits for the socket. */
const OUTPUT_HIGH_WATER = 1024 * 1024;
const OUTPUT_LOW_WATER = 128 * 1024;
/** Close codes the client words for the owner (4000 to 4999 are the app's). */
export const TERMINAL_CLOSE = { refused: 4403, tooMany: 4429, unavailable: 4503 } as const;

/** The owner on this machine, or null for anyone else.
 *
 * - A signed-in session with admin scope (a browser on this machine, signed
 *   in with `hattera open`): its session id. A client-role device lacks the
 *   admin scope and is refused.
 * - The desktop app on loopback: "desktop". resolveRequestAuth already made
 *   it present the per-launch owner capability for these paths.
 * - Anything that came through a proxy (a tunnel, a tailnet peer through the
 *   private network, the companion's relay) is refused even with a valid
 *   session: the terminal is for the person at this computer.
 * - A bare loopback request outside the desktop app proves nothing (it may be
 *   a bot's shell) and is refused. */
export function terminalOwner(req: IncomingMessage, auth: RequestAuth, desktopManaged: boolean): string | null {
  if (isProxied(req)) return null;
  if (req.headers["x-openmausbot-companion"] !== undefined || req.headers["x-openmausbot-companion-auth"] !== undefined) return null;
  if (!auth.scopes.includes("admin")) return null;
  if (auth.kind === "session") return auth.session.scopes.includes("admin") ? auth.session.id : null;
  if (auth.kind === "loopback" && desktopManaged && auth.trust !== "service" && !auth.cliOwner) return "desktop";
  return null;
}

/** A size the client asked for, inside the bounds the server accepts. */
export function terminalSize(cols: unknown, rows: unknown): { cols: number; rows: number } | null {
  if (!Number.isInteger(cols) || !Number.isInteger(rows)) return null;
  const c = cols as number;
  const r = rows as number;
  if (c < TERMINAL_SIZE.minCols || c > TERMINAL_SIZE.maxCols || r < TERMINAL_SIZE.minRows || r > TERMINAL_SIZE.maxRows) return null;
  return { cols: c, rows: r };
}

/** A client frame, or null for anything malformed. */
export function parseClientFrame(text: string): TerminalClientFrame | null {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return null; }
  if (!value || typeof value !== "object") return null;
  const frame = value as Record<string, unknown>;
  if (frame.type === "input" && typeof frame.data === "string") return { type: "input", data: frame.data };
  if (frame.type === "resize") {
    const size = terminalSize(frame.cols, frame.rows);
    return size ? { type: "resize", ...size } : null;
  }
  return null;
}

interface Ticket {
  owner: string;
  threadId: string;
  botId: string;
  folder: string;
  cols: number;
  rows: number;
  expires: number;
}

export interface TerminalRouteDeps<Actor> {
  /** Whether the terminal is on at all here: off on a hosted or shared workspace. */
  enabled(): boolean;
  desktopManaged: boolean;
  /** The folder a thread's next turn works in, as the server records it.
   * Null: no such conversation. "no_folder": a room, or a thread working in
   * its own private folder. */
  threadFolder(threadId: string): { botId: string; folder: string } | "no_folder" | null;
  checkFolder(recorded: string): TerminalFolder;
  pty(): { ok: true; pty: PtyModule } | { ok: false; reason: string };
  shell(): TerminalShell;
  sessions: TerminalSessions<Actor>;
  actor(auth: RequestAuth, req: IncomingMessage): Actor;
  /** The workspace a folder is, or null for a plain folder (SV-05). */
  workspace?(folder: string): TerminalWorkspace | null;
  /** The shell for a folder: in a workspace, with its commit identity. */
  shellFor?(folder: string): TerminalShell;
  /** Agents' commands in a folder, oldest first (server/terminal/history.ts). */
  history?(folder: string): TerminalHistoryEntry[];
  now?: () => number;
  log?: (line: string) => void;
}

/** A workspace's writer lease as the terminal uses it. */
export interface TerminalWorkspace {
  workspaceId: string;
  lease(): TerminalLease;
  takeOver(): TerminalLease;
  handBack(): TerminalLease;
}

export function createTerminalRoutes<Actor>(deps: TerminalRouteDeps<Actor>): { route: RouteHandler; upgrade: UpgradeRoute; close(): void } {
  const now = deps.now ?? Date.now;
  const tickets = new Map<string, Ticket>();
  const pending = new Map<IncomingMessage, { socket: Socket; head: Buffer }>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_CLIENT_FRAME, perMessageDeflate: false });
  let stopped = false;
  /** Lease notices for the open sockets, by workspace. */
  const watchers = new Map<string, Set<(lease: TerminalLease) => void>>();
  const announce = (lease: TerminalLease) => { for (const notify of watchers.get(lease.workspaceId) ?? []) notify(lease); };

  const refuse = (res: ServerResponse, json: RouteHandlerJson, status: number, code: TerminalRefusal, error: string) =>
    json(res, status, { error, code });

  function prune(at: number): void {
    for (const [key, ticket] of tickets) if (ticket.expires <= at) tickets.delete(key);
    while (tickets.size >= MAX_PENDING_TICKETS) {
      const oldest = tickets.keys().next().value;
      if (oldest === undefined) break;
      tickets.delete(oldest);
    }
  }

  /** Resolve and check the thread's folder. */
  function folderFor(threadId: string): { ok: true; botId: string; folder: string } | { ok: false; status: number; code: TerminalRefusal; error: string } {
    const recorded = deps.threadFolder(threadId);
    if (recorded === null) return { ok: false, status: 404, code: "no_folder", error: "no such conversation" };
    if (recorded === "no_folder") return { ok: false, status: 409, code: "no_folder", error: "this conversation has no project folder" };
    const checked = deps.checkFolder(recorded.folder);
    if (!checked.ok) return { ok: false, status: 409, code: "folder_refused", error: checked.reason };
    return { ok: true, botId: recorded.botId, folder: checked.folder };
  }

  const route: RouteHandler = async ({ req, res, url, path, method, auth, json, readBody }) => {
    const ticketMatch = TICKET_ROUTE.exec(path);
    const workspaceMatch = WORKSPACE_ROUTE.exec(path);
    if (!ticketMatch && !workspaceMatch && path !== TERMINAL_SOCKET_PATH) return PASS;
    res.setHeader("cache-control", "private, no-store");
    if (stopped) return refuse(res, json, 503, "unavailable", "the server is stopping");
    if (!deps.enabled()) return refuse(res, json, 403, "hosted", "the terminal is off on a hosted or shared installation");
    const owner = terminalOwner(req, auth, deps.desktopManaged);
    if (!owner) return refuse(res, json, 403, "not_owner", "the terminal is only for the owner, on this computer");

    if (workspaceMatch) {
      const [, threadId, action] = workspaceMatch as unknown as [string, string, "history" | "take-over" | "hand-back"];
      const folder = folderFor(threadId);
      if (!folder.ok) return refuse(res, json, folder.status, folder.code, folder.error);
      const workspace = deps.workspace?.(folder.folder) ?? null;
      if (action === "history") {
        if (method !== "GET") return json(res, 405, { error: "method not allowed" });
        const answer: TerminalHistoryResponse = { workspaceId: workspace?.workspaceId ?? null, entries: deps.history?.(folder.folder) ?? [], lease: workspace?.lease() ?? null };
        return json(res, 200, answer);
      }
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      if (!workspace) return json(res, 409, { error: "this is not a builder's or chat's own folder, so nobody holds it to write" });
      try {
        const lease = action === "take-over" ? workspace.takeOver() : workspace.handBack();
        announce(lease);
        return json(res, 200, lease);
      } catch (error) {
        const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 500;
        return json(res, status, { error: error instanceof Error ? error.message : String(error) });
      }
    }

    if (ticketMatch) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const body = await readBody(req, 1024);
      const size = terminalSize(body?.cols, body?.rows);
      if (!size) return json(res, 400, { error: "cols and rows must be whole numbers in range" });
      const folder = folderFor(ticketMatch[1]!);
      if (!folder.ok) return refuse(res, json, folder.status, folder.code, folder.error);
      const pty = deps.pty();
      if (!pty.ok) return refuse(res, json, 503, "unavailable", "the terminal is not available in this build");
      const at = now();
      prune(at);
      const ticket = randomBytes(32).toString("base64url");
      tickets.set(ticket, { owner, threadId: ticketMatch[1]!, botId: folder.botId, folder: folder.folder, ...size, expires: at + TICKET_TTL_MS });
      const answer: TerminalTicketResponse = { ticket, folder: folder.folder, socketPath: TERMINAL_SOCKET_PATH };
      return json(res, 200, answer);
    }

    // The socket.
    if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    const upgrade = pending.get(req);
    if (!upgrade) return json(res, 426, { error: "WebSocket upgrade required" });
    const key = url.searchParams.get("ticket") ?? "";
    const ticket = tickets.get(key);
    // Single use, whatever happens next.
    tickets.delete(key);
    if (!ticket || ticket.expires <= now() || ticket.owner !== owner) {
      return refuse(res, json, 403, "not_owner", "this terminal ticket is not valid; open the terminal again");
    }
    // The folder may have changed since the ticket: check it again.
    const folder = folderFor(ticket.threadId);
    if (!folder.ok || folder.folder !== ticket.folder) {
      return refuse(res, json, 409, "folder_refused", "the conversation's folder changed; open the terminal again");
    }
    const pty = deps.pty();
    if (!pty.ok) return refuse(res, json, 503, "unavailable", "the terminal is not available in this build");
    const actor = deps.actor(auth, req);
    pending.delete(req);
    res.detachSocket(upgrade.socket);
    sockets.handleUpgrade(req, upgrade.socket, upgrade.head, holdCallback((socket) => bind(socket, ticket, actor), (error) => {
      logSocketFailure(error);
      upgrade.socket.destroy();
    }));
  };
  const logSocketFailure = (error: unknown) => console.error(`terminal: a socket failed: ${describeFailure(error)}`);

  function bind(socket: WebSocket, ticket: Ticket, actor: Actor): void {
    const send = (frame: TerminalServerFrame) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame)); };
    let session: TerminalSession | null = null;
    let unwatch = () => {};
    let paused = false;
    const ended = (reason: "closed" | "error") => { unwatch(); session?.close(reason); };
    // The response is gone, so a failure from here on has nobody to answer:
    // it is logged, and the shell and the socket end with it.
    const fail = (error: unknown) => {
      logSocketFailure(error);
      try { ended("error"); } catch (failed) { logSocketFailure(failed); }
      socket.close(1011, "the terminal failed");
    };
    // Before anything can fail, so an open shell always ends with its socket.
    socket.on("close", holdCallback(() => ended("closed"), logSocketFailure));
    socket.on("error", holdCallback(() => ended("error"), logSocketFailure));
    try { start(); } catch (error) { fail(error); }

    function start(): void {
      const drained = holdCallback(() => {
        if (paused && session && socket.bufferedAmount < OUTPUT_LOW_WATER) {
          paused = false;
          session.resume();
        }
      }, fail);
      let opened: ReturnType<TerminalSessions<Actor>["open"]>;
      try {
        opened = deps.sessions.open({
          owner: ticket.owner,
          actor,
          threadId: ticket.threadId,
          botId: ticket.botId,
          folder: ticket.folder,
          shell: deps.shellFor ? deps.shellFor(ticket.folder) : deps.shell(),
          cols: ticket.cols,
          rows: ticket.rows,
          sink: {
            output: holdCallback((chunk) => {
              if (socket.readyState !== socket.OPEN) return;
              socket.send(Buffer.from(chunk, "utf8"), { binary: true }, drained);
              if (!paused && session && socket.bufferedAmount > OUTPUT_HIGH_WATER) {
                paused = true;
                session.pause();
              }
            }, fail),
            end: (reason, exitCode) => {
              send({ type: "end", reason, ...(exitCode !== undefined ? { exitCode } : {}) });
              if (socket.readyState === socket.OPEN || socket.readyState === socket.CONNECTING) socket.close(1000);
            },
          },
        });
      } catch (error) {
        (deps.log ?? console.error)(`terminal: the shell did not start: ${describeFailure(error)}`);
        send({ type: "end", reason: "error" });
        socket.close(TERMINAL_CLOSE.unavailable, "the shell did not start");
        return;
      }
      if (!opened.ok) {
        socket.close(TERMINAL_CLOSE.tooMany, "too many terminals are open");
        return;
      }
      session = opened.session;
      send({ type: "ready", folder: session.folder, shell: session.shell });
      // SV-05: in a workspace, typing needs the writer lease.
      const workspace = deps.workspace?.(ticket.folder) ?? null;
      let told: string | null = null;
      const tell = holdCallback((lease: TerminalLease) => {
        const key = `${lease.holder}:${lease.runId ?? ""}`;
        if (key === told) return;
        told = key;
        send({ type: "lease", ...lease });
      }, fail);
      if (workspace) {
        tell(workspace.lease());
        const set = watchers.get(workspace.workspaceId) ?? new Set();
        set.add(tell);
        watchers.set(workspace.workspaceId, set);
        unwatch = () => { set.delete(tell); if (set.size === 0) watchers.delete(workspace.workspaceId); };
      }
      socket.on("message", holdCallback((data: RawData, binary: boolean) => {
        if (binary || !session) return;
        const frame = parseClientFrame(rawText(data));
        if (!frame) { socket.close(1003, "malformed frame"); return; }
        if (frame.type === "input") {
          if (workspace) {
            const lease = workspace.lease();
            if (!lease.writable) {
              // A run writes here now: the input is dropped, never queued.
              told = null;
              tell(lease);
              return;
            }
            tell(lease);
          }
          session.input(frame.data);
        } else session.resize(frame.cols, frame.rows);
      }, fail));
    }
  }

  const upgrade: UpgradeRoute = {
    claims: (path) => path === TERMINAL_SOCKET_PATH,
    accept(req, socket, head, handle) {
      if (stopped) { socket.destroy(); return; }
      // Run the upgrade through the same authentication gate as HTTP; only
      // the route above may take the socket over.
      const res = new ServerResponse(req);
      res.assignSocket(socket);
      res.setHeader("connection", "close");
      socket.on("error", () => socket.destroy());
      res.once("finish", () => socket.end(() => socket.destroy()));
      pending.set(req, { socket, head });
      const timeout = setTimeout(() => socket.destroy(), HANDSHAKE_MS);
      timeout.unref();
      socket.once("close", () => { pending.delete(req); clearTimeout(timeout); });
      void holdUpgradeRequest(handle)(req, res).finally(() => { clearTimeout(timeout); pending.delete(req); });
    },
  };

  return {
    route,
    upgrade,
    close() {
      stopped = true;
      tickets.clear();
      for (const { socket } of pending.values()) socket.destroy();
      pending.clear();
      deps.sessions.closeAll("shutdown");
      for (const client of sockets.clients) client.terminate();
      sockets.close();
    },
  };
}

type RouteHandlerJson = Parameters<RouteHandler>[0]["json"];

function rawText(data: RawData): string {
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}
