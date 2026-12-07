// The room turns each bot holds (P1-22). A bot claims a room thread when its
// turn there starts and releases it when the turn ends or is stopped. Under
// the per-session lock a bot may hold several at once (one per thread), each
// in its own engine session, so a claim is the truth for "is this turn still
// mine" and for how many capacity slots room work takes; the bot's single
// legacy activity only summarises them.
//
// In memory only: a restart ends every room turn.

/** What a release left: no claim was held, it was the bot's last, or the
 * bot still holds others. */
export type RoomRelease = "none" | "last" | "more";

export class RoomClaims {
  /** bot id → thread id → the claimed turn's session key, once dispatched */
  private byBot = new Map<string, Map<string, string | null>>();
  private listeners = new Set<(botId: string) => void>();

  claim(botId: string, threadId: string): void {
    let threads = this.byBot.get(botId);
    if (!threads) this.byBot.set(botId, threads = new Map());
    threads.set(threadId, null);
  }

  /** The claimed turn was dispatched in this engine session. */
  bindSession(botId: string, threadId: string, sessionKey: string): void {
    const threads = this.byBot.get(botId);
    if (threads?.has(threadId)) threads.set(threadId, sessionKey);
  }

  held(botId: string, threadId: string): boolean {
    return this.byBot.get(botId)?.has(threadId) === true;
  }

  /** The bot's room threads with a claim. */
  threads(botId: string): string[] {
    return [...(this.byBot.get(botId)?.keys() ?? [])];
  }

  /** The sessions the bot's room turns hold: a dispatched turn's session
   * key, else a placeholder for its thread while it sets up. */
  sessions(botId: string): string[] {
    return [...(this.byBot.get(botId)?.entries() ?? [])].map(([threadId, key]) => key ?? `room:${threadId}`);
  }

  release(botId: string, threadId: string): RoomRelease {
    const threads = this.byBot.get(botId);
    if (!threads?.delete(threadId)) return "none";
    if (threads.size === 0) this.byBot.delete(botId);
    for (const listener of this.listeners) listener(botId);
    return threads.size === 0 ? "last" : "more";
  }

  /** Called after every release, with the bot that freed a slot. */
  onRelease(listener: (botId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}
