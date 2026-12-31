// The app gateway's own contract: what the route asks of a helper. JSON
// crosses as text, so a number stays exactly as it was written.
import { createHash } from "node:crypto";

import type { McpServerSpec } from "../contracts.ts";

/** Goes with Hattera's own address for a connection, and differs after the
 * connection was edited or signed in to anew: that address does not. The route
 * lets a call in only with the one that is current, so what was given for the
 * app that was there before, a tool list or a permission, does not reach the
 * one that is there now. */
export const EDITION_HEADER = "Hattera-Connection-Edition";
/** On what an engine is given for a connection whose tools are to be searched,
 * because the bot's connections hold too many together (mcp-directory.ts). The
 * remote proxy reads it, for an engine that does not search tools itself. */
export const SEARCHED_HEADER = "Hattera-Connection-Searched";

/** Goes with that address too, from an engine that takes only so many characters
 * of an answer and has nothing between it and the app that cuts one
 * (mcp-gate-config.ts, withResultBudget). It counts for an app that is a
 * program: what comes from one reached by address was never cut. */
export const BUDGET_HEADER = "Hattera-Result-Budget";

/** Hattera's own answer to a call with an edition that is not current, and its
 * code. The code is the gateway's alone: an app's error that has it gets another
 * (routes/connections.ts), so whoever is answered by the gateway can tell that
 * these are Hattera's words. */
export const CHANGED = "This app was changed, so nothing was performed. It can be used again in the next turn.";
export const CHANGED_CODE = -32050;

/** The code of Hattera's answer to any other call that nothing came of: the
 * app cannot be used now, or the bot does not have it. The gateway's alone too. */
export const NOT_PERFORMED_CODE = -32052;

/** Goes with each HTTP status by which Hattera itself refuses a request to that
 * address, and holds the words for the bot (encodeURIComponent). The status
 * alone does not say that nothing was performed. The gateway's and the
 * connected-apps relay's alone: neither passes such a header of an app's on. */
export const NOT_PERFORMED_HEADER = "Hattera-Not-Performed";

/** Said when an app was taken from the bot during its turn, switched off or
 * removed. */
export const TAKEN = "This bot does not have this app any more, so nothing was performed. Go on without it, and say so if the request needs it.";

/** The code of Hattera's answer to a call that went out and has no answer: the
 * gateway's alone as well, so that its warning is told from an app's words. */
export const OUTCOME_UNKNOWN_CODE = -32051;

/** What a connection is, as an engine was given it, without what it holds: for
 * one reached through Hattera its address and edition, whoever's bearer goes
 * with them; for any other all of its settings. */
export function connectionIdentity(server: McpServerSpec): string {
  const edition = "url" in server ? server.headers[EDITION_HEADER] : undefined;
  return createHash("sha256").update(JSON.stringify("url" in server && edition ? [server.url, edition] : server)).digest("hex");
}

/** Who a call is made for. Set by Hattera, never read from the call. */
export interface ConnectionCaller {
  botId: string;
  threadId: string;
}

export type ConnectionFailure = "rpc" | "credentials" | "unavailable" | "outcome-unknown" | "cancelled" | "cancelled-after-sending";

/** What came with an app's HTTP refusal. */
export interface AppRefusal {
  status?: number | undefined;
  retryAfterMs?: number | undefined;
}

/** Its message is ours or cleaned: no address, header or key in it. */
export class ConnectionCallError extends Error {
  readonly kind: ConnectionFailure;
  /** The JSON-RPC code the caller is answered with. */
  readonly code: number;
  /** The HTTP status the app refused the request with, and how long it asks to
   * be left alone. */
  readonly status: number | undefined;
  readonly retryAfterMs: number | undefined;
  constructor(kind: ConnectionFailure, code: number, message: string, refusal: AppRefusal = {}) {
    super(message);
    this.name = "ConnectionCallError";
    this.kind = kind;
    this.code = code;
    this.status = refusal.status;
    this.retryAfterMs = refusal.retryAfterMs;
  }
}

/** Hattera did not look into an app itself: the connection is not there or
 * switched off, or the tool is not there or does more than read (`gone`), or
 * the app wants a new sign-in. */
export class NotLooked extends Error {
  readonly why: "gone" | "signed-out";
  constructor(why: NotLooked["why"]) {
    super(why === "gone" ? "There is nothing here that Hattera may look at" : "The app wants a new sign-in");
    this.name = "NotLooked";
    this.why = why;
  }
}

/** One conversation's session with one connection. */
export interface ConnectionSession {
  /** The JSON text of the answer's `result`. `initialize` is a method like any other. */
  /** `allowed` is asked at the moment the message would leave for the app, and
   * again before it is sent a second time. False: it does not go. `budget`: how
   * many characters of a program's answer to a tool call the caller takes. */
  request(method: string, paramsJson: string | undefined, signal: AbortSignal, allowed?: () => boolean, budget?: number): Promise<string>;
  notify(method: string, paramsJson: string | undefined, allowed?: () => boolean): Promise<void>;
  /** Each notification from the app (progress, a changed list) as one JSON-RPC line. Returns the way to stop listening. */
  onNotification(listener: (line: string) => void): () => void;
  close(): Promise<void>;
}

export interface ConnectionHelpers {
  /** The caller's session with this connection, opened when it is not open. */
  session(connection: string, caller: ConnectionCaller): Promise<ConnectionSession>;
  stop(): Promise<void>;
}
