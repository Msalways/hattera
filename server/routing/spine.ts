// The routing spine's process-wide handle: hattera.db and the records kept in
// it (runs, the model pool, roles, route decisions, the quota ledger, the
// ModelChange ledger). The server starts it at boot only when features.routingSpine is
// on (config.ts routingSpineEnabled) and stops it at exit; starting it runs
// the boot pass. While it is not started, currentRoutingSpine() is null and
// every hook is a no-op.
import { openHdb, type Hdb } from "../hdb/open.ts";
import type { PlanUsageReport } from "../plan-usage.ts";
import { actualModelOf, type ActualModel, type SessionStartedModel } from "./actual-model.ts";
import { createDelegations, type Delegations, type EngineSignedOut, type Settled, type WorkerOutcome } from "./delegate.ts";
import { createRoomDiscussions, type RoomDiscussions } from "./discussions.ts";
import { createRunWaiter, type RunWaiter } from "./failures.ts";
import { createLeadTurns, type LeadTurns } from "./lead.ts";
import { createModelChangeLedger, type ModelChangeLedger, type V1ModelState } from "./model-changes.ts";
import { createPoolStore, type PoolStore } from "./pool.ts";
import { createAllowanceReader, createQuotaLedger, isQuotaFailure, routerHeadroom, type AllowanceReader, type QuotaLedger } from "./quota.ts";
import { createRoleStore, type RoleStore } from "./roles.ts";
import { createRoomThreadRuns, type RoomThreadRuns } from "./room-thread-runs.ts";
import { createRoomAsks, type RoomAsks } from "./room-asks.ts";
import { createRoomThreads, type RoomThreads } from "./room-threads.ts";
import { createRoomTurns, type LeadAsk, type RoomTurnPlan, type RoomTurns } from "./room-turns.ts";
import { createRouteDecisionStore, type RouteDecisionStore } from "./route-decisions.ts";
import type { QuotaHeadroom } from "./router.ts";
import { createRunStore, type Run, type RunStore } from "./runs.ts";
import type { ModelSelection } from "../../shared/wire.ts";

/** What a usage row records about the model that ran (P1-06). */
export interface UsageRunFields extends ActualModel {
  runId?: string;
}

export interface RoutingSpine {
  readonly hdb: Hdb;
  readonly runs: RunStore;
  readonly pool: PoolStore;
  readonly roles: RoleStore;
  readonly routeDecisions: RouteDecisionStore;
  readonly delegations: Delegations;
  readonly quota: QuotaLedger;
  /** The router's view of `quota` for worker runs, with the lead's accounts
   * read from `roles` at each call. */
  readonly headroom: QuotaHeadroom;
  readonly modelChanges: ModelChangeLedger;
  /** Delegated runs parked on quota, resumed at their reset (P1-16). */
  readonly waiter: RunWaiter;
  /** The lead's turns on its constant selection or its backups (P1-17). */
  readonly leadTurns: LeadTurns;
  /** Group turns on a per-run selection, and the owner's per-thread
   * overrides (P1-21). */
  readonly roomTurns: RoomTurns;
  /** Room thread kinds, status and task cards (phase 1b, 1b-01). Read and
   * written only while features.taskThreads is on. */
  readonly roomThreads: RoomThreads;
  /** Delegated runs the lead started from a room task thread (1b-07). */
  readonly roomThreadRuns: RoomThreadRuns;
  /** The lead's asks in room task threads, each on a routed selection
   * (phase 1b, 1b-04). Written only while features.taskThreads is on. */
  readonly roomAsks: RoomAsks;
  /** Discussion budgets and decisions in room task threads (1b-05). */
  readonly roomDiscussions: RoomDiscussions;
  /** Runtime hook for every session.started: keeps the engine's answer for
   * the bot's session in the thread and writes it to that bot's live run.
   * Returns the run it wrote to, if any. */
  onSessionStarted(event: SessionStartedModel & { threadId: string; botId?: string }): Run | null;
  /** The run id and actual model for a usage row of this bot's turn in the
   * thread; null when nothing is known about it. */
  usageFields(threadId: string, botId?: string): UsageRunFields | null;
}

let current: RoutingSpine | null = null;
let allowanceReader: AllowanceReader | null = null;

/** `engineSignedOut` reads the registry; without one, no engine is known
 * to be signed out. `readAllowance` reads every account's allowance
 * (plan-usage's loadPlanUsage); without one, the quota ledger learns only
 * from limit errors. `v1Models` is what v1 holds, imported once per choice
 * (P1-09). */
export function startRoutingSpine(options: {
  dataDir: string;
  appVersion: string;
  engineSignedOut?: EngineSignedOut;
  readAllowance?: () => Promise<PlanUsageReport>;
  allowanceMinGapMs?: number;
  v1Models?: () => V1ModelState;
  now?: () => number;
}): RoutingSpine {
  if (current) throw new Error("The routing spine is already started.");
  const hdb = openHdb({ dataDir: options.dataDir, appVersion: options.appVersion });
  try {
    const runs = createRunStore(hdb);
    const interrupted = runs.interruptStale();
    if (interrupted.length) console.log(`[routing-spine] ${interrupted.length} run(s) left unfinished by an earlier boot marked interrupted`);
    const quota = createQuotaLedger(hdb);
    const modelChanges = createModelChangeLedger(hdb, options.now);
    const roles = createRoleStore(hdb, modelChanges, options.now);
    const pool = createPoolStore(hdb, options.now, { tiersNamedElsewhere: () => roles.tiersInUse() });
    const routeDecisions = createRouteDecisionStore(hdb);
    // The failure table (P1-16) reads a worker's view of the account: the
    // lead's reserve and the avoid threshold apply.
    const delegations = createDelegations(runs, options.engineSignedOut ?? (() => false), options.now, {
      headroom: (account) => quota.headroom(account, { purpose: "worker", leadAccounts: roles.leadAccounts() }),
      decisions: routeDecisions,
      modelChanges,
      markUnavailable: (key, reason) => pool.markUnavailableForAccount(key, reason),
    });
    const roomAsks = createRoomAsks(hdb.db, routeDecisions, options.now);
    const roomTurns = createRoomTurns({ db: hdb.db, runs, ledger: modelChanges, ...(options.now ? { now: options.now } : {}),
      askStarted: (askNodeId, runId) => roomAsks.noteStarted(askNodeId, runId) });
    current = createSpine(hdb, runs, pool, roles, routeDecisions, delegations, quota, modelChanges, createRunWaiter(options.now), roomTurns, createRoomThreads(hdb.db, options.now), roomAsks,
      createRoomDiscussions(hdb.db, roomAsks, options.now));
    if (options.v1Models) {
      // The import is bookkeeping: a failure leaves the choices unimported
      // (the next start tries again), never the spine off.
      try {
        const imported = modelChanges.importV1(options.v1Models(), pool);
        if (imported.length) console.log(`[routing-spine] imported ${imported.length} model choice(s) found in v1 as migration records`);
      } catch (error) {
        console.error(`[routing-spine] could not import the v1 model choices: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (options.readAllowance) {
      allowanceReader = createAllowanceReader({ ledger: quota, load: options.readAllowance, ...(options.allowanceMinGapMs !== undefined ? { minGapMs: options.allowanceMinGapMs } : {}) });
      allowanceReader.start();
    }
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

// Delegated runs (P1-08). Each hook is a no-op while the spine is off and
// never fails the turn it describes: a store failure is logged.
function guarded<T>(what: string, fallback: T, work: (spine: RoutingSpine) => T): T {
  if (!current) return fallback;
  try {
    return work(current);
  } catch (error) {
    console.error(`[routing-spine] ${what}: ${error instanceof Error ? error.message : String(error)}`);
    return fallback;
  }
}

/** A thread a delegated run owns keeps the run's frozen selection: nothing
 * may move it to the bot's model (healThreadModel). */
export function spineOwnsThread(threadId: string): boolean {
  return guarded(`could not read the run of thread ${threadId}`, false, (spine) => spine.delegations.owning(threadId) !== null);
}

/** The run id of this worker's live delegated run in the thread, if any. */
export function delegatedRunFor(threadId: string, botId: string): string | null {
  return guarded(`could not read the run of thread ${threadId}`, null, (spine) => spine.delegations.live(threadId, botId)?.id ?? null);
}

/** A delegated thread's worker turn is about to be dispatched. */
export function noteDelegatedRunStarting(threadId: string): void {
  guarded(`could not start the run of thread ${threadId}`, null, (spine) => spine.delegations.starting(threadId));
}

/** The tokens a turn used, for its delegated run's result. */
export function noteRunTokens(threadId: string, botId: string, input: number, output: number): void {
  guarded(`could not count the tokens of thread ${threadId}`, undefined, (spine) => spine.delegations.noteTokens(threadId, botId, input, output));
}

/** A delegated worker's turn ended: what the lead reads instead of the raw
 * reply, a recovery to carry out (P1-16), or null when the thread is no
 * delegated run. */
export function settleDelegatedRun(threadId: string, outcome: WorkerOutcome): Settled | null {
  return guarded(`could not finish the run of thread ${threadId}`, null, (spine) => spine.delegations.settle(threadId, outcome));
}

let handoffRunEnded: ((run: Run, sourceStopped: boolean) => void) | null = null;

/** 1b-07: the runtime is told of each run a handoff ended without its turn
 * running, so a run delegated from a room thread still posts its card.
 * `sourceStopped`: the turn that queued it did not finish (recordDelegationReceipt). */
export function onHandoffRunEnded(listener: (run: Run, sourceStopped: boolean) => void): void {
  handoffRunEnded = listener;
}

/** A handoff reached a terminal receipt; one that never ran ends its run. */
export function noteHandoffEnded(handoffId: string, status: string, why: string | undefined, sourceStopped = false): void {
  const ended = guarded(`could not end the run of handoff ${handoffId}`, null, (spine) => spine.delegations.handoffEnded(handoffId, status, why));
  if (ended) handoffRunEnded?.(ended, sourceStopped);
}

/** Runtime hook for a turn's error. A quota-class error on an engine
 * instance marks that account limited (until `resetsAt` when the engine
 * reported one) and asks for a fresh allowance read. A delegated run in the
 * thread keeps the engine's words, and whether it could not even start
 * (`setup`), for the failure table (P1-16). */
export function noteTurnError(error: { instanceId?: string; threadId: string; message: string; resetsAt?: number | null; setup?: boolean }): void {
  guarded(`could not record the error of thread ${error.threadId}`, undefined, (spine) => {
    spine.delegations.noteError(error.threadId, { message: error.message, setup: error.setup === true });
    if (!error.instanceId || !isQuotaFailure(error.message)) return;
    spine.quota.recordLimitError(error.instanceId, { message: error.message, resetsAt: error.resetsAt ?? null });
    void allowanceReader?.readSoon();
  });
}

// Group turns (P1-21). While the spine is off a room turn runs on the bot's
// default exactly as before and no run is recorded.

/** What this bot's turn in the group thread runs on: the owner's override,
 * else the lead's ask when there is one, else the bot's default. Without an
 * ask, the bot's default as well while the spine is off or its store cannot
 * be read. With an ask (1b-04) nothing falls back: a store that cannot be
 * read throws, and the ask fails back to the lead. */
export function planRoomTurn(threadId: string, botId: string, botDefault: ModelSelection, leadAsk?: LeadAsk): RoomTurnPlan {
  if (leadAsk) {
    if (!current) throw new Error("the routing spine is off");
    return current.roomTurns.plan(threadId, botId, botDefault, leadAsk);
  }
  const fallback: RoomTurnPlan = { selection: { ...botDefault }, source: "bot_default" };
  return guarded(`could not read the model override of thread ${threadId}`, fallback, (spine) => spine.roomTurns.plan(threadId, botId, botDefault));
}

/** The room turn is dispatched: its run, frozen on the plan's selection,
 * and the engine session it runs in (its own, keyed by the run id, with
 * `ownSession`; else none, the thread's), or null while the spine is off.
 * A turn answering a lead's ask (1b-04) must have its run: a store failure
 * throws instead of the turn running unrecorded. */
export function startRoomRun(threadId: string, botId: string, plan: RoomTurnPlan, options: { ownSession: boolean }): { runId: string; sessionKey: string | null } | null {
  const start = (spine: RoutingSpine) => {
    const run = spine.roomTurns.start(threadId, botId, plan, options);
    return run ? { runId: run.id, sessionKey: run.sessionKey } : null;
  };
  if (plan.askNodeId) {
    if (!current) throw new Error("the routing spine is off");
    const started = start(current);
    if (!started) throw new Error(`the lead's ask ${plan.askNodeId} has no model to run on`);
    return started;
  }
  return guarded(`could not start the room run of thread ${threadId}`, null, start);
}

/** The room turn ended with this outcome (and why, when the outcome alone
 * does not say). */
export function endRoomRun(runId: string, outcome: string, reason?: string): void {
  guarded(`could not end room run ${runId}`, null, (spine) => spine.roomTurns.end(runId, outcome, reason));
}

/** Per-bot capacity (P1-22): the sessions this bot's running runs hold. A
 * waiting run holds none. Empty while the spine is off. */
export function runningRunSessions(botId: string): string[] {
  return guarded(`could not read the running runs of bot ${botId}`, [], (spine) => spine.runs.runningSessions(botId));
}

/** The selection a usage row of this bot's room turn is booked to: its
 * run's, or null when no room run is live (the spine is off). */
export function roomRunSelection(threadId: string, botId: string): ModelSelection | null {
  return guarded(`could not read the room run of thread ${threadId}`, null, (spine) => spine.roomTurns.liveSelection(threadId, botId));
}

export function stopRoutingSpine(): void {
  const spine = current;
  current = null;
  allowanceReader?.stop();
  allowanceReader = null;
  spine?.waiter.stop();
  spine?.hdb.close();
}

function createSpine(hdb: Hdb, runs: RunStore, pool: PoolStore, roles: RoleStore, routeDecisions: RouteDecisionStore, delegations: Delegations, quota: QuotaLedger, modelChanges: ModelChangeLedger, waiter: RunWaiter, roomTurns: RoomTurns, roomThreads: RoomThreads, roomAsks: RoomAsks, roomDiscussions: RoomDiscussions): RoutingSpine {
  // The latest session answer per bot and thread, so a turn with no run
  // (an owner's chat) still books the model it ran on. In memory only: a
  // restarted server learns it again from the next session.started.
  const sessions = new Map<string, ActualModel>();
  const key = (threadId: string, botId: string | undefined) => `${botId ?? ""}\u0000${threadId}`;
  return {
    hdb,
    runs,
    pool,
    roles,
    routeDecisions,
    delegations,
    quota,
    headroom: routerHeadroom(quota, () => roles.leadAccounts()),
    modelChanges,
    waiter,
    leadTurns: createLeadTurns({ roles, quota, modelChanges }),
    roomTurns,
    roomThreads,
    roomThreadRuns: createRoomThreadRuns(hdb.db),
    roomAsks,
    roomDiscussions,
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
