// What the supervisor and a connection's helper process say to each other,
// over the private channel the helper is forked with. An app's messages cross
// as JSON text: the supervisor never parses them.
import type { RemoteMcpSpec } from "../contracts.ts";
import type { ConnectionFailure } from "./types.ts";

/** One thing to pass on to the app, for one conversation's session. */
export interface ConnectionCall {
  id: number;
  type: "request" | "notify";
  session: string;
  method: string;
  params?: string;
}

export type ToConnectionChild =
  /** Sent first, and again when the sign-in was refreshed. The address never
   * changes in a helper's life. */
  | { type: "settings"; spec: RemoteMcpSpec }
  | ConnectionCall
  /** The answer to "leaving": the call may go out. */
  | { type: "go"; id: number }
  /** The call is given up on. The answer to "leaving" as well: it stays. */
  | { type: "cancel"; id: number }
  | { type: "close"; session: string }
  | { type: "ping" }
  | { type: "shutdown" };

export type FromConnectionChild =
  | { type: "ready" }
  /** The app's session is open and the call is about to go out to it, for the
   * first time or once more. It waits for "go". Only then has it been sent. */
  | { type: "leaving"; id: number }
  | { type: "result"; id: number; result: string }
  | { type: "failed"; id: number; kind: ConnectionFailure; code: number; message: string }
  | { type: "notification"; session: string; line: string }
  | { type: "pong" };
