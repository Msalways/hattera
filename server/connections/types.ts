// The app gateway's own contract: what the route asks of a helper. JSON
// crosses as text, so a number stays exactly as it was written.

/** Who a call is made for. Set by Hattera, never read from the call. */
export interface ConnectionCaller {
  botId: string;
  threadId: string;
}

export type ConnectionFailure = "rpc" | "credentials" | "unavailable" | "outcome-unknown" | "cancelled" | "cancelled-after-sending";

/** Its message is ours or cleaned: no address, header or key in it. */
export class ConnectionCallError extends Error {
  readonly kind: ConnectionFailure;
  /** The JSON-RPC code the caller is answered with. */
  readonly code: number;
  constructor(kind: ConnectionFailure, code: number, message: string) {
    super(message);
    this.name = "ConnectionCallError";
    this.kind = kind;
    this.code = code;
  }
}

/** One conversation's session with one connection. */
export interface ConnectionSession {
  /** The JSON text of the answer's `result`. `initialize` is a method like any other. */
  /** `allowed` is asked at the moment the message would leave for the app, and
   * again before it is sent a second time. False: it does not go. */
  request(method: string, paramsJson: string | undefined, signal: AbortSignal, allowed?: () => boolean): Promise<string>;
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
