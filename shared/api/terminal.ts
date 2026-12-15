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

export type TerminalServerFrame =
  | { type: "ready"; folder: string; shell: string }
  | { type: "end"; reason: TerminalEndReason; exitCode?: number };

export const terminalRoutes = {
  ticket: route<{ cols: number; rows: number }>()("POST", "/api/threads/:threadId/terminal/ticket", z.object({
    ticket: z.string(),
    folder: z.string(),
    socketPath: z.string(),
  })),
} as const;
