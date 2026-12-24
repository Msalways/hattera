// The Terminal tab (K4, UI-41): an interactive shell in a thread's working
// folder, for the owner on this machine only. Server side in server/terminal/.
//
// POST /api/threads/:threadId/terminal/ticket   a single-use ticket and the folder
// GET  /api/terminal/socket?ticket=...          the WebSocket (upgrade only)
//
// Over the socket the client sends JSON text frames (TerminalClientFrame);
// the server sends the shell's output as binary frames (UTF-8 bytes) and its
// own notices as JSON text frames (TerminalServerFrame). Output is streamed
// and never stored: nothing a shell prints reaches a model unless the owner
// selects it and sends it to the chat.
import { z } from "zod";
import { route } from "./contract.ts";

/** Why this thread has no terminal here. */
export const TERMINAL_REFUSALS = [
  /** Not the owner on this machine: a remote, client-role or bot request. */
  "not_owner",
  /** A hosted or shared workspace, where the terminal is off. */
  "hosted",
  /** The thread has no project folder (it works in its own private folder), or it is a room. */
  "no_folder",
  /** The folder is missing, not a folder, the filesystem root or the home folder. */
  "folder_refused",
  /** The shell runtime (node-pty) is not available in this build. */
  "unavailable",
  /** Too many terminals are open. */
  "too_many",
] as const;
export type TerminalRefusal = (typeof TERMINAL_REFUSALS)[number];

export interface TerminalTicketResponse {
  /** Single use; expires within seconds. */
  ticket: string;
  /** The folder the shell starts in, as the server resolved it. */
  folder: string;
  /** The socket path to open with the ticket. */
  socketPath: string;
}

export const TERMINAL_SOCKET_PATH = "/api/terminal/socket";

/** The size bounds the server accepts. */
export const TERMINAL_SIZE = { minCols: 2, maxCols: 1000, minRows: 1, maxRows: 500 } as const;

export type TerminalClientFrame =
  | { type: "input"; data: string }
  | { type: "resize"; cols: number; rows: number };

export type TerminalEndReason = "exit" | "closed" | "replaced" | "idle" | "signed_out" | "shutdown" | "error";

/** Who holds a workspace's writer lease, as the terminal shows it (SV-05):
 * typing needs it free or the owner's; while a run holds it the terminal is
 * read-only, with Take over. */
export interface TerminalLease {
  workspaceId: string;
  /** `merge`: Hattera is merging finished slices into this integration
   * workspace (C8); read-only, and the owner cannot take it mid-merge. */
  holder: "free" | "owner" | "run" | "merge";
  /** The run holding it, when one does. */
  runId?: string;
  /** Whether the owner's typing reaches the shell now. */
  writable: boolean;
}

export type TerminalServerFrame =
  | { type: "ready"; folder: string; shell: string }
  | { type: "end"; reason: TerminalEndReason; exitCode?: number }
  /** In a workspace: on open, whenever the lease changes hands, and when
   * input was held back because a run holds the lease (SV-05). */
  | ({ type: "lease" } & TerminalLease);

/** One command in the terminal's shared history (SV-05): an agent's command
 * from its tool events (SV-02), with its exit code and the last lines of its
 * output, redacted by pattern before it left the engine's event. The owner's
 * own commands stream live and are not kept. */
export interface TerminalHistoryEntry {
  by: { kind: "bot"; botId: string; threadId: string };
  command: string;
  exitCode: number | null;
  tail?: string;
  failureLines?: string[];
  at: number;
  durationMs?: number;
}

export interface TerminalHistoryResponse {
  /** The workspace whose shared history this is; null for a plain folder. */
  workspaceId: string | null;
  /** Oldest first. */
  entries: TerminalHistoryEntry[];
  lease: TerminalLease | null;
}

const leaseSchema = z.object({ workspaceId: z.string(), holder: z.enum(["free", "owner", "run"]), runId: z.string().optional(), writable: z.boolean() });

export const terminalRoutes = {
  /** The shared history of the thread's folder and the lease (SV-05). */
  history: route()("GET", "/api/threads/:threadId/terminal/history", z.object({
    workspaceId: z.string().nullable(),
    entries: z.array(z.object({
      by: z.object({ kind: z.literal("bot"), botId: z.string(), threadId: z.string() }),
      command: z.string(), exitCode: z.number().nullable(), tail: z.string().optional(), failureLines: z.array(z.string()).optional(),
      at: z.number(), durationMs: z.number().optional(),
    })),
    lease: leaseSchema.nullable(),
  })),
  /** Take over: the owner takes the workspace's lease; a run holding it
   * pauses after its current turn (P2-18). */
  takeOver: route()("POST", "/api/threads/:threadId/terminal/take-over", leaseSchema),
  /** Hand back: the owner releases the lease, to the run they paused first. */
  handBack: route()("POST", "/api/threads/:threadId/terminal/hand-back", leaseSchema),
  ticket: route<{ cols: number; rows: number }>()("POST", "/api/threads/:threadId/terminal/ticket", z.object({
    ticket: z.string(),
    folder: z.string(),
    socketPath: z.string(),
  })),
} as const;
