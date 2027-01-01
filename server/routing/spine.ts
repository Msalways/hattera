// The routing spine's process-wide handle: the routing records kept in
// hattera.db (runs, the model pool, roles, route decisions, the quota ledger,
// the ModelChange ledger). The server starts it at boot only when
// features.routingSpine is on (config.ts routingSpineEnabled) and stops it at
// exit; starting it runs the boot pass. It is given the open store
// (hdb/store.ts), which every start has, and neither opens nor closes it.
// While it is not started, currentRoutingSpine() is null and every hook is a
// no-op.
import { join } from "node:path";

import { childEnv, PROJECT_COMMAND } from "../child-env.ts";
import { projectToolPath } from "../env-path.ts";
import type { Hdb } from "../hdb/open.ts";
import { currentStore, storeFailure, type Store } from "../hdb/store.ts";
import { createKnowledgeStore, type KnowledgeStore } from "../knowledge/store.ts";
import { WORKER_ROLE } from "../knowledge/pinned.ts";
import { standingRulesShown } from "../knowledge/retrieve.ts";
import type { PlanUsageReport } from "../plan-usage.ts";
import { actualModelOf, type ActualModel, type SessionStartedModel } from "./actual-model.ts";
import { createDelegations, type Delegations, type EngineSignedOut, type Settled, type UnstructuredCheck, type WorkerOutcome } from "./delegate.ts";
import { checkUnstructured, unstructuredCheckDue } from "./unstructured.ts";
import { createRoomDiscussions, type RoomDiscussions } from "./discussions.ts";
import { createLeadTurns, LEAD_TURN_SCOPE_ID, LeadWaitError, type LeadTurn, type LeadTurns } from "./lead.ts";
import { SPINE_TIMER_KINDS, type TimerService } from "./timers.ts";
import type { Outbox } from "./outbox.ts";
import { createRunQueue, type RunQueue } from "./queue.ts";
import { createReviewChains, type ReviewChains } from "./review-chain.ts";
import { requesterProjectLine } from "./run-project.ts";
import { endOrphanQueued, reconcile, reconcileAfterWake, wakeKey, type ReconcileReport } from "./reconcile.ts";
import { cancelRequestedFrom, cancelRun, cancelUnstartedOf, type CancelReport } from "./cancel.ts";
import { createEnforcementStore, type EnforcementStore } from "./enforcement.ts";
import { createAuthCheckStore, type AuthCheckStore } from "./auth-check-store.ts";
import { createModelChangeLedger, type ModelChangeLedger, type V1ModelState } from "./model-changes.ts";
import type { IdentifyRun } from "./model-identity.ts";
import { createOwnChoices, type OutsideChoices } from "./own-choice.ts";
import { createPoolStore, type PoolStore, type PoolStoreOptions } from "./pool.ts";
import { createAllowanceReader, createQuotaLedger, isQuotaFailure, routerHeadroom, type AllowanceReader, type QuotaLedger } from "./quota.ts";
import { createInUse, type InUse } from "./in-use.ts";
import { NEEDS_YES_CLASS, OWNER_LEVEL_CLASS } from "./failures.ts";
import { levelName, raisedText } from "./levels.ts";
import { chosenForAnotherLevel, ownerLevelOf } from "./work-so-far.ts";
import { createRoleStore, LEAD_ROLE, type RoleStore } from "./roles.ts";
import { createRoomThreadRuns, type RoomThreadRuns } from "./room-thread-runs.ts";
import { createRoomAsks, type RoomAsks } from "./room-asks.ts";
import { createRoomThreads, type RoomThreads } from "./room-threads.ts";
import { createRoomTurns, type LeadAsk, type RoomTurnPlan, type RoomTurns } from "./room-turns.ts";
import { createRouteDecisionStore, type RouteDecisionStore } from "./route-decisions.ts";
import { decide, type QuotaHeadroom, type RouterWorld } from "./router.ts";
import { NEEDS_YES } from "./usable.ts";
import { createRunStore, runHasEnded, type Run, type RunStore } from "./runs.ts";
import { createWorkspaceStore, type WorkspaceStore } from "../workspaces/workspaces.ts";
import { createRunLeases, type RunLeases } from "../workspaces/run-leases.ts";
import { clearMovedAside, createGitKind, GIT_WORKTREE_KIND, gitRunRefs, workspaceProcessEnv, type GitKind } from "../workspaces/git-kind.ts";
import { createProjectStore, type ProjectStore } from "../workspaces/projects.ts";
import { comparablePath } from "../workspaces/real-path.ts";
import { legacyWorkspaceRoot, workspaceRoot } from "../workspaces/root.ts";
import { outboxNotices } from "../workspaces/notices.ts";
import { createJanitor, type Janitor } from "../workspaces/janitor.ts";
import { createBlobStore, type BlobStore } from "../workspaces/blobs.ts";
import { createSandbox, type Sandbox } from "../workspaces/sandbox.ts";
import { createOwnerSetup } from "../workspaces/owner-setup.ts";
import { createSandboxedSetup } from "../workspaces/sandboxed-setup.ts";
import { checksLaunch, createChecks, type Checks } from "../workspaces/checks.ts";
import { createCommandTries, type CommandTries } from "../workspaces/try-commands.ts";
import { scheduleWorkspaceUpkeep } from "../workspaces/upkeep.ts";
import { recoverMerges } from "../workspaces/integrate.ts";
import { handoverText } from "../workspaces/delegated.ts";
import { createReviewCheckouts, reviewCheckoutUse, type ReviewCheckouts } from "../workspaces/review-checkouts.ts";
import { loadEnvironmentId } from "../environment.ts";
import { writtenFilesOf, type Segment } from "./segments.ts";
import type { ProcessStore, SweepReport } from "./processes.ts";
import { setCliWorkspaceEnv } from "../procs.ts";
import { createSessionModels, type JobProfile, RouteRefusedError, routeAtLevel, routeSession, type SessionModels, type ThreadSelection, type SessionRefusal } from "./session-models.ts";
import { failedTurnTool, type FailedTurnTool } from "../../shared/failed-turn.ts";
import { settingsPath, settingsSpot } from "../../shared/app-paths.ts";
import { createRunCheckStates, type RunCheckStates } from "../workspaces/check-gate.ts";
import { afterCommit, inTransaction } from "./transaction.ts";
import type { ApprovalMode } from "../../shared/approval-mode.ts";
import { DEFAULT_LEVEL, type LeadSelection, type Level, type PoolResponse, type RolePolicy } from "../../shared/routing.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { ToolFacts } from "../../shared/tool-events.ts";
import { recordSpineFailure, recordSpineStarted, recordSpineStartFailed, recordSpineStopped, recordSpineSuccess, resetSpineHealth, type SpineFailureKind, type SpineOperation } from "./spine-health.ts";

/** What a usage row records about the model that ran (P1-06). */
export interface UsageRunFields extends ActualModel {
  runId?: string;
  /** The run's turn the row belongs to (P2-08). */
  segmentId?: string;
}

/** What the boot pass did, in the order it did it. */
export interface BootReport {
  /** The steps in order: the sweep comes before anything that resumes
   * work (P2-09); the reconciler (P2-11) goes after it, and timers fire
   * only once the sweep is done (startSpineTimers, P2-10). */
  order: readonly ("orphan-sweep" | "cut-turns" | "waiting-runs" | "reconcile")[];
  sweep: SweepReport;
  /** Turns an earlier boot left running. */
  cutTurns: Segment[];
  /** Waiting runs whose resume timer fired before the restart without
   * resuming them: their timer is set again, due now (P2-10). */
  resumesRearmed: Run[];
  /** What the reconciler decided for each run an earlier boot left (P2-11). */
  reconciled: ReconcileReport;
}

export interface RoutingSpine {
  readonly hdb: Hdb;
  readonly runs: RunStore;
  /** Every CLI child Hattera spawned, and the orphan sweep (P2-09). */
  readonly processes: ProcessStore;
  readonly boot: BootReport;
  readonly pool: PoolStore;
  readonly roles: RoleStore;
  readonly routeDecisions: RouteDecisionStore;
  readonly delegations: Delegations;
  readonly quota: QuotaLedger;
  /** The router's view of `quota` for worker runs, with the lead's accounts
   * read from `roles` at each call. */
  readonly headroom: QuotaHeadroom;
  readonly modelChanges: ModelChangeLedger;
  /** Durable timers (P2-10): delegated runs parked on quota resume at their
   * reset through `run_resume` timers (P1-16), and the lead moves back to
   * its own model through `lead_switch_back`. The runtime registers the
   * handlers; startSpineTimers fires them, after the boot sweep. */
  readonly timers: TimerService;
  /** Announcements written with the state change they announce (P2-11):
   * a delegated run's end wakes its requester through `wake_requester`. */
  readonly outbox: Outbox;
  /** The durable capacity queue (P2-12): delegated runs waiting on a role
   * or a bot for a free slot, and room asks waiting on their bot. The
   * runtime drains it and registers the `capacity_recheck` handler. */
  readonly queue: RunQueue;
  /** Review chains (assurance-routing slice 3a): started at an executor's
   * settle, moved on by every review and rework run's end (the run store's
   * `ended` hook). The runtime starts reviews (`start_review`, review-start.ts). */
  readonly chains: ReviewChains;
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
  /** Accounts chosen for work on its way to a run (in-use.ts). */
  readonly inUse: InUse;
  /** Discussion budgets and decisions in room task threads (1b-05). */
  readonly roomDiscussions: RoomDiscussions;
  /** Each bot's frozen selection per thread, for the sessions no run holds
   * (A6): direct chats, and group turns nothing else decides. */
  readonly sessionModels: SessionModels;
  /** Per-call enforcement facts per engine: the permission check's result
   * and the owner's word (model facts, rule 5). */
  readonly enforcement: EnforcementStore;
  /** What Hattera's sign-in checks showed per model (model facts, rule 3),
   * read beside the runs' own sign-in outcomes. */
  readonly authChecks: AuthCheckStore;
  /** The knowledge store (K-01), or null while features.knowledge was off
   * when the spine started (config.ts knowledgeEnabled). */
  readonly knowledge: KnowledgeStore | null;
  /** Workspace records and their writer lease (P2-18). */
  readonly workspaces: WorkspaceStore;
  /** Projects and this machine's path registry (P2-17). */
  readonly projects: ProjectStore;
  /** The lease's run side: waiting(lease), pausing for the owner, release
   * at a run's end. */
  readonly leases: RunLeases;
  /** Who starts a run once it holds its workspace's lease (it waited, or the
   * owner handed it back). The delegation dispatcher sets it (P2-20); until
   * then such a run stays in its waiting or paused status, holding the
   * lease, and the owner sees it there. */
  onLeaseGranted(start: ((runId: string) => void) | null): void;
  /** The git workspace kind (P2-19): worktrees under this place's
   * workspace root, run refs at lease take and release, diffs, remove. */
  readonly gitKind: GitKind;
  /** The workspace janitor and boot reconcile (P2-21). */
  readonly janitor: Janitor;
  /** This machine's workspace root for new workspaces (root.ts), shown to
   * the owner in Settings, Projects. */
  readonly workspaceRoot: string;
  /** Where a workspace made before 0089 (no root stored) lives (root.ts). */
  readonly legacyWorkspaceRoot: string;
  /** Evidence blobs (P2-22): full command output, content-addressed. */
  readonly blobs: BlobStore;
  /** run_checks (P2-22): the project's own commands in a workspace, with
   * evidence. */
  readonly checks: Checks;
  /** "Try it" on the project page: a component's commands on its default
   * branch, which makes the ones that pass gates. */
  readonly commandTries: CommandTries;
  /** What this machine confines a project's commands with. */
  readonly sandbox: Sandbox;
  /** How each writing run's result was checked (check-gate.ts). */
  readonly checkStates: RunCheckStates;
  /** Runtime hook for every session.started: keeps the engine's answer for
   * the bot's session in the thread and writes it to that bot's live run.
   * Returns the run it wrote to, if any. */
  onSessionStarted(event: SessionStartedModel & { threadId: string; botId?: string; engineRef?: string | null }): Run | null;
  /** Runtime hook for each tool call a bot starts: counted on its live
   * run's open segment, with the files the call writes (P2-08). */
  onToolCall(threadId: string, botId: string, facts?: ToolFacts): void;
  /** The run id and actual model for a usage row of this bot's turn in the
   * thread; null when nothing is known about it. */
  usageFields(threadId: string, botId?: string): UsageRunFields | null;
  /** A room is being deleted (A4): its thread records, discussions and links
   * to delegated runs go, in one transaction, for `threadIds` (the room's
   * threads in groups.json) and any thread hattera.db files under the room.
   * The room's asks stay: room_asks and room_ask_runs are append-only by
   * trigger (0010_room_asks), kept as history, and nothing reads them by
   * room once the room is gone. The runs themselves stay too. */
  forgetRoom(groupId: string, threadIds: readonly string[]): void;
}

let current: RoutingSpine | null = null;
/** Whether routing works for this bot's team (config.ts teamRoutingOn). A bot
 * it does not is served by every read and choice here as while the spine is
 * off; a run it already holds goes on as it was routed. */
let routesBot: (botId: string) => boolean = () => true;
let allowanceReader: AllowanceReader | null = null;
/** The running spine's review checkouts (A4), told when an engine exits. */
let activeReviewCheckouts: ReviewCheckouts | null = null;

/** `engineSignedOut` reads the registry; without one, no engine is known
 * to be signed out. `readAllowance` reads every account's allowance
 * (plan-usage's loadPlanUsage); without one, the quota ledger learns only
 * from limit errors. `v1Models` is what v1 holds, imported once per choice
 * (P1-09). `knowledge` creates the knowledge store (features.knowledge). */
export function startRoutingSpine(options: {
  /** The open store, or null when it did not open: then the spine does not
   * start either, and says why (storeFailure). */
  store: Store | null;
  dataDir: string;
  engineSignedOut?: EngineSignedOut;
  readAllowance?: () => Promise<PlanUsageReport>;
  allowanceMinGapMs?: number;
  v1Models?: () => V1ModelState;
  knowledge?: boolean;
  now?: () => number;
  /** Where this machine's new workspaces live (absolute); the default is
   * outside the data folder (root.ts). Workspaces made before 0089 stay
   * where they were made. */
  workspaceRoot?: string;
  /** The apps' programs (connections/gateway.ts): ended before the folder they
   * work in is deleted. `working`: whether a turn runs in an engine session;
   * an engine without one is ended as well. */
  programs?: { endProgramsIn(folder: string): Promise<{ ended: number; left: number }>; isProgram(pid: number): boolean; working(sessionKey: string): boolean; chatAtWork?(folder: string): boolean };
  /** The ports Hattera itself listens on, which a confined command never
   * reaches. Without them no command can be confined (sandbox.ts). */
  ports?: readonly number[];
  /** The registered project a bot's conversation works in by its folder, or
   * null: what a run given no work copy worked on (check-gate.ts). */
  folderProject?: (botId: string, threadId: string) => string | null;
  /** Which model one of an engine's names stands for, and which a run ran on
   * (model-identity.ts); without them, no model is known. */
  identifyName?: PoolStoreOptions["identify"];
  identifyRun?: IdentifyRun;
  /** What the public list says of a model, by its identity; without it
   * nothing is placed in the levels by its size. */
  modelFacts?: PoolStoreOptions["facts"];
  /** The model choices kept outside hattera.db (own-choice.ts). */
  modelChoices?: OutsideChoices;
  /** What engines reported for direct chats (chat-reports.ts). */
  chatReports?: PoolStoreOptions["chatReports"];
  /** An account by the name its person gave it. */
  accountName?: (instanceId: string) => string;
  /** The names of an account's engine, which no text for the lead carries. */
  engineNames?: (instanceId: string) => readonly string[];
  /** Whether routing works for this bot's team; without it, for every bot. */
  routesBot?: (botId: string) => boolean;
}): RoutingSpine {
  if (current) throw new Error("The routing spine is already started.");
  routesBot = options.routesBot ?? (() => true);
  // A start that throws is recorded for the owner (A3): the health route
  // and Settings, AI, Model routing say why, and that a restart retries.
  if (!options.store) {
    const error = storeFailure()?.error ?? new Error("hattera.db is not open.");
    recordSpineStartFailed(error, options.dataDir);
    throw error;
  }
  const { hdb, timers, outbox, processes, sweep } = options.store;
  resetSpineHealth();
  try {
    timers.wake(SPINE_TIMER_KINDS);
    // A run's final status releases its workspace lease in the same
    // transaction (P2-18). `leases` is set just below; the boot pass that
    // runs before it is covered by the lease reconcile after it.
    let leases: RunLeases | null = null;
    // A review or rework run's end moves its review chain on, in the same
    // transaction as the status (review-chain.ts), the boot pass included.
    let chains: ReviewChains | null = null;
    // A4: a review checkout is discarded once its last run ended and its
    // engine exited, after the ending transaction commits. Set once the
    // git kind is made; the boot pass before it is covered by the sweep.
    let reviewCheckouts: ReviewCheckouts | null = null;
    const runs = createRunStore(hdb, undefined, { written: noteRoutingFactsChanged, changed: noteRunChanged, ended: (run) => {
      leases?.runEnded(run);
      chains?.runEnded(run);
      reviewCheckouts?.runEnded(run);
    }, turned: (run) => leases?.turned(run) });
    const queue = createRunQueue(hdb, options.now);
    // Every view of a run names its project as its lead reads it
    // (run-project.ts), so the registry is opened before the stores that
    // write those views.
    const projects = createProjectStore(hdb, options.now);
    const projectLine = requesterProjectLine(runs, projects);
    // F2c: the owner's rules a review's brief carried, read back under the
    // review run's own audience and role, for its breaks quotes.
    const rulesShown = (runId: string): string[] => {
      const run = runs.get(runId);
      const audience = runs.audience(runId);
      if (!run || !audience?.length) return [];
      const project = runs.project(runId);
      return standingRulesShown(hdb.db, { kind: "run", id: runId, role: run.roleId ?? WORKER_ROLE, botId: run.botId, audience, ...(project ? { project } : {}), asOf: (options.now ?? Date.now)() })
        .map((rule) => rule.text);
    };
    chains = createReviewChains({ db: hdb.db, runs, outbox, timers, queue, changed: noteChainsChanged, projectLine, rulesShown, ...(options.now ? { now: options.now } : {}) });
    // R5: a sampled chain's wait for the owner reached its deadline; the
    // chain store decides, so it needs nothing the runtime holds.
    const chainStore = chains;
    timers.handle("review_wait_deadline", (timer) => void (chainStore.leadTimeOver(timer.ref) || chainStore.ownerWaitExpired(timer.ref)));
    options.store.hourlyCopiesWhile(() => Number((hdb.db.prepare("SELECT count(*) AS n FROM runs WHERE status IN ('queued', 'running', 'waiting')").get() as { n: number }).n) > 0);
    // Work in a folder an orphan may still write in waits until the orphan
    // was told to stop.
    const afterSweep = async (): Promise<boolean> => { await sweep.looked; return hdb.db.isOpen; };
    const boot = bootPass(hdb, runs, sweep, timers, outbox, options.now ?? Date.now);
    // P2-18: a writer lease held or awaited by a run that has ended (the
    // pass above ended every run an earlier boot left unfinished) is freed.
    const workspaces = createWorkspaceStore(hdb, runHasEnded(runs), options.now);
    const freed = workspaces.reconcile();
    if (freed.length) console.log(`[routing-spine] ${freed.length} workspace lease(s) of ended runs released`);
    // Whoever the earlier process left writing writes no more.
    workspaces.settleWriters();
    let startOnGrant: ((runId: string) => void) | null = null;
    // A3: new workspaces go under the root (outside the data folder by
    // default); one made before 0089 has no root stored and keeps its
    // folder under the root of that time.
    const root = workspaceRoot(options.dataDir, options.workspaceRoot);
    // A4: review checkout manifests live in the data folder, outside every
    // checkout and beyond a reviewer's reach (the data folder rule).
    const reviewStore = { manifestDir: join(options.dataDir, "review-manifests"), instanceId: loadEnvironmentId(options.dataDir) };
    const legacyRoot = legacyWorkspaceRoot(options.dataDir, options.workspaceRoot);
    const sandbox = createSandbox({ dataDir: options.dataDir, foundTools: projectToolPath, ...(options.ports ? { ports: options.ports } : {}) });
    // What every command of a project starts with, never this process's own
    // environment, which holds the owner's saved keys (child-env.ts).
    const commandEnv = () => childEnv({ pass: PROJECT_COMMAND });
    const sandboxedSetup = createSandboxedSetup({ sandbox, env: commandEnv });
    // One launch for both, so a tool a check finds is one a setup finds.
    const launch = checksLaunch();
    const ownerSetup = createOwnerSetup({ env: commandEnv, launch });
    const gitKind = createGitKind({ projects, workspaces, root, legacyRoot, sandboxedSetup, ownerSetup, hooksFolder: join(options.dataDir, "git-no-hooks"), ownGitFolder: join(options.dataDir, "git-own"),
      after: sweep.looked, reviewInUse: reviewCheckoutUse({ runs, processes, ...(options.programs ? { isProgram: options.programs.isProgram } : {}) }),
      ...(options.programs ? { endProgramsIn: endProgramsAnd(options.programs, processes, options.programs.working, options.programs.chatAtWork) } : {}), ...reviewStore });
    reviewCheckouts = createReviewCheckouts({ db: hdb.db, runs, workspaces, gitKind, processes, legacyRoot });
    activeReviewCheckouts = reviewCheckouts;
    const endedCheckouts = reviewCheckouts;
    void afterSweep().then((open) => (open ? endedCheckouts.sweep() : [])).then((gone) => {
      if (gone.length) console.log(`[routing-spine] ${gone.length} review checkout(s) whose review had ended discarded`);
    }, (error: unknown) => console.error(`[routing-spine] could not discard ended review checkouts: ${error instanceof Error ? error.message : String(error)}`));
    leases = createRunLeases({ db: hdb.db, runs, workspaces, timers, granted: (runId) => startOnGrant?.(runId), observer: gitRunRefs(workspaces, gitKind) });
    // P2-18 with P2-10: the one lease_expiry timer releases run leases past
    // their expiry and sets itself at the next one; armed once here for
    // leases an earlier boot left.
    const runLeases = leases;
    timers.handle("lease_expiry", () => void runLeases.expireDue());
    runLeases.armExpiry();
    // C8: a merge job an earlier process left holding an integration
    // workspace's lease was cut short. Its worktree goes back to the last
    // checked head (a half merge aborted) before the lease is released;
    // until then a run asking for it waits and a new merge is refused.
    // Readings an earlier process did not get to, before anybody writes there:
    // a turn and a merge both wait for theirs.
    const owed = workspaces.commits.owed();
    if (owed.length) console.log(`[routing-spine] ${owed.length} work copy(s) an earlier process did not finish reading are read now`);
    void Promise.all(owed.map((id) => gitKind.noteWriter(id).catch((error: unknown) => {
      if (hdb.db.isOpen) console.error(`[routing-spine] could not read who made the commits in workspace ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }))).then(afterSweep).then((open) => (open ? recoverMerges({ workspaces, leases: runLeases, gitKind, projects, notices: outboxNotices(outbox) }) : [])).then((recovered) => {
      if (recovered.length) console.log(`[routing-spine] ${recovered.length} merge(s) cut short by a restart put back${recovered.some((found) => found.failed) ? "; some could not be, and their workspaces are marked failed" : ""}`);
    }, (error: unknown) => console.error(`[routing-spine] could not put back the merges a restart cut short: ${error instanceof Error ? error.message : String(error)}`));
    // P2-21: store workspaces whose folder is gone fail, and their runs stop
    // (after the lease reconcile, so the released leases hand on). Each
    // one's owner notice and requester wake go through the outbox, which
    // delivers them once the runtime's handlers are registered.
    const janitor = createJanitor({ projects, workspaces, gitKind, runs, root, legacyRoot, outbox, reviewPins: reviewStore, ...(options.now ? { now: options.now } : {}) });
    const missing = janitor.reconcileMissing();
    void clearMovedAside(workspaces, legacyRoot);
    // A4: review pins whose checkout is gone (a crash between discard and
    // the pin's deletion, or a record removed by hand).
    void janitor.prunePins().then((pruned) => {
      if (pruned.length) console.log(`[routing-spine] ${pruned.length} orphan review pin(s) deleted`);
    }, (error: unknown) => console.error(`[routing-spine] could not delete orphan review pins: ${error instanceof Error ? error.message : String(error)}`));
    if (missing.length) console.log(`[routing-spine] ${missing.length} workspace(s) missing on disk marked failed; the owner is told`);
    // P2-22: project commands in workspaces, their evidence and its blobs;
    // P2-21 and P2-22's daily upkeep on durable timers.
    const blobs = createBlobStore(hdb, join(options.dataDir, "blobs"), options.now);
    const checks = createChecks({ db: hdb.db, workspaces, projects, blobs, pathOf: (id) => gitKind.pathOf(id), gitKind, launch, sandbox,
      env: (id) => gitKind.processEnv(id, commandEnv()), ...(options.now ? { now: options.now } : {}) });
    const commandTries = createCommandTries({ projects, workspaces, gitKind, checks, recorded: noteCommandsTried, ...(options.now ? { now: options.now } : {}) });
    void commandTries.sweep().then((gone) => {
      if (gone.length) console.log(`[routing-spine] ${gone.length} work copy(s) of an unfinished command try discarded`);
    }, (error: unknown) => console.error(`[routing-spine] could not discard the work copies of unfinished command tries: ${error instanceof Error ? error.message : String(error)}`));
    const ended = runHasEnded(runs);
    scheduleWorkspaceUpkeep({ timers, janitor, blobs, outbox, liveRun: (runId) => !ended(runId), now: options.now ?? Date.now });
    // P2-20 (SP-6): every engine process Hattera starts in a workspace
    // carries the component's commit identity, never the machine's global
    // one; also its children (a shell, git), which inherit the variables.
    setCliWorkspaceEnv((cwd, env) => workspaceProcessEnv(workspaces, gitKind, legacyRoot, cwd, env));
    const workspaceLeases = { workspaces, projects, leases, gitKind, janitor, workspaceRoot: root, legacyWorkspaceRoot: legacyRoot, blobs, checks, commandTries, sandbox, onLeaseGranted: (start: ((runId: string) => void) | null) => { startOnGrant = start; } };
    const quota = createQuotaLedger(hdb);
    const modelChanges = createModelChangeLedger(hdb, options.now);
    const roles = createRoleStore(hdb, modelChanges, options.now, { changed: noteRolesChanged });
    const accountName = options.accountName ?? ((instanceId: string) => instanceId);
    const tellOwner = (key: string, message: string) => {
      const id = outboxNotices(outbox)(key, { topic: "models", workspaceId: null, message });
      afterCommit(hdb.db, () => outbox.deliver(id));
    };
    const ownChoices = createOwnChoices({ db: hdb.db, ledger: modelChanges, ...(options.modelChoices ? { outside: options.modelChoices } : {}), tell: tellOwner, accountName });
    const pool = createPoolStore(hdb, options.now, { written: noteRoutingFactsChanged, ...(options.identifyName ? { identify: options.identifyName } : {}),
      ...(options.identifyRun ? { identifyRun: options.identifyRun } : {}), ...(options.modelFacts ? { facts: options.modelFacts } : {}),
      chosen: ownChoices.chosen, ownChoices: ownChoices.settle, ...(options.chatReports ? { chatReports: options.chatReports } : {}), tell: tellOwner, accountName });
    const routeDecisions = createRouteDecisionStore(hdb);
    const checkStates = createRunCheckStates({ runs, roles, workspaces, projects, ...(options.folderProject ? { folderProject: options.folderProject } : {}) });
    // The failure table (P1-16) reads a worker's view of the account: the
    // lead's reserve and the avoid threshold apply.
    const delegations = createDelegations(runs, options.engineSignedOut ?? (() => false), options.now, {
      headroom: (account) => quota.headroom(account, { purpose: "worker", leadAccounts: roles.leadAccounts() }),
      decisions: routeDecisions,
      modelChanges,
      markUnavailable: (key, reason) => pool.markUnavailableForAccount(key, reason),
      resumeAt: (runId, until) => void timers.schedule("run_resume", runId, until),
      ownerLevel: (run) => ownerLevelOf({ hdb, runs }, run),
      chainReview: (runId) => chainStore.stepOf(runId)?.step === "review",
      ...(options.engineNames ? { engineNames: options.engineNames } : {}),
    }, projectLine, checkStates);
    const roomAsks = createRoomAsks(hdb.db, routeDecisions, options.now);
    const roomTurns = createRoomTurns({ db: hdb.db, runs, ledger: modelChanges, ...(options.now ? { now: options.now } : {}),
      askStarted: (askNodeId, runId) => roomAsks.noteStarted(askNodeId, runId) });
    const sessionModels = createSessionModels({ db: hdb.db, decisions: routeDecisions, ledger: modelChanges, ...(options.now ? { now: options.now } : {}) });
    current = createSpine(hdb, runs, queue, chains, processes, boot, pool, roles, routeDecisions, delegations, quota, modelChanges, timers, outbox, roomTurns, createRoomThreads(hdb.db, options.now), roomAsks,
      createRoomDiscussions(hdb.db, roomAsks, options.now), sessionModels,
      options.knowledge ? createKnowledgeStore(hdb.db, options.now ? { now: options.now } : {}) : null, { ...workspaceLeases, checkStates }, options.identifyRun);
    if (options.v1Models) {
      const { bots } = options.v1Models();
      pool.keepOwnModels(() => bots.flatMap((bot) => [bot.modelSelection, ...(bot.tasks ?? []).map((task) => task.modelSelection)]).filter((selection) => selection !== undefined));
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
    // May: a process that could not be recorded still runs; what is lost is
    // that a crash would leave it unswept.
    options.store.watchProcesses({
      settled: (operation, failure) => (failure === null ? recordSpineSuccess(operation) : recordSpineFailure(operation, "may", failure)),
      // A4: a review checkout whose run ended goes once its engine is gone.
      exited: (id) => activeReviewCheckouts?.processExited(id),
    });
    recordSpineStarted();
    noteRoutingFactsChanged();
    return current;
  } catch (error) {
    // No silent partial spine: nothing of this start stays. The store does.
    current = null;
    activeReviewCheckouts = null;
    allowanceReader?.stop();
    allowanceReader = null;
    setCliWorkspaceEnv(null);
    leaveStore(options.store);
    recordSpineStartFailed(error, options.dataDir);
    throw error;
  }
}

export function currentRoutingSpine(): RoutingSpine | null {
  return current;
}

/** The boot pass, before anything resumes: stop the engine children an
 * earlier boot left running (P2-09), see which turns it cut (P2-08), set
 * again the resumes a restart cut short (P2-10), then the reconciler
 * decides every run the earlier boot left unfinished (P2-11). Timers and
 * the outbox start later, in startSpineTimers. */
function bootPass(hdb: Hdb, runs: RunStore, sweep: SweepReport, timers: TimerService, outbox: Outbox, now: () => number): BootReport {
  const cutTurns = runs.segments.cut();
  if (cutTurns.length) console.log(`[routing-spine] ${cutTurns.length} engine turn(s) left running by an earlier boot (${cutTurns.filter((segment) => segment.toolCalls === 0).length} without a tool call)`);
  const resumesRearmed = rearmWaitingRuns(runs, timers, now);
  if (resumesRearmed.length) console.log(`[routing-spine] ${resumesRearmed.length} waiting run(s) whose resume did not finish before the restart will resume now`);
  const reconciled = reconcile({ db: hdb.db, runs, timers, outbox, now });
  if (reconciled.rerun.length || reconciled.interrupted.length) {
    console.log(`[routing-spine] runs left unfinished by an earlier boot: ${reconciled.rerun.length} cut turn(s) without a tool call run again, ${reconciled.interrupted.length} interrupted (their requesters are told)`);
  }
  return { order: ["orphan-sweep", "cut-turns", "waiting-runs", "reconcile"], sweep, cutTurns, resumesRearmed, reconciled };
}

/** A waiting run of an earlier boot whose resume timer fired, but which is
 * still waiting, was cut between the timer and its resume: it gets its
 * timer again, due now, so it resumes instead of being interrupted. The
 * handler checks it is still waiting and not already handed back. */
function rearmWaitingRuns(runs: RunStore, timers: TimerService, now: () => number): Run[] {
  const rearmed: Run[] = [];
  for (const run of runs.list({ status: "waiting" })) {
    if (run.waitKind !== "quota" || timers.pending({ kind: "run_resume", ref: run.id }).length) continue;
    const last = timers.history("run_resume", run.id).at(-1);
    if (last?.state !== "fired") continue;
    timers.schedule("run_resume", run.id, now(), last.payload ?? undefined);
    rearmed.push(run);
  }
  return rearmed;
}

/** The spine does not run (any more): its timers wait untouched, and nothing
 * says that work is under way. */
function leaveStore(store: Store): void {
  store.timers.rest(SPINE_TIMER_KINDS);
  store.hourlyCopiesWhile(() => false);
  store.watchProcesses(null);
}

/** Starts the store's delivery and timers (P2-10), once the
 * boot pass's orphan sweep is done: nothing a timer resumes may meet an
 * orphan of the earlier boot. The runtime calls it after registering the
 * handlers. */
export async function startSpineTimers(): Promise<void> {
  const spine = current;
  if (!spine) return;
  await spine.boot.sweep.done;
  if (current !== spine) return;
  await currentStore()?.start();
}

/** After the runtime's boot drain of queued handoffs (P2-11): a delegation
 * an earlier boot left queued whose handoff is gone cannot start, so it ends
 * interrupted and its requester hears it. */
export function endQueuedWithoutHandoff(hasHandoff: (run: Run) => boolean): Run[] {
  return guarded("may", "reconcile-queued", "could not end the queued runs a restart left without a handoff", [],
    (spine) => endOrphanQueued({ db: spine.hdb.db, runs: spine.runs, outbox: spine.outbox }, spine.boot.reconciled.kept, hasHandoff));
}

/** The cancel cascade's stores, and the runtime's stop of a cancelled run's
 * live session and unstarted handoff (P2-13). */
function cancelDeps(spine: RoutingSpine, stopLive: (run: Run) => void) {
  return { runs: spine.runs, outbox: spine.outbox, timers: spine.timers, processes: spine.processes, stopLive,
    reportedByChain: (run: Run) => spine.chains.stepOf(run.id) !== null };
}

/** The owner cancels a run (the run cancel route): it and the runs under it
 * stop (P2-13). Must: the owner asked for exactly this, so a cancel that
 * cannot be written fails, and says so. Null while the spine is off. */
export function cancelSpineRun(runId: string, by: string, reason: string, stopLive: (run: Run) => void): CancelReport | null {
  return guarded("must", "cancel-run", `could not cancel run ${runId}`, null, (spine) => cancelRun(cancelDeps(spine, stopLive), runId, by, reason));
}

/** The owner stopped a conversation (thread or room thread stop): the runs
 * its lead asked for from there stop by their own rule (P2-13). May: the
 * conversation's own stop has happened and must not be undone by a store
 * error; delegated work left running is recorded in the spine's health. */
export function cancelSpineRequest(requester: { botId?: string; threadId: string }, by: string, reason: string, stopLive: (run: Run) => void): CancelReport | null {
  return guarded("may", "cancel-request", `could not stop the runs asked for from thread ${requester.threadId}`, null,
    (spine) => cancelRequestedFrom(cancelDeps(spine, stopLive), requester, by, reason));
}

/** A new bot was archived by Undo: what it asked for and never ran is
 * dropped, the rest goes on. May: the Undo has happened. */
export function cancelSpineUnstartedOf(botId: string, by: string, reason: string, stopLive: (run: Run) => void): CancelReport[] {
  return guarded("may", "cancel-unstarted", `could not drop the waiting runs bot ${botId} asked for`, [],
    (spine) => cancelUnstartedOf(cancelDeps(spine, stopLive), botId, by, reason));
}

/** The machine woke from a sleep (P2-14): runs whose engine processes all
 * died while it slept are decided once by the cut-turn rule (rerun once, or
 * interrupted with the requester woken). The runtime then fires the durable
 * timers that came due. May: a store error leaves those turns to fail on
 * their own, as before; it is recorded. Returns the runs decided, once the
 * system has said what still runs. */
export function spineAfterWake(): Promise<{ rerun: Run[]; interrupted: Run[] }> {
  return guardedLater("may", "after-wake", "could not check the runs after a sleep", { rerun: [], interrupted: [] },
    (spine) => reconcileAfterWake({ db: spine.hdb.db, runs: spine.runs, timers: spine.timers, outbox: spine.outbox, now: Date.now, bootId: spine.hdb.bootId, processes: spine.processes }));
}

/** Ends what runs in a folder that is to go: the apps' programs, and the
 * engines that only wait there for the next message. Counted as left are also
 * those that have ended but may have left something that runs, asked about
 * once more: the list of processes may have come too late before. */
export function endProgramsAnd(programs: { endProgramsIn(folder: string): Promise<{ ended: number; left: number }> }, processes: Pick<ProcessStore, "treeUnknownUnder" | "settleTrees" | "endResting">, working: (sessionKey: string) => boolean, chatAtWork: (folder: string) => boolean = () => false) {
  return async (folder: string) => {
    // Its turn may only be starting, with no engine to see yet.
    if (chatAtWork(folder)) return { ended: 0, left: 1 };
    const ofApps = await programs.endProgramsIn(folder);
    const engines = await processes.endResting(folder, working);
    const left = ofApps.left + engines.left;
    if (!left) await processes.settleTrees(folder);
    return { ended: ofApps.ended + engines.ended, left: left + processes.treeUnknownUnder(folder).length };
  };
}

// ── Hooks ──────────────────────────────────────────────────────────────
// Each hook is a no-op while the spine is off (it returns `whileOff`) and
// reads or writes hattera.db through `guarded`, which records every failure
// in the spine's health (spine-health.ts, GET /api/routing/health, shown at
// the top of Settings, Model routing). Each use is classified, and the
// reason is written beside it:
//
// - "must": a failure would let a frozen selection or the owner's override
//   be ignored, or a run go unrecorded. It throws a SpineStoreError, and the
//   operation fails where its caller shows it (a room turn posts the reason
//   in its own thread, a turn start fails with it).
// - "may": bookkeeping that cannot change what model runs. It goes on with
//   `whileOff` as its fallback; the failure is still recorded.
//
// A router that answers "nothing in the pool can serve this" is not a store
// failure: hattera.db answered. `guarded` passes a RouteRefusedError through
// as it is, records no failure, and the caller says what is missing
// (turnRouteRefusedTool) instead of "Model routing cannot read or write its
// records".
//
// guarded-uses.test.ts fails when a use is added without a classification.

/** A hattera.db read or write behind a "must" hook failed: the operation
 * fails instead of going on without the spine. */
export class SpineStoreError extends Error {
  readonly operation: SpineOperation;
  constructor(operation: SpineOperation, what: string, cause: unknown) {
    super(`${what}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = "SpineStoreError";
    this.operation = operation;
  }
}

function guarded<T>(kind: SpineFailureKind, operation: SpineOperation, what: string, whileOff: T, work: (spine: RoutingSpine) => T): T {
  if (!current) return whileOff;
  let value: T;
  try {
    value = work(current);
  } catch (error) {
    return failed(kind, operation, what, whileOff, error);
  }
  recordSpineSuccess(operation);
  return value;
}

/** The same for work that waits. */
async function guardedLater<T>(kind: SpineFailureKind, operation: SpineOperation, what: string, whileOff: T, work: (spine: RoutingSpine) => Promise<T>): Promise<T> {
  if (!current) return whileOff;
  let value: T;
  try {
    value = await work(current);
  } catch (error) {
    return failed(kind, operation, what, whileOff, error);
  }
  recordSpineSuccess(operation);
  return value;
}

function failed<T>(kind: SpineFailureKind, operation: SpineOperation, what: string, whileOff: T, error: unknown): T {
  if (error instanceof RouteRefusedError || error instanceof LeadWaitError) {
    recordSpineSuccess(operation);
    throw error;
  }
  const failure = new SpineStoreError(operation, what, error);
  recordSpineFailure(operation, kind, failure.message);
  console.error(`[routing-spine] ${failure.message}${kind === "may" ? " (went on without it)" : ""}`);
  if (kind === "must") throw failure;
  return whileOff;
}

/** Runtime hook for session.started. May: the record only names the model
 * that already runs (and books it later); it never chooses one. */
export function noteSessionStarted(event: SessionStartedModel & { threadId: string; botId?: string; engineRef?: string | null }): void {
  guarded("may", "session-started", `could not record the model of thread ${event.threadId}`, null, (spine) => spine.onSessionStarted(event));
}

/** Runtime hook for a tool call a bot starts. May: the call is already
 * running in the engine, so failing here would stop nothing; the count is
 * bookkeeping on the turn's segment. A missed count reads as fewer calls:
 * crash recovery (P2-11) must not rerun a turn on a count written while
 * this operation was failing. */
export function noteRunToolCall(threadId: string, botId: string, facts?: ToolFacts): void {
  guarded("may", "run-tool-call", `could not count a tool call of thread ${threadId}`, undefined, (spine) => spine.onToolCall(threadId, botId, facts));
}

/** Fields for a usage row: none while the spine is off or nothing is known.
 * May: a usage row booked without its run id and actual model is
 * bookkeeping; the turn has already run. */
export function spineUsageFields(threadId: string, botId?: string): UsageRunFields | Record<string, never> {
  return guarded("may", "usage-fields", `could not read the run of thread ${threadId} for its usage row`, {}, (spine) => spine.usageFields(threadId, botId) ?? {});
}

/** A thread a delegated run owns keeps the run's frozen selection: nothing
 * may move it to the bot's model (healThreadModel). Must: answering "no"
 * when the store cannot be read would let the heal or a fallback move a
 * delegated run off its frozen selection. */
export function spineOwnsThread(threadId: string): boolean {
  return guarded("must", "owns-thread", `could not read the run of thread ${threadId}`, false, (spine) => spine.delegations.owning(threadId) !== null);
}

/** The spine chooses this turn's model (a delegated run's frozen selection,
 * the lead's, or, for every bot but the lead, its thread's frozen selection,
 * A6), so no bot fallback chain or automatic recovery applies.
 * Must: answering "no" when the store cannot be read would let automatic
 * recovery move the turn to a backup model. */
export function spineChoosesTurn(threadId: string, botId: string, chiefBotIds: readonly string[]): boolean {
  return guarded("must", "selects-turn", `could not read who chooses the model of thread ${threadId}`, false,
    (spine) => spine.delegations.owning(threadId) !== null || (routesBot(botId) && (spine.leadTurns.routes(botId, { chiefBotIds: [...chiefBotIds] })
      || !servesLead(spine, botId, chiefBotIds))));
}

/** P1-17: what a lead's turn runs on (its constant or a backup), or null
 * when the spine does not choose this turn's model. `pool` syncs and reads
 * the pool. Must: a lead whose choice cannot be read would otherwise run on
 * its bot's model in place of the owner's lead selection; the turn fails
 * and its conversation says why. */
export function chooseLeadTurn(threadId: string, botId: string, pool: (spine: RoutingSpine) => PoolResponse, chiefBotIds: readonly string[]): LeadTurn | null {
  if (!routesBot(botId)) return null;
  return guarded("must", "lead-turn", `could not choose the lead's model for thread ${threadId}`, null,
    (spine) => spine.leadTurns.forTurn(botId, pool(spine), { chiefBotIds: [...chiefBotIds] }));
}

/** The line a turn posts in its own conversation when the spine could not
 * say what model it runs on. */
export const turnModelFailedText = (botName: string, why: string) =>
  `${botName}'s turn did not run: Hattera ${why}. ${botName}'s own model was not used in its place; Settings, AI, Model routing shows when this is working again.`;

/** The row a turn posts in its own conversation when the router could not
 * pick its model: there is no model at all yet (no engine is signed in), or
 * every one is left out now. The reason names what the owner can do, and the
 * row links to the models in Settings. */
export function turnRouteRefusedTool(botName: string, error: RouteRefusedError): FailedTurnTool {
  if (error.code === "needs-yes") {
    return failedTurnTool(`${botName}'s turn did not run: ${error.reason}`, { settingsLink: settingsPath("routing", settingsSpot.poolSetup) });
  }
  if (error.code === "owner-level") return failedTurnTool(`${botName}'s turn did not start here: ${error.reason}. Another run takes the work.`);
  const role = error.roleId ? `the ${error.roleId} role` : "this bot";
  const words = error.code === "no-candidates" && error.excluded === 0
    ? `${botName}'s turn did not run: there is no model yet that can serve ${role}. Sign in to an engine in Settings, AI, Model providers, then send again.`
    : `${botName}'s turn did not run: Hattera could not pick a model for it. ${error.reason} Settings, AI, Model routing shows the model pool.`;
  return failedTurnTool(words, { settingsLink: settingsPath("routing", settingsSpot.poolSetup) });
}

/** The run id of this worker's live delegated run in the thread, if any.
 * Must: without it the worker's turn would start as a plain turn, with no
 * submit_result and nothing recorded on its run. */
export function delegatedRunFor(threadId: string, botId: string): string | null {
  return guarded("must", "delegated-run", `could not read the run of thread ${threadId}`, null, (spine) => spine.delegations.live(threadId, botId)?.id ?? null);
}

/** Workspace states in which a workspace is someone's place of work. Not
 * while Hattera merges it, or after: then it is Hattera's. */
const WORKING_STATES: ReadonlySet<string> = new Set(["ready", "active", "idle", "queued-for-merge"]);

export interface WorkspacePlaces {
  /** Where Hattera's worktrees live: new ones and older ones. */
  roots: string[];
  /** The requester's own workspaces: its live delegated run's in this
   * thread, and its own chat's worktree; each made by Hattera, a git
   * worktree in a working state. */
  own: string[];
  /** Every registered project's git folder, and every worktree's `.git`. */
  gitPlaces: string[];
}

/** The places the lead review's hard stop protects or frees for a request
 * in `threadId` by `botId` (A3, server/lead-review/data-folder.ts), from the
 * stored run, workspace and project records. `chatWorkspaceId`: the
 * conversation's own worktree (ui-plan 8.2), when it has one. Null when the
 * spine is off (no worktrees exist) or the records cannot be read. May: the
 * caller treats a null with the spine on as "unknown", which stops every
 * path, so a failure here never frees anything. */
export function workspacePlaces(threadId: string, botId: string, chatWorkspaceId?: string): WorkspacePlaces | null {
  return guarded("may", "workspace-places", `could not read the workspaces protected for thread ${threadId}`, null, (spine) => {
    const usable = (id: string | null | undefined) => {
      const workspace = id ? spine.workspaces.get(id) : null;
      return workspace && workspace.kind === GIT_WORKTREE_KIND && workspace.authority === "hattera" && WORKING_STATES.has(workspace.state) ? workspace : null;
    };
    const run = spine.delegations.live(threadId, botId);
    const own = [usable(run?.workspaceId), run ? null : usable(chatWorkspaceId)]
      .flatMap((workspace) => (workspace ? [spine.gitKind.pathOf(workspace.id)] : []));
    const gitPlaces = [
      ...spine.projects.list().flatMap((project) => project.components.flatMap((component) => (component.path ? [join(component.path, component.gitDirName)] : []))),
      ...spine.workspaces.list().filter((workspace) => workspace.kind === GIT_WORKTREE_KIND && workspace.state !== "removed" && workspace.state !== "archived")
        .flatMap((workspace) => {
          try {
            return [join(spine.gitKind.pathOf(workspace.id), ".git")];
          } catch {
            return [];
          }
        }),
    ];
    return { roots: [...new Set([spine.workspaceRoot, spine.legacyWorkspaceRoot])], own, gitPlaces };
  });
}

/** A delegated thread's worker turn is about to be dispatched. Must: a run
 * left queued (or waiting) while its turn runs is not recorded as running,
 * so it would hold no slot and read as never started. */
export function noteDelegatedRunStarting(threadId: string): void {
  guarded("must", "run-starting", `could not start the run of thread ${threadId}`, null, (spine) => spine.delegations.starting(threadId));
}

/** P2-20: before a delegated run's first turn, a writer run in a workspace
 * takes its workspace's lease. When another writer holds it, the run waits
 * as waiting(lease) (no capacity slot) and `held` is true: the caller keeps
 * the turn back and starts it when onLeaseGranted names the run. Must: a
 * turn started without the lease would be a second writer. */
export function delegatedRunLeaseGate(threadId: string): { held: false; workspaceId: string | null } | { held: true; runId: string } {
  return guarded("must", "run-lease", `could not take the workspace lease for thread ${threadId}`, { held: false, workspaceId: null } as const, (spine) => {
    const run = spine.delegations.owning(threadId);
    if (!run || run.workspaceId === null) return { held: false, workspaceId: null } as const;
    // A later turn of a run that already started: its handover was given.
    if (run.status !== "queued") return { held: false, workspaceId: null } as const;
    // From here the run's first turn starts in its workspace: workspaceId
    // says so, and the turn gets the workspace handover.
    if (spine.workspaces.get(run.workspaceId)?.purpose === "review") return { held: false, workspaceId: run.workspaceId } as const;
    const begun = spine.leases.begin(run.id);
    return begun.granted ? { held: false, workspaceId: run.workspaceId } as const : { held: true, runId: run.id };
  });
}

/** The longest a turn waits for its work copy to be read. */
export const WORK_COPY_READ_MS = 30_000;

/** Waits until a work copy was read for who writes there from now on, and the
 * refs of the run that did before are written: what that run does is told from
 * what was there by it, so no engine starts earlier. A reading that failed is
 * holds up nothing, and neither does one that takes longer than
 * WORK_COPY_READ_MS: it is given up, and what it would have told is not known. */
async function workCopyRead(gitKind: Pick<GitKind, "noteWriter" | "settled" | "giveUpReading">, workspaceId: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<true>((resolve) => { timer = setTimeout(() => resolve(true), WORK_COPY_READ_MS); });
  const read = gitKind.noteWriter(workspaceId).then(() => false, () => true).then(async (failed) => { await gitKind.settled(workspaceId); return failed; });
  try {
    if (await Promise.race([read, late])) gitKind.giveUpReading(workspaceId);
  } finally {
    clearTimeout(timer);
  }
}

/** The reading a later turn of a delegated run waits for, which gets no
 * handover; null when it has none. May: a reading that did not happen leaves
 * commits with no known maker, never with a wrong one. */
export function delegatedTurnRead(threadId: string): Promise<void> | null {
  return guarded("may", "run-turn-read", `could not read the workspace of thread ${threadId} before its turn`, null, (spine) => {
    const run = spine.delegations.owning(threadId);
    return run && run.workspaceId !== null && spine.runs.segments.list(run.id).length > 1 ? workCopyRead(spine.gitKind, run.workspaceId) : null;
  });
}

/** Starts a delegated turn after what it waits for, if it is still the one to
 * start: a cancel, or somebody who took its work copy meanwhile, found no turn
 * to stop. `held`: its work copy is somebody else's now, and the run goes on
 * when it gets it back. `gone`: the run ended, or another has the thread.
 * Must: a turn that could not be checked does not start. */
export async function startAfterWait<T>(threadId: string, wait: Promise<T>, then: { start(waited: T): void | Promise<void>; held(runId: string): void; gone(): void }): Promise<void> {
  const after = guarded("must", "run-turn-check", `could not read the run of thread ${threadId} before its turn`, null, (spine) => {
    const run = spine.delegations.owning(threadId);
    if (!run) return null;
    const holder = () => (run.workspaceId === null ? null : spine.workspaces.lease(run.workspaceId)?.holder ?? null);
    const before = holder();
    return () => {
      const now = spine.delegations.owning(threadId);
      if (now?.id !== run.id || spine.runs.ended(now)) return "gone" as const;
      if (holder() === before) return "start" as const;
      // A turn under way there pauses or waits in line; one not begun is kept.
      return now.status === "running" && spine.leases.afterTurn(run.id) === "go_on" ? "start" as const : { held: run.id };
    };
  });
  const waited = await wait;
  const next = after?.() ?? "start";
  if (next === "start") return then.start(waited);
  if (next === "gone") return then.gone();
  then.held(next.held);
}

/** What a delegated run is told when its turn starts about the workspace it
 * works in: who worked there before it and what they left uncommitted
 * (handoverText). Empty for a run with no workspace or a new one. Must: a
 * worker that is not told builds on another run's leftovers unknowing, so
 * the caller turns a failure into a note that the history could not be
 * read. */
export async function delegatedRunHandover(threadId: string): Promise<string> {
  const found = guarded("must", "run-handover", `could not read the workspace history for thread ${threadId}`, null, (spine) => {
    const run = spine.delegations.owning(threadId);
    if (!run || run.workspaceId === null) return null;
    const workspace = spine.workspaces.get(run.workspaceId);
    if (!workspace) return null;
    // Only a run that started there worked there: one that waited for the
    // lease, or was cancelled first, left nothing behind.
    const earlier = spine.runs.list({ workspaceId: workspace.id }).filter((other) => other.id !== run.id)
      .map((other) => ({ id: other.id, status: other.status, rootRunId: other.rootRunId, started: spine.runs.transitions(other.id).some((step) => step.toStatus === "running") }));
    return { gitKind: spine.gitKind, workspace, run, earlier };
  });
  if (!found) return "";
  await workCopyRead(found.gitKind, found.workspace.id);
  return handoverText(found.gitKind, found.workspace, found.run, found.earlier);
}

/** The git workspace whose worktree is `folder`, or null (SV-04b, SV-05).
 * May: a folder that is not known as a workspace is handled as a plain
 * project folder. */
export function workspaceAtFolder(folder: string): string | null {
  return guarded("may", "folder-workspace", `could not look up the workspace of ${folder}`, null, (spine) => {
    const target = comparablePath(folder);
    for (const workspace of spine.workspaces.list()) {
      if (workspace.kind !== GIT_WORKTREE_KIND || workspace.state === "removed" || workspace.state === "archived") continue;
      try {
        if (comparablePath(spine.gitKind.pathOf(workspace.id)) === target) return workspace.id;
      } catch {
        // Its project has no path here: not this folder.
      }
    }
    return null;
  });
}

/** The review chain step a delegated run is (review-chain.ts), for its
 * agents tools: its submit_result takes that step's fields. May: without
 * it the worker is shown the plain submit_result; the result route reads the
 * step itself and refuses a review's result without a verdict, with the
 * words of what is missing, so the review cannot pass unseen. */
export function chainStepOfRun(runId: string): "review" | "rework" | null {
  return guarded("may", "chain-step", `could not read the review chain step of run ${runId}`, null, (spine) => spine.chains.stepOf(runId)?.step ?? null);
}

/** The tokens a turn used, for its delegated run's result. May: a count on
 * the run; the usage ledger books the same tokens on its own. */
export function noteRunTokens(threadId: string, botId: string, input: number, output: number): void {
  guarded("may", "run-tokens", `could not count the tokens of thread ${threadId}`, undefined, (spine) => spine.delegations.noteTokens(threadId, botId, input, output));
}

/** A delegated worker's turn ended: what the lead reads instead of the raw
 * reply, a recovery to carry out (P1-16), or null when the thread is no
 * delegated run. Must: the run's end would not be recorded, and the lead
 * would read the raw reply as if no run were behind it. The turn has
 * already ended, so the failure reaches the lead as the run's failed result
 * instead of a throw at turn end. */
/** `checked`: what checkUnstructuredRun found on the committed head of a
 * worker that gave no submit_result (C12), applied in this transaction. */
export function settleDelegatedRun(threadId: string, outcome: WorkerOutcome, wake?: { payload: Record<string, unknown> }, checked?: UnstructuredCheck): (Settled & { wakeId?: string }) | null {
  try {
    return guarded("must", "run-settle", `could not finish the run of thread ${threadId}`, null, (spine) => spine.runs.atomic(() => {
      const settled = spine.delegations.settle(threadId, outcome, checked);
      if (!settled || settled.recovery) return settled;
      const run = spine.delegations.owning(threadId);
      // A succeeded executor whose frozen policy asks for review starts its
      // chain here: the chain, its pending state and its start_review row
      // land with the run's end (review-chain.ts). Its result card is still
      // posted at once, labelled as awaiting review; the lead is woken at
      // the chain's end, not now, whatever its wake setting.
      const start = run ? spine.chains.startFor(run, settled.wakeEach ? { wakeEach: true } : {}) : null;
      const chain = start?.kind === "started" ? start.chain : null;
      // A grouped slice (0083): when it was its group's last slice going and
      // some slice still awaits the group's review, the lead is told to
      // request it, and this wake is not held behind other runs.
      const ended = run ? spine.runs.get(run.id) : null;
      const awaits = ended ? spine.chains.groupAwaits(ended) : null;
      const lines = [...(start ? [start.line] : []), ...(awaits ? [awaits] : [])].join("\n");
      // What the lead is asked to do with the change stands before the change.
      const reply = !lines || !settled.ok ? settled.reply : start?.kind === "lead_reads" ? `${lines}\n${settled.reply}` : `${settled.reply}\n${lines}`;
      const failure = lines && !settled.ok ? `${settled.failure}\n${lines}` : settled.failure;
      const told = lines ? { ...settled, reply, failure } : settled;
      if (!wake) return told;
      // The run's end and its requester's wake are written together, and the
      // wake is delivered after commit, once (P2-11).
      if (!run?.requester) return settled;
      const row = spine.outbox.enqueue({ key: wakeKey(run.id), kind: "wake_requester", target: run.requester.botId,
        payload: { ...wake.payload, kind: "ended", runId: run.id, threadId, ok: settled.ok, reply, failure,
          ...(chain ? { chain: "pending" } : {}),
          ...(awaits ? { groupAwaits: true } : {}),
          // In the row, not only in process: a restart before delivery
          // still wakes the lead for this run alone if it asked so.
          ...(settled.wakeEach && !chain ? { wakeEach: true } : {}) } });
      return { ...told, wakeId: row.id };
    }));
  } catch (error) {
    if (!(error instanceof SpineStoreError)) throw error;
    return { ok: false, reply: "", failure: `The delegated run's result could not be recorded, so it is not reported as done. ${error.message}` };
  }
}

/** Whether a worker's turn that ended well needs Hattera's own check of
 * its committed head before it settles (C12, unstructured.ts): its run is
 * running in a writing workspace and submitted nothing. */
export function unstructuredCheckDueFor(threadId: string): boolean {
  const spine = current;
  if (!spine) return false;
  try {
    return unstructuredCheckDue(spine.delegations.owning(threadId), spine.workspaces);
  } catch (error) {
    console.error(`[routing-spine] could not read the run of thread ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/** Hattera's check of the committed head of a worker that gave no
 * submit_result (C12): what settleDelegatedRun applies, or null when the
 * run left no commits. A workspace Hattera cannot read refuses the result
 * (unstructured.ts); a store that cannot be read throws, and the settle
 * that follows reports it as settle's own failure. */
export async function checkUnstructuredRun(threadId: string): Promise<UnstructuredCheck | null> {
  const spine = current;
  if (!spine) return null;
  const run = spine.delegations.owning(threadId);
  return run ? checkUnstructured(spine, run) : null;
}

const rolesListeners = new Set<() => void>();

/** An owner edit of the roles committed (a bot bound, a role changed): a
 * review chain that waits for a reviewer tries again (review-start.ts). */
export function onRolesChanged(listener: () => void): () => void {
  rolesListeners.add(listener);
  return () => rolesListeners.delete(listener);
}

function noteRolesChanged(): void {
  for (const listener of rolesListeners) {
    try {
      listener();
    } catch (error) {
      console.error(`[routing-spine] a roles listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const factsListeners = new Set<() => void>();

/** The owner's setup notices (needs-you/setup-notices.ts) read the spine's
 * facts: each model's price change and sign-in, and each engine's
 * permission check. Listeners hear that those may have changed: a run moved
 * on, the pool synced or was edited, a sign-in check was recorded, the spine
 * started or stopped. The runtime adds what lives outside the spine (an
 * engine's state, a permission check). A listener should only mark what to
 * read again; reading here would run inside the writer's transaction. */
export function onRoutingFactsChanged(listener: () => void): () => void {
  factsListeners.add(listener);
  return () => factsListeners.delete(listener);
}

export function noteRoutingFactsChanged(): void {
  for (const listener of factsListeners) {
    try {
      listener();
    } catch (error) {
      console.error(`[routing-spine] a facts listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const chainListeners = new Set<() => void>();

/** A write to a review chain committed (its wait, its end, an acceptance):
 * Needs you's item for reviews waiting on the owner is derived from the
 * chains (needs-you/review-waiting.ts). A listener should only mark what to
 * read again. */
export function onReviewChainsChanged(listener: () => void): () => void {
  chainListeners.add(listener);
  return () => chainListeners.delete(listener);
}

function noteChainsChanged(): void {
  for (const listener of chainListeners) {
    try {
      listener();
    } catch (error) {
      console.error(`[routing-spine] a review chain listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const triedListeners = new Set<() => void>();

/** "Try it" ended and which commands are in use may have changed: Needs
 * you's item for a component with no test command in use is derived from
 * that (needs-you/check-setup.ts). A listener should only mark what to read
 * again. */
export function onCommandsTried(listener: () => void): () => void {
  triedListeners.add(listener);
  return () => triedListeners.delete(listener);
}

function noteCommandsTried(): void {
  for (const listener of triedListeners) {
    try {
      listener();
    } catch (error) {
      console.error(`[routing-spine] a command try listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

const runListeners = new Set<(run: Run) => void>();

/** Each run write, once it committed and in order (UI-06's run frames): a
 * run was created, changed status, recorded its result or its actual model.
 * The run is as that write left it. Writes the boot pass makes before a
 * listener is added are not replayed; a client reads runs whole when it
 * connects. */
export function onRunChanged(listener: (run: Run) => void): () => void {
  runListeners.add(listener);
  return () => runListeners.delete(listener);
}

function noteRunChanged(run: Run): void {
  for (const listener of runListeners) {
    try {
      listener(run);
    } catch (error) {
      console.error(`[routing-spine] a run listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

let handoffRunEnded: ((run: Run, sourceStopped: boolean) => void) | null = null;

/** 1b-07: the runtime is told of each run a handoff ended without its turn
 * running, so a run delegated from a room thread still posts its card.
 * `sourceStopped`: the turn that queued it did not finish (recordDelegationReceipt). */
export function onHandoffRunEnded(listener: (run: Run, sourceStopped: boolean) => void): void {
  handoffRunEnded = listener;
}

/** A handoff reached a terminal receipt; one that never ran ends its run.
 * May: the handoff has already ended and its receipt is the lead's answer;
 * no turn runs on the run, and the boot pass ends a run left open.
 * `sourceStopped`: the turn that queued it did not finish. */
export function noteHandoffEnded(handoffId: string, status: string, why: string | undefined, sourceStopped = false): void {
  const ended = guarded("may", "handoff-ended", `could not end the run of handoff ${handoffId}`, null, (spine) => spine.delegations.handoffEnded(handoffId, status, why));
  if (ended) handoffRunEnded?.(ended, sourceStopped);
}

/** Runtime hook for a turn's error. A quota-class error on an engine
 * instance marks that account limited (until `resetsAt` when the engine
 * reported one) and asks for a fresh allowance read. A delegated run in the
 * thread keeps the engine's words, and whether it could not even start
 * (`setup`), for the failure table (P1-16). May: the turn has already
 * failed and says so in its thread; settle then classifies the run from the
 * turn's own failure text, and the allowance reader still learns the limit. */
export function noteTurnError(error: { instanceId?: string; threadId: string; message: string; resetsAt?: number | null; setup?: boolean }): void {
  guarded("may", "turn-error", `could not record the error of thread ${error.threadId}`, undefined, (spine) => {
    spine.delegations.noteError(error.threadId, { message: error.message, setup: error.setup === true });
    if (!error.instanceId || !isQuotaFailure(error.message)) return;
    spine.quota.recordLimitError(error.instanceId, { message: error.message, resetsAt: error.resetsAt ?? null });
    void allowanceReader?.readSoon();
  });
}

// Group turns (P1-21). While the spine is off a room turn runs on the bot's
// default exactly as before and no run is recorded.

/** What the router reads for a bot's own session (A6): the world as it
 * stands (the pool synced) and the roles. */
export interface SessionRoute {
  world(spine: RoutingSpine): RouterWorld;
  roles(spine: RoutingSpine): readonly RolePolicy[];
  /** Whether a selection waits for the owner's yes to spending money on its
   * account (PoolStore.waitsForYes, on the engine as last read). */
  waitsForYes(spine: RoutingSpine, selection: { instanceId: string; model: string; variant?: string }): boolean;
  chiefBotIds: readonly string[];
  /** Whether this thread cannot run on that engine, why, and what to say when
   * that leaves none (fittingRoute). */
  unfit?(instanceId: string): boolean;
  unfitWhy?: string;
  noneFits?: string;
}

/** The route of a thread that not every engine can work in: the router picks
 * among those that can. */
export function fittingRoute(route: SessionRoute, limits: Required<Pick<SessionRoute, "unfit" | "unfitWhy" | "noneFits">>): SessionRoute {
  return { ...route, ...limits, world: (spine) => {
    const world = route.world(spine);
    return { ...world, pool: { ...world.pool, entries: world.pool.entries.map((entry) =>
      limits.unfit(entry.instanceId) ? { ...entry, available: false, unavailableReason: limits.unfitWhy } : entry) } };
  } };
}
/** A refusal in the thread's own words when no engine in the pool fits it. */
function told<T extends { ok: true } | SessionRefusal>(route: SessionRoute, world: RouterWorld, decided: T): T | SessionRefusal {
  const { unfit, noneFits } = route;
  return !decided.ok && unfit && noneFits && world.pool.entries.every((entry) => entry.status !== "in_pool" || unfit(entry.instanceId))
    ? { ...decided, error: noneFits } : decided;
}

type Kept = { instanceId: string; model: string; variant?: string };
const waitsWhy = (selection: Kept, why = NEEDS_YES) => `${selection.instanceId} · ${selection.model} cannot be used: ${why}.`;

/** A delegated run's turn on the selection its run froze. The yes that
 * selection needs is checked here, at each turn: the owner may have taken it
 * back, or the account may charge per use since. The turn does not start, and
 * the failure table gives the run to another model (failures.ts). Must: a
 * store that cannot be read would let a paid turn through. */
export function needMoneyYesForRun(threadId: string, route: Pick<SessionRoute, "waitsForYes">): void {
  guarded("must", "run-money", `could not check the model of the run of thread ${threadId}`, undefined, (spine) => {
    const run = spine.delegations.owning(threadId);
    const error = run && waitsHere(spine, threadId, run.requested, route);
    if (error) throw new RouteRefusedError({ ok: false, code: "needs-yes", roleId: null, excluded: 0, error });
  });
}
/** Why a selection waits for the owner's yes, or null. The run that owns the
 * thread, if any, is told, so that it goes to another model. */
function waitsHere(spine: RoutingSpine, threadId: string, selection: Kept, route: Pick<SessionRoute, "waitsForYes">): string | null {
  if (!route.waitsForYes(spine, selection)) return null;
  const error = waitsWhy(selection);
  spine.delegations.noteError(threadId, { message: error, setup: false, why: NEEDS_YES_CLASS });
  return error;
}

/** The same for any turn as its engine is about to start
 * (turn-engine-check.ts), when the engine may have been read anew since its
 * model was chosen. Null while the spine is off. Must, for the same reason. */
export function missingMoneyYes(threadId: string, selection: Kept, route: Pick<SessionRoute, "waitsForYes">): string | null {
  return guarded("must", "turn-money", `could not check what the turn of thread ${threadId} costs`, null, (spine) => waitsHere(spine, threadId, selection, route));
}

/** A delegated run whose work the owner gave another level before it started:
 * its turn does not start, and the failure table has the work chosen again at
 * that level. Must: a turn on the model the owner moved the work away from is
 * not what they asked for. */
export function needOwnerLevelForRun(threadId: string): void {
  guarded("must", "run-level", `could not read the level of the run of thread ${threadId}`, undefined, (spine) => {
    const run = spine.delegations.owning(threadId);
    const level = run ? chosenForAnotherLevel(spine, run) : null;
    if (!level) return;
    const error = `the owner said that this work is ${levelName(level)}, so its model is chosen again`;
    spine.delegations.noteError(threadId, { message: error, setup: false, why: OWNER_LEVEL_CLASS });
    throw new RouteRefusedError({ ok: false, code: "owner-level", roleId: null, excluded: 0, error });
  });
}

/** The bot serves the lead role: it runs on the owner's lead selection
 * (lead.ts), so no session of its is routed here. */
const servesLead = (spine: RoutingSpine, botId: string, chiefBotIds: readonly string[]) =>
  spine.roles.get(LEAD_ROLE, { chiefBotIds: [...chiefBotIds] })?.bots.includes(botId) === true;

/** What this thread's frozen pick was made for, when the router made it. */
function sessionProfile(spine: RoutingSpine, threadId: string, botId: string): JobProfile | undefined {
  const pick = spine.sessionModels.get(threadId, botId);
  return pick?.source === "router" && pick.routeDecisionId ? spine.routeDecisions.get(pick.routeDecisionId)?.profile : undefined;
}

/** This bot's frozen selection in the thread: the router's pick at its
 * first turn there, by its role (the general role when it has none). One kept
 * from earlier is checked at each turn for the yes its account needs, whoever
 * chose it; without that yes the router chooses again, for work as hard as it
 * was said to be the first time. */
function freezeSession(spine: RoutingSpine, threadId: string, botId: string, route: SessionRoute, job?: JobProfile): { thread: ThreadSelection; picked: boolean } {
  const choose = () => {
    const world = route.world(spine);
    return told(route, world, routeSession(world, route.roles(spine), botId, job ?? sessionProfile(spine, threadId, botId)));
  };
  const kept = spine.sessionModels.freeze(threadId, botId, choose);
  if (kept.picked) return kept;
  // What a person picked for this thread is theirs: the turn says it cannot run.
  const why = route.waitsForYes(spine, kept.thread.selection) ? NEEDS_YES
    : kept.thread.source !== "person" && route.unfit?.(kept.thread.selection.instanceId) ? route.unfitWhy : undefined;
  if (!why) return kept;
  return { thread: spine.sessionModels.chooseAgain(threadId, botId, choose, waitsWhy(kept.thread.selection, why)), picked: true };
}

/** A room turn's plan whose selection waits for the owner's yes: the router
 * chooses again, for a lead's ask on the terms the ask was routed on. */
function planAgain(spine: RoutingSpine, threadId: string, botId: string, plan: RoomTurnPlan, route: SessionRoute): RoomTurnPlan {
  const { reason: _reason, routeDecisionId, ...rest } = plan;
  const notice = (selection: Kept) => `${waitsWhy(plan.selection)} This turn runs on ${selection.instanceId} · ${selection.model}.`;
  const was = plan.askNodeId && routeDecisionId ? spine.routeDecisions.get(routeDecisionId) : null;
  const role = was ? route.roles(spine).find((found) => found.roleId === was.roleId) : undefined;
  if (!was || !role) {
    const { thread, picked } = freezeSession(spine, threadId, botId, route);
    return { ...rest, selection: { ...thread.selection }, source: "router_top", ...(thread.routeDecisionId ? { routeDecisionId: thread.routeDecisionId } : {}), ...(picked ? { notice: notice(thread.selection) } : {}) };
  }
  const { requesterVendor: _vendor, ...constraints } = was.constraints;
  const decided = decide(route.world(spine), { role, profile: was.profile, constraints, requestedBy: { kind: "system", component: "room-ask" } });
  if (!decided.ok) throw new RouteRefusedError({ ok: false, code: decided.code, roleId: role.roleId, excluded: decided.excluded.length, error: decided.error });
  const { id, chosen } = spine.routeDecisions.record(decided.decision);
  const selection = { instanceId: chosen.instanceId, model: chosen.model, ...(chosen.variant ? { variant: chosen.variant } : {}) };
  return { ...rest, selection, source: "router_top", routeDecisionId: id, notice: notice(selection) };
}

/** What this bot's turn in the group thread runs on: the owner's override,
 * else the lead's ask when there is one, else (A6) the bot's frozen
 * selection in this thread, picked by the router at its first turn here.
 * The lead runs on the owner's lead selection or a backup (P1-17), as in
 * its direct chats; its bot's default only when the owner set none, and
 * always the default while the spine is off, unless there is an ask: an ask
 * needs the spine. Must: a store that cannot be read, or a router that
 * cannot pick, throws, so an owner's override, the lead's ask, the lead's
 * selection or the frozen pick is never skipped for the bot's default; the
 * turn does not run and says why in its thread. A router refusal (an empty
 * pool) throws RouteRefusedError and a lead with nothing that can run
 * LeadWaitError, neither a store failure. */
export function planRoomTurn(threadId: string, botId: string, botDefault: ModelSelection, route: SessionRoute, leadAsk?: LeadAsk): RoomTurnPlan {
  if (leadAsk && !current) throw new Error("the routing spine is off");
  if (!leadAsk && !routesBot(botId)) return { selection: { ...botDefault }, source: "bot_default" };
  return guarded("must", "room-plan", `could not choose the model of thread ${threadId}`, { selection: { ...botDefault }, source: "bot_default" },
    (spine) => {
      const plan = spine.roomTurns.plan(threadId, botId, servesLead(spine, botId, route.chiefBotIds)
        ? { kind: "lead", botDefault, choose: () => spine.leadTurns.forTurn(botId, route.world(spine).pool, { chiefBotIds: [...route.chiefBotIds] }), freeze: () => freezeSession(spine, threadId, botId, route).thread }
        : { kind: "session", freeze: () => freezeSession(spine, threadId, botId, route).thread }, leadAsk);
      // Every selection, whoever chose it and the bot's own model too.
      return route.waitsForYes(spine, plan.selection) ? planAgain(spine, threadId, botId, plan, route) : plan;
    });
}

/** A6: the model a direct chat's turn runs on, its thread's frozen
 * selection, picked by the router at the thread's first turn (`picked`).
 * Null while the spine is off and for a bot that serves the lead role (it
 * keeps its constant selection, lead.ts), unless that bot's own model
 * (`ownModel`) waits for the owner's yes to its account, or nothing the owner
 * set for the lead is worth waiting for (`leadChooses`, lead.ts). The caller skips a thread a
 * delegated run owns. Must: a store that cannot be read, or a router that
 * cannot pick (no model at all), throws: the turn fails in its
 * conversation with the reason and never runs on the bot's own model. The
 * router's refusal is a RouteRefusedError (the pool has nothing for the
 * role), which leaves the spine's health alone. */
export function chooseSessionModel(threadId: string, botId: string, route: SessionRoute, ownModel?: Kept, leadChooses = false): { selection: LeadSelection; picked: boolean; source: ThreadSelection["source"] } | null {
  if (!routesBot(botId)) return null;
  return guarded("must", "session-model", `could not choose the model of thread ${threadId}`, null, (spine) => {
    if (!leadChooses && servesLead(spine, botId, route.chiefBotIds) && !(ownModel && route.waitsForYes(spine, ownModel))) return null;
    const { thread, picked } = freezeSession(spine, threadId, botId, route);
    return { selection: thread.selection, picked, source: thread.source };
  });
}

/** The model a job's thread runs on, chosen as the job is sent
 * (server/job-threads.ts): the router's pick for how hard the work was said
 * to be, frozen like any thread's. A thread that has its model keeps it.
 * Null while the spine is off and for the lead, as chooseSessionModel. Must:
 * when nothing can be picked, the job is not sent. */
export function chooseJobModel(threadId: string, botId: string, job: JobProfile, route: SessionRoute): { selection: LeadSelection; picked: boolean; raised?: string } | null {
  if (!routesBot(botId)) return null;
  return guarded("must", "job-model", `could not choose the model of thread ${threadId}`, null, (spine) => {
    if (servesLead(spine, botId, route.chiefBotIds)) return null;
    const { thread, picked } = freezeSession(spine, threadId, botId, route, job);
    const raised = picked && thread.routeDecisionId ? raisedText(spine.routeDecisions.get(thread.routeDecisionId)?.raised) : "";
    return { selection: thread.selection, picked, ...(raised ? { raised: raised.trim() } : {}) };
  });
}

/** The threads of the work a conversation delegated as runs, newest first
 * (RunStore.jobsAskedFrom); none while the spine is off. */
export function runJobsOf(threadId: string, limit: number): Array<{ botId: string; threadId: string; at: number }> {
  return guarded("may", "run-jobs", `could not list the runs asked for from thread ${threadId}`, [], (spine) => spine.runs.jobsAskedFrom(threadId, limit));
}

/** Whether a thread has a model of its own, chosen by the router or a
 * person. Must: a job is not run on a guess. */
export function hasSessionModel(threadId: string, botId: string): boolean {
  return guarded("must", "job-model-read", `could not read the model of thread ${threadId}`, false, (spine) => spine.sessionModels.get(threadId, botId) !== null);
}

/** How hard the work this thread's model was chosen for was said to be, or
 * null when routing did not choose that model: the spine is off, the thread
 * has no pick yet, or a person chose. Must: a job is not moved on a guess. */
export function jobLevelOf(threadId: string, botId: string): Level | null {
  if (!routesBot(botId)) return null;
  return guarded("must", "job-level", `could not read the model of thread ${threadId}`, null, (spine) => {
    const profile = sessionProfile(spine, threadId, botId);
    return profile ? profile.level ?? DEFAULT_LEVEL : null;
  });
}

/** The model a routine's run at a level gives this bot (routines.ts keeps it
 * for the whole run), with its decision on record. Must: the owner chose the
 * level, so nothing else may stand in for it. */
export function chooseLevelModel(botId: string, level: Level, approvalMode: ApprovalMode, route: SessionRoute): LeadSelection {
  if (!current || !routesBot(botId)) throw new RouteRefusedError({ ok: false, code: "no-candidates", roleId: null, excluded: 0, error: "model routing is off, so there are no levels" });
  return guarded("must", "level-model", `could not choose a model of level ${level} for bot ${botId}`, null as never, (spine) => {
    const world = route.world(spine);
    const decided = told(route, world, routeAtLevel(world, route.roles(spine), botId, level, approvalMode));
    if (!decided.ok) throw new RouteRefusedError(decided);
    const { chosen } = spine.routeDecisions.record(decided.decision);
    return { instanceId: chosen.instanceId, model: chosen.model, ...(chosen.variant ? { variant: chosen.variant } : {}) };
  });
}

/** Whether the person chose this bot's model for this room thread themselves.
 * Must: a choice that cannot be read is not passed over. */
export function hasRoomOverride(threadId: string, botId: string): boolean {
  if (!routesBot(botId)) return false;
  return guarded("must", "room-override", `could not choose the model of thread ${threadId}`, false, (spine) => spine.roomTurns.override(threadId, botId) !== null);
}

/** Why a routine at this level could not run these bots now, or null. Records
 * nothing. A store that cannot be read counts as no model. */
export function levelProblem(bots: readonly { id: string; approvalMode: ApprovalMode }[], level: Level, route: SessionRoute): "needs-yes" | "no-model" | "levels-off" | null {
  return !current || bots.some((bot) => !routesBot(bot.id)) ? "levels-off" : guarded("may", "level-problem", `could not look for a model of level ${level}`, "no-model" as const, (spine) => {
    const world = route.world(spine), roles = route.roles(spine);
    for (const bot of bots) {
      const decided = routeAtLevel(world, roles, bot.id, level, bot.approvalMode);
      if (!decided.ok) return decided.code === "needs-yes" ? "needs-yes" : "no-model";
    }
    return null;
  });
}

/** A6: what clients show of this bot's thread models: whether its threads
 * are routed (not for a bot that serves the lead role), each thread's
 * frozen selection, and the threads a delegated run owns (they show the
 * run's selection); null while the spine is off. May: a display read; a
 * turn reads its selection through chooseSessionModel. */
export function sessionModelsOf(botId: string, chiefBotIds: readonly string[]): { routed: boolean; threads: Map<string, ThreadSelection>; delegated: Set<string> } | null {
  if (!routesBot(botId)) return null;
  return guarded("may", "session-models-read", `could not read the thread models of bot ${botId}`, null, (spine) => servesLead(spine, botId, chiefBotIds)
    ? { routed: false, threads: new Map<string, ThreadSelection>(), delegated: new Set<string>() }
    : { routed: true, threads: spine.sessionModels.forBot(botId),
      delegated: new Set(spine.runs.list({ botId, kind: "delegation" }).flatMap((run) => (run.threadId ? [run.threadId] : []))) });
}

/** A6: the owner switches the model of one thread (the per-thread picker),
 * one `person` ModelChange of scope thread. Null while the spine is off.
 * Must: a switch that cannot be recorded is refused, never applied only on
 * screen. */
export function setSessionModel(threadId: string, botId: string, selection: LeadSelection, actor: string): ThreadSelection | null {
  if (!routesBot(botId)) return null;
  return guarded("must", "session-model-set", `could not save the model of thread ${threadId}`, null, (spine) => spine.sessionModels.setByPerson(threadId, botId, selection, actor));
}

/** UI-17: "Let routing choose" for one thread: the owner's pin is dropped
 * and the router picks again at the next turn. False when the thread had no
 * pin; null while the spine is off. Must: like a switch, a release that
 * cannot be recorded is refused. */
export function releaseSessionModel(threadId: string, botId: string, actor: string): boolean | null {
  if (!routesBot(botId)) return null;
  return guarded("must", "session-model-release", `could not let routing choose the model of thread ${threadId}`, null, (spine) => spine.sessionModels.releaseToRouter(threadId, botId, actor));
}

/** The room turn is dispatched: its run, frozen on the plan's selection,
 * and the engine session it runs in (its own, keyed by the run id, with
 * `ownSession`; else none, the thread's), or null while the spine is off.
 * Must: a store failure throws instead of the turn running unrecorded, on a
 * selection nothing holds it to. */
export function startRoomRun(threadId: string, botId: string, plan: RoomTurnPlan, options: { ownSession: boolean }): { runId: string; sessionKey: string | null } | null {
  if (plan.askNodeId && !current) throw new Error("the routing spine is off");
  if (!plan.askNodeId && !routesBot(botId)) return null;
  const started = guarded("must", "room-run-start", `could not start the room run of thread ${threadId}`, null, (spine) => {
    const run = spine.roomTurns.start(threadId, botId, plan, options);
    return run ? { runId: run.id, sessionKey: run.sessionKey } : null;
  });
  // A turn answering a lead's ask (1b-04) must have its run.
  if (plan.askNodeId && !started) throw new Error(`the lead's ask ${plan.askNodeId} has no model to run on`);
  return started;
}

/** The room turn ended with this outcome (and why, when the outcome alone
 * does not say). May: the turn has already ended, so there is nothing left
 * to fail; a run left running is ended by the next boot pass. */
export function endRoomRun(runId: string, outcome: string, reason?: string): void {
  guarded("may", "room-run-end", `could not end room run ${runId}`, null, (spine) => spine.roomTurns.end(runId, outcome, reason));
}

/** Per-bot capacity (P1-22): the sessions this bot's running runs hold. A
 * waiting run holds none. Empty while the spine is off. May: capacity is
 * read on every admission and status read; a miss can let one more session
 * start, never change the model any turn runs on. */
export function runningRunSessions(botId: string): string[] {
  return guarded("may", "running-sessions", `could not read the running runs of bot ${botId}`, [], (spine) => spine.runs.runningSessions(botId));
}

/** The selection this bot's room turn runs on: its run's, or null when no
 * room run is live (or the spine is off). Must: routing reads it as the
 * requester's selection (vendor neutrality), so the bot's default in its
 * place could change what model a delegation or an ask is routed to. */
export function roomRunSelection(threadId: string, botId: string): ModelSelection | null {
  return guarded("must", "room-run-selection", `could not read the room run of thread ${threadId}`, null, (spine) => spine.roomTurns.liveSelection(threadId, botId));
}

/** roomRunSelection for a usage row of this bot's room turn. May: the turn
 * has run; a row booked to the bot's default is bookkeeping. */
export function roomRunUsageSelection(threadId: string, botId: string): ModelSelection | null {
  return guarded("may", "room-usage-selection", `could not read the room run of thread ${threadId} for its usage row`, null, (spine) => spine.roomTurns.liveSelection(threadId, botId));
}

/** The longest an orderly stop waits for work copies being read. */
const STOP_READINGS_MS = 5_000;

/** Before the spine stops: lets the readings under way finish, for a few
 * seconds. One that does not is owed, and done at the next start. */
export async function routingSpineIdle(): Promise<void> {
  if (!current) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([current.gitKind.idle(), new Promise<void>((resolve) => { timer = setTimeout(resolve, STOP_READINGS_MS); })]);
  clearTimeout(timer);
}

export function stopRoutingSpine(): void {
  const spine = current;
  current = null;
  routesBot = () => true;
  activeReviewCheckouts = null;
  setCliWorkspaceEnv(null);
  if (spine) noteRoutingFactsChanged();
  recordSpineStopped();
  allowanceReader?.stop();
  allowanceReader = null;
  const store = currentStore();
  if (spine && store) leaveStore(store);
}

function createSpine(hdb: Hdb, runs: RunStore, queue: RunQueue, chains: ReviewChains, processes: ProcessStore, boot: BootReport, pool: PoolStore, roles: RoleStore, routeDecisions: RouteDecisionStore, delegations: Delegations, quota: QuotaLedger, modelChanges: ModelChangeLedger, timers: TimerService, outbox: Outbox, roomTurns: RoomTurns, roomThreads: RoomThreads, roomAsks: RoomAsks, roomDiscussions: RoomDiscussions, sessionModels: SessionModels, knowledge: KnowledgeStore | null,
  workspaceLeases: Pick<RoutingSpine, "workspaces" | "projects" | "leases" | "gitKind" | "janitor" | "workspaceRoot" | "legacyWorkspaceRoot" | "blobs" | "checks" | "commandTries" | "sandbox" | "checkStates" | "onLeaseGranted">, identifyRun?: IdentifyRun): RoutingSpine {
  // The latest session answer per bot and thread, so a turn with no run
  // (an owner's chat) still books the model it ran on. In memory only: a
  // restarted server learns it again from the next session.started.
  const sessions = new Map<string, ActualModel>();
  const key = (threadId: string, botId: string | undefined) => `${botId ?? ""}\u0000${threadId}`;
  const roomThreadRuns = createRoomThreadRuns(hdb.db);
  return {
    hdb,
    runs,
    queue,
    chains,
    processes,
    boot,
    pool,
    roles,
    routeDecisions,
    inUse: createInUse(),
    delegations,
    quota,
    headroom: routerHeadroom(quota, () => roles.leadAccounts()),
    modelChanges,
    timers,
    outbox,
    leadTurns: createLeadTurns({ roles, quota, modelChanges, switchBack: {
      at: (until) => void timers.schedule("lead_switch_back", LEAD_TURN_SCOPE_ID, until),
      cancel: () => void timers.cancel("lead_switch_back", LEAD_TURN_SCOPE_ID),
    } }),
    roomTurns,
    roomThreads,
    roomThreadRuns,
    roomAsks,
    roomDiscussions,
    sessionModels,
    enforcement: createEnforcementStore(hdb.db),
    authChecks: createAuthCheckStore(hdb.db, { written: noteRoutingFactsChanged }),
    knowledge,
    ...workspaceLeases,
    onSessionStarted(event) {
      const actual = actualModelOf(event);
      sessions.set(key(event.threadId, event.botId), actual);
      const run = event.botId ? runs.liveRunFor(event.threadId, event.botId) : null;
      if (!run) return null;
      return inTransaction(hdb.db, () => {
        if (event.engineRef) runs.segments.noteEngineRef(run.id, event.engineRef);
        const reported = actual.actualSource === "engine_reported" ? actual.actualModel : null;
        return runs.recordActual(run.id, actual, identifyRun?.({ instanceId: run.requested.instanceId, requested: run.requested.model, reported }));
      });
    },
    onToolCall(threadId, botId, facts) {
      const run = runs.liveRunFor(threadId, botId);
      if (!run) return;
      try {
        runs.segments.noteToolCall(run.id, writtenFilesOf(facts));
      } catch (error) {
        // The count is now too low: say so on the segment, so crash recovery
        // never reruns this turn as one without calls (P2-11). The count's
        // own error is the one reported; a second failure here is added to it.
        try {
          runs.segments.markToolCallsUnsure(run.id);
        } catch (marking) {
          throw new Error(`${error instanceof Error ? error.message : String(error)}; the segment could not be marked unsure either: ${marking instanceof Error ? marking.message : String(marking)}`, { cause: error });
        }
        throw error;
      }
    },
    forgetRoom(groupId, threadIds) {
      inTransaction(hdb.db, () => {
        const threads = new Set([...threadIds, ...roomThreads.forRoom(groupId).map((record) => record.threadId)]);
        for (const threadId of threads) {
          roomDiscussions.forget(threadId);
          roomThreadRuns.forget(threadId);
          roomThreads.forget(threadId);
        }
      });
    },
    usageFields(threadId, botId) {
      const run = botId ? runs.liveRunFor(threadId, botId) : null;
      if (run) {
        const segment = runs.segments.open(run.id);
        return { runId: run.id, ...(segment ? { segmentId: segment.id } : {}), actualModel: run.actualModel, actualSource: run.actualSource };
      }
      const session = sessions.get(key(threadId, botId));
      return session ? { ...session } : null;
    },
  };
}
