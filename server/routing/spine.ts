// The routing spine's process-wide handle: hattera.db and the records kept in
// it (runs, the model pool). The server starts it at boot only when features.routingSpine is
// on (config.ts routingSpineEnabled) and stops it at exit; starting it runs
// the boot pass. While it is not started, currentRoutingSpine() is null and
// every hook is a no-op.
import { openHdb, type Hdb } from "../hdb/open.ts";
import { actualModelOf, type ActualModel, type SessionStartedModel } from "./actual-model.ts";
import { createPoolStore, type PoolStore } from "./pool.ts";
import { createRunStore, type Run, type RunStore } from "./runs.ts";

/** What a usage row records about the model that ran (P1-06). */
export interface UsageRunFields extends ActualModel {
  runId?: string;
}

export interface RoutingSpine {
  readonly hdb: Hdb;
  readonly runs: RunStore;
  readonly pool: PoolStore;
  /** Runtime hook for every session.started: keeps the engine's answer for
   * the bot's session in the thread and writes it to that bot's live run.
   * Returns the run it wrote to, if any. */
  onSessionStarted(event: SessionStartedModel & { threadId: string; botId?: string }): Run | null;
  /** The run id and actual model for a usage row of this bot's turn in the
   * thread; null when nothing is known about it. */
  usageFields(threadId: string, botId?: string): UsageRunFields | null;
}

let current: RoutingSpine | null = null;

export function startRoutingSpine(options: { dataDir: string; appVersion: string }): RoutingSpine {
  if (current) throw new Error("The routing spine is already started.");
  const hdb = openHdb({ dataDir: options.dataDir, appVersion: options.appVersion });
  try {
    const runs = createRunStore(hdb);
    const interrupted = runs.interruptStale();
    if (interrupted.length) console.log(`[routing-spine] ${interrupted.length} run(s) left unfinished by an earlier boot marked interrupted`);
    current = createSpine(hdb, runs, createPoolStore(hdb));
    return current;
  } catch (error) {
    hdb.close();
    throw error;
  }
}

export function currentRoutingSpine(): RoutingSpine | null {
  return current;
}

/** Runtime hook for session.started. A no-op while the spine is off. The
 * record is bookkeeping and must never fail the turn it describes, so a
 * store failure is logged, not thrown. */
export function noteSessionStarted(event: SessionStartedModel & { threadId: string; botId?: string }): void {
  if (!current) return;
  try {
    current.onSessionStarted(event);
  } catch (error) {
    console.error(`[routing-spine] could not record the model of thread ${event.threadId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Fields for a usage row: none while the spine is off or nothing is known. */
export function spineUsageFields(threadId: string, botId?: string): UsageRunFields | Record<string, never> {
  if (!current) return {};
  try {
    return current.usageFields(threadId, botId) ?? {};
  } catch (error) {
    console.error(`[routing-spine] could not read the run of thread ${threadId} for its usage row: ${error instanceof Error ? error.message : String(error)}`);
    return {};
  }
}

export function stopRoutingSpine(): void {
  const spine = current;
  current = null;
  spine?.hdb.close();
}

function createSpine(hdb: Hdb, runs: RunStore, pool: PoolStore): RoutingSpine {
  // The latest session answer per bot and thread, so a turn with no run
  // (an owner's chat) still books the model it ran on. In memory only: a
  // restarted server learns it again from the next session.started.
  const sessions = new Map<string, ActualModel>();
  const key = (threadId: string, botId: string | undefined) => `${botId ?? ""}\u0000${threadId}`;
  return {
    hdb,
    runs,
    pool,
    onSessionStarted(event) {
      const actual = actualModelOf(event);
      sessions.set(key(event.threadId, event.botId), actual);
      const run = event.botId ? runs.liveRunFor(event.threadId, event.botId) : null;
      return run ? runs.recordActual(run.id, actual) : null;
    },
    usageFields(threadId, botId) {
      const run = botId ? runs.liveRunFor(threadId, botId) : null;
      if (run) return { runId: run.id, actualModel: run.actualModel, actualSource: run.actualSource };
      const session = sessions.get(key(threadId, botId));
      return session ? { ...session } : null;
    },
  };
}
