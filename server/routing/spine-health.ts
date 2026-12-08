// The routing spine's health (phase 1 follow-up "spine store errors fall
// back quietly"): what the owner sees when a hattera.db read or write behind
// a spine hook failed. In memory only, for this server's life: a restart
// opens hattera.db again and starts clean.
//
// Every hook in spine.ts goes through `guarded`, which reports here: each
// failure, and each success of an operation, so an operation that failed and
// then worked again is no longer failing. The spine is "failing" while any
// operation's last call failed, "recovered" once every one of them has
// worked again, and "ok" when nothing has failed since the spine started.
import type { SpineHealthResponse, SpineOperation } from "../../shared/routing.ts";

export type { SpineOperation };

/** "must": a failure fails the operation (a frozen selection or an owner's
 * override would be ignored, or a run would not be recorded). "may": the
 * operation keeps going on its fallback (bookkeeping that cannot change
 * what model runs). Both are recorded. */
export type SpineFailureKind = "must" | "may";

interface Failure {
  operation: SpineOperation;
  kind: SpineFailureKind;
  message: string;
  at: number;
}

let failures = 0;
let first: Failure | null = null;
let last: Failure | null = null;
/** The operations whose last call failed, with when. */
const failing = new Map<SpineOperation, number>();
let recoveredAt: number | null = null;

export function recordSpineFailure(operation: SpineOperation, kind: SpineFailureKind, message: string, now = Date.now()): void {
  const failure = { operation, kind, message: message.slice(0, 500), at: now };
  failures += 1;
  first ??= failure;
  last = failure;
  failing.set(operation, now);
  recoveredAt = null;
}

export function recordSpineSuccess(operation: SpineOperation, now = Date.now()): void {
  if (!failing.delete(operation)) return;
  if (failing.size === 0) recoveredAt = now;
}

export function spineHealth(): SpineHealthResponse {
  return {
    status: failing.size ? "failing" : last ? "recovered" : "ok",
    failures,
    firstFailureAt: first?.at ?? null,
    lastFailureAt: last?.at ?? null,
    lastOperation: last?.operation ?? null,
    lastKind: last?.kind ?? null,
    lastMessage: last?.message ?? null,
    failingOperations: [...failing.keys()].sort(),
    recoveredAt,
  };
}

/** A started spine has a fresh hattera.db handle: its health starts clean. */
export function resetSpineHealth(): void {
  failures = 0;
  first = null;
  last = null;
  failing.clear();
  recoveredAt = null;
}
