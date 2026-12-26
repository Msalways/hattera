// `integrate` (C8, rnd/code-workspace.md): Hattera itself, not a model,
// combines a lead's finished slices in an integration workspace. Before
// this existed a lead merged slice branches by hand in its own folder and
// ran the tests there, all in its expensive context.
//
// One call is one merge job, with its own id, holding the integration
// workspace's lease (the merge lock, P2-20; holder `merge:<job id>`, 0079).
// Entries go in the lead's order, and the first one that does not merge
// stops the rest (they are "not tried"):
// - The run must be one the lead asked for, a finished delegation whose
//   result is done (or done_unverified: a worker with no submit_result whose
//   commits passed Hattera's checks, C12), in a slice workspace of the same
//   project and component.
// - The verified SHA rule: the slice is committed (nothing uncommitted) and
//   its head is the head its result was stamped with (P2-20); a slice that
//   moved after its result is refused, never merged as it is now.
// - The review gate (C13, review-chain.ts): a run whose required review is
//   pending, blocked or unreviewed is refused, naming the review state and
//   the review run, unless its review was accepted (`accept_review`, the
//   lead's override below high risk, D5, recorded before the merge).
// - `merge --no-ff` of that exact commit with the component's identity. A
//   conflict records the paths and aborts (the integration branch never
//   holds a conflict marker). After a clean merge the component's checks
//   run in the integration workspace; a failure moves the branch back to
//   its previous head (`reset --keep`, never --hard).
// - A merge whose checks show that the work changed the checks it started
//   with, and not that it passes them, is kept for its run and taken back in
//   the same way, unless an independent review of it passed or the owner
//   accepted it: it is refused as one whose result had said so.
// Slice workspaces go queued-for-merge, merging, merged, or back to the
// state they had with the reason. The integration workspace's head is kept
// at the last checked head, which is what the boot recovery goes back to.
// A merge into a component with no check commands is unchecked; the first
// one tells the owner, once per component (`no_checks`), since the lead
// would otherwise run the tests itself and have a verifier run them again.
// Only gates check a merge (checks.ts): commands that never passed on the
// default branch leave it unchecked too, and the notice says that instead.
// A command that takes the changed files gets what the merge brought in; if
// that leaves every command nothing to run on, the merge is unchecked for
// that reason, which is nobody's setup to fix and gives no notice.
import type { CheckRounds } from "./check-rounds.ts";
import { ulid } from "../hdb/ulid.ts";
import type { DelegatedResult } from "../routing/delegate.ts";
import type { Run, RunStore } from "../routing/runs.ts";
import { unsettledOwnChecks, type CheckRoundState, type CheckState } from "../../shared/check-state.ts";
import { changedMeanwhile, heldText, readEveryFile, readWorkCopy, withReview, type WorkCopy } from "./check-gate.ts";
import { checkStateText, checkStateWords, noGate, namedFiles, noGateText, noVerdictText, roundState } from "./check-state.ts";
import { CHECKS_TEXT_LIMIT, blocks, checksText, type Checks } from "./checks.ts";
import { GIT_WORKTREE_KIND, HATTERA_INTEGRATION_PREFIX, newAside, type Aside, type GitKind } from "./git-kind.ts";
import type { NoticeOwner } from "./notices.ts";
import type { ProjectStore } from "./projects.ts";
import type { RunLeases } from "./run-leases.ts";
import { WorkspaceError, type Workspace, type WorkspaceState, type WorkspaceStore } from "./workspaces.ts";

/** Runs one integrate call merges at most. */
export const MAX_INTEGRATE_RUNS = 20;
const RUN_ID = /^[\w-]{1,80}$/;
/** Workspaces a merge may use. */
const USABLE: ReadonlySet<WorkspaceState> = new Set(["ready", "active", "idle", "queued-for-merge", "merging", "merged"]);
const IN_A_MERGE: ReadonlySet<WorkspaceState> = new Set(["queued-for-merge", "merging"]);

export interface IntegrateDeps {
  runs: Pick<RunStore, "get" | "independentlyReviewed" | "noteMerged" | "mergeOf"> & {
    /** What a merge's checks showed is kept for its run when the work changed
     * its own checks (needs-you/own-checks.ts reads it). */
    checkRounds?: Pick<CheckRounds, "record">;
  };
  workspaces: WorkspaceStore;
  leases: Pick<RunLeases, "mergeTake" | "mergeRelease">;
  gitKind: Pick<GitKind, "integration" | "head" | "status" | "uncommitted" | "setLeftAside" | "offBranch" | "branchHead" | "contains" | "merge" | "moveBack" | "abortMerge" | "noteWriter">;
  projects: Pick<ProjectStore, "get">;
  checks: Pick<Checks, "run">;
  /** The owner's workspace notices (notices.ts). */
  notices?: NoticeOwner;
  /** Why the run is kept out of a merge now, or null (C13): its review, or
   * its own checks. Asked again when a merge shows that its work changed
   * them. */
  reviewRefusal?(run: Run): string | null;
}

export interface IntegrateAsk {
  /** Delegated run ids, in merge order. */
  runs: string[];
  /** The integration workspace to merge into. */
  workspaceId?: string;
  /** The lead's override of a run's required review (D5): per run, with a
   * reason, below high risk only (normal, or a sampled low-risk review). */
  acceptReview?: { runId: string; reason: string }[];
}

/** How a merge was checked, in the check state's words: with the commands,
 * the commit and the files not covered, and without. */
export interface CheckWords {
  full: string;
  brief: string;
}

export type EntryOutcome =
  | { runId: string; outcome: "merged"; branch: string | null; head: string; checked: boolean; already: boolean;
    /** How the merge was checked; missing when nothing was merged now. */
    check?: CheckWords }
  | { runId: string; outcome: "conflict"; branch: string | null; paths: string[] }
  | { runId: string; outcome: "failed-integration"; branch: string | null; check: CheckWords; output: string;
    /** Why the merge could not be taken back: the branch may still hold it. */
    stuck?: string }
  | { runId: string; outcome: "refused"; reason: string }
  | { runId: string; outcome: "not-tried" };

export interface IntegrateResult {
  jobId: string;
  workspaceId: string;
  branch: string;
  /** The integration branch before and after this call. */
  before: string;
  head: string;
  entries: EntryOutcome[];
  /** What was set aside on the way, and where. */
  aside?: string;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** integrate's body (camelCase): the runs and an optional workspace, and
 * nothing else. */
export function parseIntegrate(body: unknown): Parsed<IntegrateAsk> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "send a JSON object" };
  const raw = body as Record<string, unknown>;
  const unknown = Object.keys(raw).filter((key) => key !== "runs" && key !== "workspaceId" && key !== "acceptReview");
  if (unknown.length) return { ok: false, error: `integrate takes runs, workspace_id and accept_review only (not ${unknown.join(", ")})` };
  const runs = raw.runs;
  if (!Array.isArray(runs) || runs.length === 0 || runs.length > MAX_INTEGRATE_RUNS || runs.some((id) => typeof id !== "string" || !RUN_ID.test(id.trim()))) {
    return { ok: false, error: `runs is a list of 1 to ${MAX_INTEGRATE_RUNS} run ids, in the order to merge` };
  }
  const ids = runs.map((id: string) => id.trim());
  if (new Set(ids).size !== ids.length) return { ok: false, error: "runs names each run once" };
  if (raw.workspaceId !== undefined && (typeof raw.workspaceId !== "string" || !raw.workspaceId.trim())) return { ok: false, error: "workspace_id is a workspace id" };
  const accepts = raw.acceptReview === undefined ? [] : Array.isArray(raw.acceptReview) ? raw.acceptReview : [raw.acceptReview];
  const acceptReview: { runId: string; reason: string }[] = [];
  for (const item of accepts as unknown[]) {
    const accept = (item && typeof item === "object" && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
    const runId = typeof accept.runId === "string" ? accept.runId.trim() : "";
    const reason = typeof accept.reason === "string" ? accept.reason.trim() : "";
    if (!RUN_ID.test(runId) || !reason || reason.length > 500 || /[\r\n]/.test(reason)) {
      return { ok: false, error: "accept_review is {run_id, reason} (or a list of them): the run whose review you accept, and one line of at most 500 characters saying why" };
    }
    if (acceptReview.some((earlier) => earlier.runId === runId)) return { ok: false, error: `accept_review names run ${runId} twice` };
    acceptReview.push({ runId, reason });
  }
  return { ok: true, value: { runs: ids, ...(typeof raw.workspaceId === "string" ? { workspaceId: raw.workspaceId.trim() } : {}), ...(acceptReview.length ? { acceptReview } : {}) } };
}

/** The branch Hattera makes for a task's slices when the component has no
 * integration branch: one per root run, so every integrate call of one
 * task finds the same place. */
export function integrationBranchFor(rootRunId: string): string {
  return `${HATTERA_INTEGRATION_PREFIX}${rootRunId.toLowerCase()}`;
}

const stampOf = (run: Run) => (run.result as DelegatedResult | null | undefined)?.workspace ?? null;
const short = (sha: string) => sha.slice(0, 12);
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Why the run cannot be merged before git is asked anything, or null. */
function runRefusal(run: Run | null, runId: string, mine: ReadonlySet<string>): string | null {
  // A run the lead did not ask for reads as missing, as in get_run.
  if (!run || !mine.has(run.id)) return `there is no run ${runId} among the runs you asked for`;
  if (run.kind !== "delegation") return `run ${runId} is a ${run.kind} run, not a delegated slice`;
  if (run.status !== "succeeded") return `run ${runId} is ${run.status}; only a finished run whose result is done is merged`;
  const result = run.result as DelegatedResult | null | undefined;
  if (result?.status !== "done" && result?.status !== "done_unverified") return `run ${runId}'s result is ${result?.status ?? "missing"}, not done`;
  if (!run.workspaceId) return `run ${runId} worked in no workspace (it was not isolated); delegate slices with a slice workspace`;
  if (!stampOf(run)) return `run ${runId}'s result carries no workspace head to verify`;
  return null;
}

/** The workspace to merge into: the one asked for, else the component's
 * integration branch, else Hattera's branch for this task. */
async function targetOf(deps: IntegrateDeps, ask: IntegrateAsk, slice: Workspace, first: Run, mine: readonly Run[]): Promise<Workspace> {
  const { projectId, componentId } = slice;
  if (!ask.workspaceId) {
    const component = deps.projects.get(projectId)?.components.find((found) => found.componentId === componentId);
    if (!component) throw new WorkspaceError(404, `project ${projectId} has no component ${componentId}`);
    return component.integrationBranch
      ? deps.gitKind.integration(projectId, componentId)
      : deps.gitKind.integration(projectId, componentId, { branch: integrationBranchFor(first.rootRunId) });
  }
  const target = deps.workspaces.get(ask.workspaceId);
  if (!target || target.purpose !== "integration" || target.kind !== GIT_WORKTREE_KIND) throw new WorkspaceError(404, `there is no integration workspace ${ask.workspaceId}`);
  if (target.projectId !== projectId || target.componentId !== componentId) {
    throw new WorkspaceError(409, `integration workspace ${ask.workspaceId} is in ${target.projectId}/${target.componentId}, not ${projectId}/${componentId} where the slices are`);
  }
  // Yours: the component's own integration branch, the branch of one of
  // your tasks, or a workspace one of your runs worked in.
  const ownerSet = deps.projects.get(projectId)?.components.find((found) => found.componentId === componentId)?.integrationBranch ?? null;
  const yours = target.branch === ownerSet || mine.some((run) => run.workspaceId === target.id || target.branch === integrationBranchFor(run.rootRunId));
  if (!yours) throw new WorkspaceError(404, `there is no integration workspace ${ask.workspaceId} among your tasks'`);
  return target;
}

interface MergeCheck {
  /** The merge may stay. */
  stands: boolean;
  /** A command ran on the merge and passed. */
  passed: boolean;
  check: CheckWords;
  /** What the check words say, when the commands ran. */
  state?: CheckState;
  /** The commands' output, when one stood in the way. */
  output: string;
  /** The checks ran, on a worktree that held the merge and nothing else. */
  ran: boolean;
}

const sameWords = (text: string): CheckWords => ({ full: text, brief: text });
const wordsOf = (state: CheckState): CheckWords => ({ full: checkStateText(state), brief: checkStateWords(state) });

/** Runs the component's gates on the merge at `head`, which came on top of
 * `from`. As for a "done" (check-gate.ts), they speak for that commit only
 * when the worktree holds it and nothing else, before them and after: the
 * next entry would otherwise be checked on what these left. The worktree must
 * also be on the integration branch, not only at its commit. */
async function checkMerge(deps: IntegrateDeps, workspaceId: string, from: string, head: string): Promise<MergeCheck> {
  const unread = (when: string, error: unknown, output: string, ran: boolean): MergeCheck =>
    ({ stands: false, passed: false, check: sameWords(noVerdictText(`${when} the checks ran, the integration worktree could not be read: ${message(error)}`)), output, ran });
  let before: WorkCopy;
  let off: string | null;
  try {
    before = await readWorkCopy(deps.gitKind, workspaceId);
    off = await deps.gitKind.offBranch(workspaceId);
  } catch (error) {
    return unread("before", error, "", false);
  }
  const unfit = off ?? (before.head !== head ? `the integration worktree is at ${short(before.head)}, not at the merge ${short(head)}` : heldText(before));
  if (unfit !== null) return { stands: false, passed: false, check: sameWords(noVerdictText(`before the checks ran, ${unfit}`)), output: "", ran: false };
  let state: CheckState;
  let output = "";
  let stands = false;
  try {
    const results = await deps.checks.run({ workspaceId, runId: null, held: before, changed: { from, to: head } });
    state = roundState(head, results);
    stands = !results.some(blocks);
    if (!stands) output = checksText(results, CHECKS_TEXT_LIMIT / 2);
  } catch (error) {
    state = { kind: "could_not_run", sha: head, reason: message(error), commands: [] };
  }
  let after: WorkCopy;
  try {
    // What ties the checks to the merge, as in the gate.
    after = await readEveryFile(deps.gitKind, workspaceId);
    off = await deps.gitKind.offBranch(workspaceId);
  } catch (error) {
    return unread("after", error, output, true);
  }
  const left = off !== null ? `after the project's checks ran, ${off}` : changedMeanwhile(before, after);
  const words = wordsOf(state);
  if (left !== null) {
    const why = `${left}. Change the command, or have what it leaves ignored in a committed .gitignore`;
    return { stands: false, passed: false, check: stands ? sameWords(noVerdictText(why)) : { full: `${words.full}. Also, ${why}`, brief: words.brief }, output, ran: true };
  }
  return { stands, passed: state.kind === "passed", check: words, state, output, ran: true };
}

/** Takes the merge at `head` back to `good`, where the worktree was proven
 * clean; why it could not, or null. What the checks left is set aside on the
 * way, never deleted: first at the merge, so nothing stands in the way of
 * going back, and again at `good`, whose ignore rules may show what the
 * merge's own hid. With no checks run, what is there at the merge may be
 * older than it (a file its .gitignore no longer covers), so only `good` is
 * asked. `failures` gets what kept something from being set aside, as it
 * stands at the end: a second pass that cleared the rest leaves none. */
async function takeBack(deps: IntegrateDeps, workspaceId: string, good: string, head: string, ran: boolean, aside: Aside, failures: string[]): Promise<string | null> {
  const setAside = async (expected: string) => {
    failures.length = 0;
    try {
      await deps.gitKind.setLeftAside(workspaceId, expected, aside);
    } catch (error) {
      failures.push(message(error));
    }
  };
  if (ran) await setAside(head);
  try {
    await deps.gitKind.moveBack(workspaceId, good, aside);
  } catch (error) {
    return message(error);
  }
  await setAside(good);
  return null;
}

/** What a job set aside and where, in words; "" when nothing was. */
function asideText(aside: Aside, failures: readonly string[]): string {
  return [
    ...(aside.folder === null ? [] : [`${aside.files.length} file(s) were set aside in ${aside.folder}`]),
    ...aside.refs.map((ref) => `a commit the checks made is kept at ${ref}`),
    ...(aside.rest.length ? [`still in the worktree: ${namedFiles(aside.rest)}`] : []),
    ...[...new Set(failures)].map((failure) => `not everything could be set aside: ${failure}`),
  ].join("; ");
}

/** Tells the owner what a merge job left them to look at. Files may be
 * theirs: Hattera cannot tell who wrote one there. A notice that cannot be
 * written is logged, and changes nothing about the merge. */
function tellOwner(deps: Pick<IntegrateDeps, "notices"> & { projects?: IntegrateDeps["projects"] }, target: Pick<Workspace, "id" | "branch" | "projectId">, jobId: string, about: { stuck: string | null; good: string; aside: string }): void {
  const tell = (key: string, topic: "merge_stuck" | "leftovers", text: (project: string) => string) => {
    try {
      deps.notices?.(key, { topic, workspaceId: target.id, message: text(deps.projects?.get(target.projectId)?.name ?? target.projectId) });
    } catch (error) {
      console.error(`[integrate] the owner could not be told (${topic}, workspace ${target.id}, job ${jobId}): ${message(error)}`);
    }
  };
  if (about.stuck !== null) {
    tell(`merge_stuck:${jobId}`, "merge_stuck", (project) =>
      `${project}: a merge into ${target.branch} could not be taken back: ${about.stuck}. Nothing more is merged there until you put it right.${about.good ? ` It was last checked at ${short(about.good)}.` : ""}`);
  }
  if (about.aside) tell(`leftovers:${jobId}`, "leftovers", (project) => `${project}, ${target.branch}: ${about.aside}.`);
}

/** Merges the runs' slices into the integration workspace, in order. `mine`
 * is every run the caller asked for (RunStore.askedBy). */
export async function integrate(deps: IntegrateDeps, ask: IntegrateAsk, mine: readonly Run[]): Promise<IntegrateResult> {
  const mineIds = new Set(mine.map((run) => run.id));
  const runs = ask.runs.map((id) => deps.runs.get(id));
  // The slices that can be placed: the caller's runs with a workspace.
  const placed = runs.flatMap((run) => (run && mineIds.has(run.id) && run.workspaceId ? [{ run, workspace: deps.workspaces.get(run.workspaceId) }] : []))
    .filter((entry): entry is { run: Run; workspace: Workspace } => entry.workspace !== null);
  const first = placed[0];
  if (!first) throw new WorkspaceError(409, "none of these runs is one of yours that worked in a workspace; integrate merges the slice workspaces of your delegated runs");
  const elsewhere = placed.find((entry) => entry.workspace.projectId !== first.workspace.projectId || entry.workspace.componentId !== first.workspace.componentId);
  if (elsewhere) {
    throw new WorkspaceError(400, `the runs must be of one project and component: run ${first.run.id} is in ${first.workspace.projectId}/${first.workspace.componentId}, run ${elsewhere.run.id} in ${elsewhere.workspace.projectId}/${elsewhere.workspace.componentId}`);
  }
  const target = await targetOf(deps, ask, first.workspace, first.run, mine);
  if (!USABLE.has(target.state)) throw new WorkspaceError(409, `integration workspace ${target.id} is ${target.state}${target.stateReason ? ` (${target.stateReason})` : ""}`);
  const branch = target.branch!;
  const jobId = ulid();
  const taken = deps.leases.mergeTake(target.id, jobId, `integrate ${ask.runs.length} slice(s)`);
  if (!taken.granted) {
    const who = taken.heldBy === null ? "a run next in line" : taken.heldBy.startsWith("run:") ? `run ${taken.heldBy.slice(4)}` : taken.heldBy === "owner" ? "the owner" : "another merge";
    throw new WorkspaceError(409, `integration workspace ${target.id} (${branch}) is held by ${who}${taken.waiting ? `, with ${taken.waiting} run(s) waiting` : ""}; nothing was merged. Integrate again once it is free.`);
  }
  // Slices this job puts in the queue, with the state each goes back to.
  const restore = new Map<string, WorkspaceState>();
  const putBack = (workspaceId: string, reason: string) => {
    const state = restore.get(workspaceId);
    if (state === undefined) return;
    deps.workspaces.setState(workspaceId, state, reason);
    restore.delete(workspaceId);
  };
  let good = "";
  let before = "";
  const entries: EntryOutcome[] = [];
  // A merge stood with no command in use to check it.
  let unchecked = false;
  // Where the branch is when a merge could not be taken back.
  let held: string | null = null;
  // Why, then.
  let stuck: string | null = null;
  // What the job set aside, and what it failed to.
  const aside = newAside();
  const failures: string[] = [];
  try {
    // What is there already is not this merge's. One that fails stays owed.
    await deps.gitKind.noteWriter(target.id).catch(() => undefined);
    const off = await deps.gitKind.offBranch(target.id);
    if (off !== null) throw new WorkspaceError(409, `integration workspace ${target.id}: ${off}; nothing was merged. Whoever switched it puts it back on its branch first.`);
    const state = await deps.gitKind.status(target.id);
    if (state.merging) throw new WorkspaceError(409, `integration workspace ${target.id} (${branch}) has a merge stopped half way; nothing was merged. The owner finishes or aborts it first.`);
    if (state.paths.length) throw new WorkspaceError(409, `integration workspace ${target.id} (${branch}) has ${state.paths.length} uncommitted change(s) (${state.paths.slice(0, 5).join(", ")}); nothing was merged. Whoever wrote there commits or discards them first.`);
    good = await deps.gitKind.head(target.id);
    before = good;
    deps.workspaces.setHead(target.id, good);
    // Queued in one synchronous pass: a second integrate call sees them as
    // taken and refuses them.
    const queued = new Set<string>();
    for (const run of runs) {
      const workspace = run && mineIds.has(run.id) && run.workspaceId ? deps.workspaces.get(run.workspaceId) : null;
      if (!workspace || workspace.purpose !== "slice" || !USABLE.has(workspace.state) || IN_A_MERGE.has(workspace.state) || restore.has(workspace.id)) continue;
      restore.set(workspace.id, workspace.state);
      queued.add(run!.id);
      deps.workspaces.setState(workspace.id, "queued-for-merge", `integrate into ${branch}`);
    }
    let stopped = false;
    for (const [index, runId] of ask.runs.entries()) {
      const run = runs[index]!;
      if (stopped) {
        entries.push({ runId, outcome: "not-tried" });
        if (run?.workspaceId) putBack(run.workspaceId, `not merged: an earlier entry stopped the merge into ${branch}`);
        continue;
      }
      const refuseOnly = (reason: string) => {
        entries.push({ runId, outcome: "refused", reason });
        if (run?.workspaceId && queued.has(runId)) putBack(run.workspaceId, `not merged into ${branch}: ${reason}`);
      };
      const refuse = (reason: string) => {
        refuseOnly(reason);
        stopped = true;
      };
      // A mark from before merges were recorded was read off the work copy,
      // which a later run may have used again.
      const marked = run && mineIds.has(run.id) ? deps.runs.mergeOf(run.id) : null;
      const markedAt = marked?.into === null ? stampOf(run!)?.headSha : undefined;
      if (markedAt && !(await deps.gitKind.contains(target.id, markedAt).catch(() => true))) deps.runs.noteMerged(run!.id, null);
      const early = runRefusal(run, runId, mineIds) ?? (run ? deps.reviewRefusal?.(run) ?? null : null);
      if (early) {
        refuse(early);
        continue;
      }
      const slice = deps.workspaces.get(run!.workspaceId!)!;
      const stamp = stampOf(run!)!;
      if (slice.purpose !== "slice" || slice.kind !== GIT_WORKTREE_KIND) {
        refuse(`run ${runId} worked in a ${slice.purpose} workspace; integrate merges slice workspaces`);
        continue;
      }
      if (slice.projectId !== target.projectId || slice.componentId !== target.componentId) {
        refuse(`run ${runId}'s slice is in ${slice.projectId}/${slice.componentId}, not ${target.projectId}/${target.componentId}`);
        continue;
      }
      if (!queued.has(runId)) {
        refuse(IN_A_MERGE.has(slice.state) ? `run ${runId}'s slice is already being merged by another integrate call` : `run ${runId}'s slice workspace is ${slice.state}${slice.stateReason ? ` (${slice.stateReason})` : ""}`);
        continue;
      }
      const writer = deps.workspaces.lease(slice.id)?.holder;
      if (writer) {
        refuse(`run ${runId}'s slice is being written (${writer} holds it); integrate it once that writer is done`);
        continue;
      }
      let sliceState: Awaited<ReturnType<typeof deps.gitKind.status>>;
      let head: string;
      try {
        sliceState = await deps.gitKind.status(slice.id);
        head = await deps.gitKind.head(slice.id);
      } catch (error) {
        // Its own work copy cannot be read; nothing is wrong with the
        // integration one, so the runs after it go on.
        refuseOnly(`run ${runId}'s slice could not be read: ${message(error)}`);
        continue;
      }
      if (sliceState.merging || sliceState.paths.length) {
        refuse(`run ${runId}'s slice has uncommitted changes (${sliceState.paths.slice(0, 5).join(", ") || "a merge stopped half way"}): the slice must commit its work and submit its result again`);
        continue;
      }
      if (head !== stamp.headSha) {
        refuse(`run ${runId}'s slice moved after its result: it is at ${short(head)}, its result was stamped at ${short(stamp.headSha)}; only the verified commit is merged, so it needs a fresh result`);
        continue;
      }
      deps.workspaces.setState(slice.id, "merging", `into ${branch}`);
      if (await deps.gitKind.contains(target.id, head)) {
        entries.push({ runId, outcome: "merged", branch: slice.branch, head: good, checked: false, already: true });
        deps.runs.noteMerged(runId, target.id);
        restore.delete(slice.id);
        deps.workspaces.setState(slice.id, "merged", `already in ${branch} at ${short(good)}`);
        continue;
      }
      const merged = await deps.gitKind.merge(target.id, head, `Merge ${slice.branch ?? slice.id} (run ${runId}) into ${branch}`, aside);
      if (!merged.merged) {
        if (merged.conflicts.length) {
          entries.push({ runId, outcome: "conflict", branch: slice.branch, paths: merged.conflicts });
          putBack(slice.id, `conflict merging into ${branch}: ${merged.conflicts.slice(0, 10).join(", ")}`);
          stopped = true;
        } else refuse(`git refused to merge run ${runId}'s slice: ${merged.reason}`);
        continue;
      }
      const noCommand = noGate(commandsOf(deps, target));
      if (noCommand !== null) unchecked = true;
      const found: MergeCheck = noCommand === null ? await checkMerge(deps, target.id, good, merged.head)
        : { stands: true, passed: false, check: sameWords(`unchecked: ${noGateText(noCommand, "check")}`), output: "", ran: false };
      const shown = withReview(found.state ?? null, deps.runs.independentlyReviewed(run!));
      const checked: MergeCheck = shown && shown !== found.state ? { ...found, check: wordsOf(shown) } : found;
      // Kept first: what the merge showed is what the gate now reads.
      const changed = unsettledOwnChecks(checked.state) !== null && checked.state!.kind !== "passed" && "sha" in checked.state! && checked.state!.sha !== null;
      if (changed) deps.runs.checkRounds?.record(runId, target.id, checked.state as CheckRoundState & { sha: string });
      const hold = checked.stands && changed ? deps.reviewRefusal?.(run!) ?? null : null;
      if (!checked.stands || hold !== null) {
        stuck = await takeBack(deps, target.id, good, merged.head, checked.ran, aside, failures);
        if (stuck !== null) {
          // Not put right by guessing: no run is given it until the owner has.
          deps.workspaces.setState(target.id, "failed", `the merge of run ${runId} could not be taken back: ${stuck}. ${branch} was last checked at ${short(good)}`);
          held = await deps.gitKind.branchHead(target.id).catch(() => null);
        }
        if (hold !== null && stuck === null) entries.push({ runId, outcome: "refused", reason: `merged cleanly, then taken back: ${hold}` });
        else entries.push({ runId, outcome: "failed-integration", branch: slice.branch, check: checked.check, output: checked.output, ...(stuck !== null ? { stuck } : {}) });
        const also = asideText(aside, failures);
        putBack(slice.id, `${hold === null ? "failed-integration" : "held"} in ${branch}: ${stuck === null ? "the merge was taken back" : `the merge could not be taken back: ${stuck}`}; check state: ${checked.check.brief}${also ? `; ${also}` : ""}`);
        stopped = true;
        continue;
      }
      good = merged.head;
      deps.workspaces.setHead(target.id, good);
      entries.push({ runId, outcome: "merged", branch: slice.branch, head: good, checked: checked.passed, already: false, check: checked.check });
      deps.runs.noteMerged(runId, target.id);
      restore.delete(slice.id);
      deps.workspaces.setState(slice.id, "merged", `into ${branch} at ${short(good)}; check state: ${checked.check.brief}`);
    }
  } catch (error) {
    // Something unexpected: put the worktree back at the last checked head
    // before the lock goes; if even that fails, nobody may use it, and
    // nobody is told that nothing was merged.
    if (good) {
      try {
        await deps.gitKind.abortMerge(target.id, aside);
        await deps.gitKind.moveBack(target.id, good, aside);
      } catch (undo) {
        stuck = message(undo);
        deps.workspaces.setState(target.id, "failed", `a merge failed (${message(error)}) and could not be undone: ${stuck}. ${branch} was last checked at ${short(good)}`);
      }
    }
    const undone = stuck === null ? "" : `. It could not be undone either: ${stuck}. ${branch} may hold it, and workspace ${target.id} is marked failed until the owner puts it right`;
    for (const workspaceId of restore.keys()) putBack(workspaceId, `${stuck === null ? "not merged: " : ""}the merge into ${branch} failed: ${message(error)}${undone}`);
    const also = asideText(aside, failures);
    if (undone || also) throw new WorkspaceError(error instanceof WorkspaceError ? error.status : 409, `${message(error)}${undone}${also ? `. ${also}` : ""}`);
    throw error;
  } finally {
    const also = asideText(aside, failures);
    deps.leases.mergeRelease(target.id, jobId, `merged ${entries.filter((entry) => entry.outcome === "merged").length} of ${ask.runs.length}${also ? `; ${also}` : ""}`);
    tellOwner(deps, target, jobId, { stuck, good, aside: also });
  }
  if (unchecked) noticeNoChecks(deps, target);
  const also = asideText(aside, failures);
  return { jobId, workspaceId: target.id, branch, before, head: held ?? good, entries, ...(also ? { aside: also } : {}) };
}

/** The key of a component's `no_checks` notice: one per component, so a
 * second unchecked merge, or the next task's, tells the owner nothing new. */
export const noChecksKey = (projectId: string, componentId: string) => `no_checks:${projectId}:${componentId}`;

const commandsOf = (deps: IntegrateDeps, target: Workspace) =>
  deps.projects.get(target.projectId)?.components.find((component) => component.componentId === target.componentId)?.commands ?? [];

function noticeNoChecks(deps: IntegrateDeps, target: Workspace): void {
  const why = noGate(commandsOf(deps, target));
  if (why === null) return; // One came into use since the merge.
  const name = deps.projects.get(target.projectId)?.name ?? target.projectId;
  const project = (deps.projects.get(target.projectId)?.components.length ?? 1) > 1 ? `${name} (${target.componentId})` : name;
  deps.notices?.(noChecksKey(target.projectId, target.componentId), {
    topic: "no_checks", workspaceId: null,
    message: `${project} has ${noGateText(why, "check")}, so Hattera merged without checking. ${why === "none" ? "Add one" : "Try them"} in Settings, Projects.`,
  });
}

/** What the lead reads: one line per entry and where the branch stands,
 * under CHECKS_TEXT_LIMIT. */
export function integrateText(result: IntegrateResult, limit = CHECKS_TEXT_LIMIT): string {
  const full = integrateLines(result, limit, "full");
  // Too many merges to name every command: the short words, never a cut end
  // (it holds what to do next).
  return full.length <= limit ? full : integrateLines(result, limit, "brief").slice(0, limit);
}

function integrateLines(result: IntegrateResult, limit: number, words: keyof CheckWords): string {
  const merged = result.entries.filter((entry) => entry.outcome === "merged").length;
  const lines = [`integrate into ${result.branch} [workspace ${result.workspaceId}]: ${merged} of ${result.entries.length} merged; head ${short(result.head)}${result.before && result.before !== result.head ? ` (was ${short(result.before)})` : ""}`];
  let failedChecks = "";
  for (const [index, entry] of result.entries.entries()) {
    const where = "branch" in entry && entry.branch ? ` (${entry.branch})` : "";
    const line = `${index + 1}. run ${entry.runId}${where}: `;
    if (entry.outcome === "merged") lines.push(`${line}${entry.already ? "already merged" : `merged at ${short(entry.head)}; check state: ${entry.check?.[words]}`}`);
    else if (entry.outcome === "conflict") lines.push(`${line}conflict in ${entry.paths.slice(0, 20).join(", ")}${entry.paths.length > 20 ? ` and ${entry.paths.length - 20} more` : ""}; aborted, the branch stays at ${short(result.head)}`);
    else if (entry.outcome === "failed-integration") {
      lines.push(`${line}failed-integration: merged cleanly, ${entry.stuck === undefined ? "then taken back" : `and could NOT be taken back: ${entry.stuck}`}; check state: ${entry.check[words]}`);
      failedChecks = entry.output;
    } else if (entry.outcome === "refused") lines.push(`${line}refused: ${entry.reason}`);
    else lines.push(`${line}not tried`);
  }
  const stopped = result.entries.some((entry) => entry.outcome === "conflict" || entry.outcome === "failed-integration");
  if (result.aside) lines.push(`Set aside: ${result.aside}.`);
  const stuck = result.entries.some((entry) => entry.outcome === "failed-integration" && entry.stuck !== undefined);
  lines.push(stuck
    ? `Next: tell the owner. Workspace ${result.workspaceId} is marked failed and takes no merge until they have put ${result.branch} right. Do not repair it or merge by hand.`
    : stopped
    ? `Next: delegate a fix to the slice's owner (workspace_id of its slice, based on ${short(result.head)}, or workspace_id ${result.workspaceId} to fix it here), then integrate the rest again. Do not merge by hand.`
    : `Next: delegate a review of ${short(result.head)} (workspace purpose review, sha ${short(result.head)}), or more work in workspace_id ${result.workspaceId}.`);
  let text = lines.join("\n");
  if (failedChecks) {
    const room = limit - text.length - 20;
    if (room > 200) text += `\nchecks:\n${failedChecks.length > room ? `${failedChecks.slice(0, room - 1)}…` : failedChecks}`;
  }
  return text;
}

/** Boot: a merge holder an earlier process left is a merge cut short. Its
 * worktree goes back to the last checked head (an interrupted merge,
 * MERGE_HEAD present, is aborted; a merge commit whose checks never ended is
 * taken back), slices left in the queue go back to ready, and only then is
 * the lease released, so nobody writes into a half merge. A worktree that
 * cannot be put back is marked failed (no run is given it) before its lease
 * goes. */
export async function recoverMerges(deps: Pick<IntegrateDeps, "workspaces" | "leases" | "gitKind" | "notices"> & { projects?: IntegrateDeps["projects"] }): Promise<{ workspaceId: string; jobId: string; aborted: boolean; failed: string | null }[]> {
  const report: { workspaceId: string; jobId: string; aborted: boolean; failed: string | null }[] = [];
  for (const { workspaceId, jobId } of deps.workspaces.mergeHolders()) {
    const workspace = deps.workspaces.get(workspaceId);
    let aborted = false;
    let failed: string | null = null;
    const aside = newAside();
    try {
      if (workspace?.kind === GIT_WORKTREE_KIND) {
        // Refused, before anything is touched, on another branch.
        aborted = await deps.gitKind.abortMerge(workspaceId, aside);
        // Also at the right commit: moveBack refuses a worktree on another
        // branch, whose own may still hold the merge.
        if (workspace.headSha) await deps.gitKind.moveBack(workspaceId, workspace.headSha, aside);
      }
    } catch (error) {
      failed = message(error);
      deps.workspaces.setState(workspaceId, "failed", `a merge cut short by a restart could not be undone: ${failed}`);
    }
    const also = asideText(aside, []);
    if (workspace) {
      tellOwner(deps, workspace, jobId, { stuck: failed, good: workspace.headSha ?? "", aside: also });
      for (const slice of deps.workspaces.list({ projectId: workspace.projectId, componentId: workspace.componentId })) {
        if (slice.purpose === "slice" && IN_A_MERGE.has(slice.state)) deps.workspaces.setState(slice.id, "ready", `its merge into ${workspace.branch ?? workspaceId} was cut short by a restart${failed ? ` and could not be undone: ${failed}. The owner puts that branch right first` : "; integrate it again"}`);
      }
    }
    deps.leases.mergeRelease(workspaceId, jobId, failed ? "cleared at boot; the worktree could not be put back and is marked failed" : `cleared at boot: its merge was cut short by a restart${also ? `; ${also}` : ""}`, "reclaimed");
    report.push({ workspaceId, jobId, aborted, failed });
  }
  return report;
}
