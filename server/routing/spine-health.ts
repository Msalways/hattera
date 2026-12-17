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
//
// Listeners (onSpineHealthChanged) hear each failure and each change of the
// status or the start state: Needs you lists a spine that did
// not start or keeps failing (UI-07), and the owner's stream gets a
// health.changed frame.
//
// It also keeps how the boot started the spine (A3): "off" while the flag is
// off, "started", or "failed" with the reason when features.routingSpine is
// on but hattera.db could not be opened or migrated. A failed start leaves
// the spine off for this server's life (every turn routes as without the
// spine); the next restart tries again.
import { join } from "node:path";

import { HDB_FILE_NAME, HdbOpenError } from "../hdb/open.ts";
import type { SpineHealthResponse, SpineOperation, SpineStart } from "../../shared/routing.ts";

export type { SpineOperation, SpineStart };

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
/** When the operations failing now began to fail: set by the first failure
 * after none was failing, cleared once all worked again. */
let failingSince: number | null = null;
let recoveredAt: number | null = null;

const listeners = new Set<() => void>();

/** Calls `listener` after each failure, and each change of the spine's
 * status or its start state. */
export function onSpineHealthChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changed(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch (error) {
      console.error(`[routing-spine] a health listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

export function recordSpineFailure(operation: SpineOperation, kind: SpineFailureKind, message: string, now = Date.now()): void {
  const failure = { operation, kind, message: message.slice(0, 500), at: now };
  failures += 1;
  first ??= failure;
  last = failure;
  failing.set(operation, now);
  recoveredAt = null;
  failingSince ??= now;
  changed();
}

export function recordSpineSuccess(operation: SpineOperation, now = Date.now()): void {
  if (!failing.delete(operation)) return;
  if (failing.size > 0) return;
  recoveredAt = now;
  failingSince = null;
  changed();
}

/** When the operations failing now began to fail, or null when none is. */
export function spineFailingSince(): number | null {
  return failingSince;
}

let start: SpineStart = { state: "off" };

export function recordSpineStarted(now = Date.now()): void {
  start = { state: "started", at: now };
  changed();
}

/** The spine did not start: the reason, and where its database and the
 * copies taken before migrating are, for the owner's way back. */
export function recordSpineStartFailed(error: unknown, dataDir: string, now = Date.now()): void {
  resetSpineHealth();
  const opened = error instanceof HdbOpenError ? error : null;
  start = {
    state: "failed",
    at: now,
    reason: (error instanceof Error ? error.message : String(error)).slice(0, 1_000),
    code: opened?.code ?? null,
    file: join(dataDir, HDB_FILE_NAME),
    backupsDir: join(dataDir, "backups"),
    backupFile: opened?.backupFile ?? null,
  };
  changed();
}

/** A stopped spine is off again (shutdown, or a test's teardown). */
export function recordSpineStopped(): void {
  start = { state: "off" };
  changed();
}

export function spineStart(): SpineStart {
  return start;
}

/** The health route's answer: null while the spine is off in config. */
export function spineHealthIfOn(): SpineHealthResponse | null {
  return start.state === "off" ? null : spineHealth();
}

export function spineHealth(): SpineHealthResponse {
  return {
    status: start.state === "failed" ? "not_started" : failing.size ? "failing" : last ? "recovered" : "ok",
    start,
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
  const wasFailing = failingSince !== null;
  failingSince = null;
  recoveredAt = null;
  if (wasFailing) changed();
}
