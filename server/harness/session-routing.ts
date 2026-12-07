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
// a time, which holds because a room thread has one speaker at a time.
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

/** The runtime's record of keyed turns: thread id to the session key of the
 * keyed turn running there. */
export class TurnSessions {
  private byThread = new Map<string, string>();

  /** A keyed turn starts on this thread. A turn whose session is its thread
   * needs no binding. */
  bind(threadId: string, sessionKey: string): void {
    if (sessionKey === threadId) return;
    this.byThread.set(threadId, sessionKey);
  }

  /** The keyed turn ended; only its own binding is removed, never a newer
   * turn's. */
  release(threadId: string, sessionKey: string): void {
    if (this.byThread.get(threadId) === sessionKey) this.byThread.delete(threadId);
  }

  /** The session a per-session call on `keyOrThread` means. */
  resolve(keyOrThread: string): string {
    return this.byThread.get(keyOrThread) ?? keyOrThread;
  }
}
