// Every per-session call reaches the turn's own session (P1-22).
//
// A turn sent with a sessionKey (a room turn runs in its run's own session)
// is filed by the driver under that key, while the runtime addresses stop,
// steer, answers and approval levels by the thread it shows. Rather than
// teach each of those call sites the key, the registry hands out adapters
// whose per-session methods first resolve what they are given: a thread with
// a keyed turn bound to it becomes that turn's key; anything else (a thread
// whose session is the thread, or a key already) passes through unchanged.
//
// The runtime keeps the binding (TurnSessions): one keyed turn per thread at
// a time, which holds because a room thread has one speaker at a time. A
// second binding on a bound thread throws (1b-04) rather than replace it.
import type { ProviderAdapter } from "../contracts.ts";

/** Which session a per-session call means. */
export type SessionResolver = (keyOrThread: string) => string;

/** The adapter with interruptTurn, respondToRequest, steer, setApprovalMode,
 * closeSession and hasSession resolved through `resolve`. Everything else is read from
 * the adapter itself (it is the prototype), so a later change to the driver's
 * adapter still shows. */
export function routeSessions(adapter: ProviderAdapter, resolve: SessionResolver): ProviderAdapter {
  const routed: ProviderAdapter = Object.create(adapter);
  const own = (name: string, value: unknown) => Object.defineProperty(routed, name, { value, enumerable: true, writable: true, configurable: true });
  own("interruptTurn", (key: string, turnId?: string) => adapter.interruptTurn(resolve(key), turnId));
  own("respondToRequest", (key: string, requestId: string, decision: Parameters<ProviderAdapter["respondToRequest"]>[2]) =>
    adapter.respondToRequest(resolve(key), requestId, decision));
  own("hasSession", (key: string) => adapter.hasSession(resolve(key)));
  if (adapter.steer) own("steer", (key: string, text: string) => adapter.steer!(resolve(key), text));
  if (adapter.setApprovalMode) own("setApprovalMode", (key: string, mode: "ask" | "edits" | "auto") => adapter.setApprovalMode!(resolve(key), mode));
  if (adapter.closeSession) own("closeSession", (key: string) => adapter.closeSession!(resolve(key)));
  return routed;
}

/** A keyed turn tried to bind a thread that already has a different keyed
 * turn bound (1b-04). A room thread runs one speaker at a time (phase-1b
 * D3), so this is a dispatch bug: the second turn must fail loudly instead
 * of quietly taking over the first one's stops, steers and answers. */
export class SessionBindingCollision extends Error {
  readonly threadId: string;
  readonly boundKey: string;
  readonly boundBotId: string | undefined;
  readonly sessionKey: string;
  readonly botId: string | undefined;
  constructor(threadId: string, bound: { sessionKey: string; botId?: string }, next: { sessionKey: string; botId?: string }) {
    const who = (botId: string | undefined) => (botId ? `bot ${botId}'s` : "a");
    super(`Session binding collision in thread ${threadId}: ${who(bound.botId)} turn is still bound to session ${bound.sessionKey}, so ${who(next.botId)} turn in session ${next.sessionKey} cannot start beside it. A room thread runs one speaker at a time.`);
    this.name = "SessionBindingCollision";
    this.threadId = threadId;
    this.boundKey = bound.sessionKey;
    this.boundBotId = bound.botId;
    this.sessionKey = next.sessionKey;
    this.botId = next.botId;
  }
}

/** The runtime's record of keyed turns: thread id to the session key of the
 * keyed turn running there. */
export class TurnSessions {
  private byThread = new Map<string, { sessionKey: string; botId?: string }>();

  /** A keyed turn starts on this thread. A turn whose session is its thread
   * needs no binding. Binding the key already bound is a no-op; a different
   * key while one is bound throws SessionBindingCollision. */
  bind(threadId: string, sessionKey: string, botId?: string): void {
    if (sessionKey === threadId) return;
    const bound = this.byThread.get(threadId);
    if (bound && bound.sessionKey !== sessionKey) throw new SessionBindingCollision(threadId, bound, { sessionKey, ...(botId ? { botId } : {}) });
    this.byThread.set(threadId, { sessionKey, ...(botId ? { botId } : {}) });
  }

  /** The keyed turn ended; only its own binding is removed, never a newer
   * turn's. */
  release(threadId: string, sessionKey: string): void {
    if (this.byThread.get(threadId)?.sessionKey === sessionKey) this.byThread.delete(threadId);
  }

  /** The session a per-session call on `keyOrThread` means. */
  resolve(keyOrThread: string): string {
    return this.byThread.get(keyOrThread)?.sessionKey ?? keyOrThread;
  }
}
