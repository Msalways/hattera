// The gate a delegated writing run's "done" passes (Q53, stage 1 slice 1),
// for both ways a done is taken: the worker's submit_result
// (routing/delegate-internal.ts) and Hattera's own check of a worker that
// cannot call it (routing/unstructured.ts). Then the facts behind each
// result's check state (check-state.ts holds the rules).
//
// A pass belongs to the commit the tests ran on. So the work copy holds
// nothing but that commit, before the tests and after them: no uncommitted
// or untracked file (GitKind.uncommitted, behind the status `integrate`
// reads, so the two agree; index flags and private excludes hide nothing
// from it, and what .gitignore files or the owner's global excludes file
// ignore does not count), no merge stopped half
// way, and the same head. A failure, or a command that could not run, needs only the first
// half: tests that fail on a clean commit failed there, whatever they left.
//
// The reading before the tests is a quick refusal. The one after them is what
// ties them to the commit, so there git reads every file. Neither sees a file
// that was something else only while the tests ran.
import type { DatabaseSync } from "node:sqlite";

import type { CheckRoundState, CheckState, OwnChecks } from "../../shared/check-state.ts";
import type { DelegatedResult } from "../routing/delegate.ts";
import type { Outbox } from "../routing/outbox.ts";
import type { RoleStore } from "../routing/roles.ts";
import type { Run, RunStore } from "../routing/runs.ts";
import { afterCommit } from "../routing/transaction.ts";
import type { CheckRounds } from "./check-rounds.ts";
import { checkState, namedFiles, noGate, ownCheckNames, roundState, type CommandResult } from "./check-state.ts";
import { blocks, passed, type CheckRequest, type Checks, type CheckResult } from "./checks.ts";
import type { GitKind, Uncommitted } from "./git-kind.ts";
import { outboxNotices, type NoticeOwner } from "./notices.ts";
import type { ProjectStore } from "./projects.ts";
import { WorkspaceError, type WorkspaceStore } from "./workspaces.ts";

type GitState = Pick<GitKind, "uncommitted">;

/** What a work copy holds: its head, and what no commit records. */
export type WorkCopy = Uncommitted;

export const readWorkCopy = (gitKind: GitState, workspaceId: string): Promise<WorkCopy> => gitKind.uncommitted(workspaceId);

/** The same, for tying evidence to the commit: every file is read. */
export const readEveryFile = (gitKind: GitState, workspaceId: string): Promise<WorkCopy> => gitKind.uncommitted(workspaceId, { everyFile: true });

const clean = (copy: WorkCopy) => copy.tracked.length === 0 && copy.untracked.length === 0 && !copy.merging;

const WHAT_TO_DO = "Commit the work, restore tracked files you did not mean to change, delete scratch files, and add only generated output to a committed .gitignore. "
  + "git status can leave some of these out: files marked skip-worktree or assume-unchanged, and files ignored only by info/exclude or an excludes file set in this repository, count too";

/** What no commit records in the work copy; null when it holds its commit
 * and nothing else. */
export function heldText(copy: WorkCopy): string | null {
  if (clean(copy)) return null;
  const parts = [
    ...(copy.merging ? ["a merge is stopped half way in the work copy: finish it or abort it"] : []),
    ...(copy.tracked.length ? [`these tracked files in the work copy differ from its commit: ${namedFiles(copy.tracked)}`] : []),
    ...(copy.untracked.length ? [`these files in the work copy are in no commit: ${namedFiles(copy.untracked)}`] : []),
  ];
  return parts.join("; ");
}

/** The same, and what its worker does about it. */
function uncommitted(copy: WorkCopy): string | null {
  const held = heldText(copy);
  return held !== null && (copy.tracked.length || copy.untracked.length) ? `${held}. ${WHAT_TO_DO}` : held;
}

/** Why the tests that ran from `before` to `after` do not speak for one
 * commit, or null when they do. */
export function changedMeanwhile(before: WorkCopy, after: WorkCopy, held: (copy: WorkCopy) => string | null = heldText): string | null {
  if (after.head !== before.head) {
    return `the work copy moved from commit ${before.head.slice(0, 12)} to ${after.head.slice(0, 12)} while the checks ran, so they did not check the commit it is at now`;
  }
  const left = held(after);
  return left === null ? null : `after the project's checks ran, ${left}`;
}

/** Keeps what a full round of test commands showed on the commit the work
 * copy was at, when it speaks for that commit (the file comment). */
function recordRound(rounds: CheckRounds, at: { runId: string; workspaceId: string }, before: WorkCopy, after: WorkCopy, results: readonly CommandResult[]): void {
  const tests = results.filter((result) => result.kind === "test");
  if (tests.length === 0 || !clean(before)) return;
  const state = roundState(before.head, tests);
  const good = state.kind !== "failed" && state.kind !== "could_not_run";
  if (good && changedMeanwhile(before, after) !== null) return;
  rounds.record(at.runId, at.workspaceId, { ...state, sha: before.head });
}

/** The work copy after `results`, with the round kept. When it cannot be
 * read, nothing says which content the tests ran on: a round that would
 * count for them is kept as one that could not run, and this throws why. */
export async function closeRound(deps: Omit<GateDeps, "checks">, at: { runId: string; workspaceId: string }, before: WorkCopy, results: readonly CommandResult[]): Promise<WorkCopy> {
  let after: WorkCopy;
  try {
    after = await readEveryFile(deps.gitKind, at.workspaceId);
  } catch (error) {
    const reason = `after the tests ran, the work copy could not be read: ${errorText(error)}`;
    const tests = results.filter((result) => result.kind === "test");
    if (tests.length > 0 && clean(before)) {
      const state = roundState(before.head, tests);
      const stands = state.kind === "failed" || state.kind === "could_not_run";
      deps.runs.checkRounds.record(at.runId, at.workspaceId, stands ? { ...state, sha: before.head } : { kind: "could_not_run", sha: before.head, reason, commands: [] });
    }
    throw new WorkspaceError(error instanceof WorkspaceError ? error.status : 409, reason);
  }
  recordRound(deps.runs.checkRounds, at, before, after, results);
  return after;
}

/** Runs a run's commands (all kinds, or `kinds`) and, when they could not be
 * run at all, keeps that as the round its test commands got, then throws on.
 * With no test command there was no round to run. */
export async function runCommands(deps: GateDeps, at: { runId: string; workspaceId: string }, before: WorkCopy, kinds?: CheckRequest["kinds"]): Promise<CheckResult[]> {
  try {
    return await deps.checks.run({ workspaceId: at.workspaceId, runId: at.runId, ...(kinds ? { kinds } : {}) });
  } catch (error) {
    if (clean(before) && deps.checks.commandsFor(at.workspaceId, ["test"]).length > 0) {
      deps.runs.checkRounds.record(at.runId, at.workspaceId, { kind: "could_not_run", sha: before.head, reason: errorText(error), commands: [] });
    }
    throw error;
  }
}

export interface GateDeps {
  gitKind: GitState;
  checks: Pick<Checks, "run" | "commandsFor">;
  runs: { checkRounds: CheckRounds };
}

/** What the gate found. `head` is the commit a taken done must be stamped
 * with. */
export type GateOutcome =
  /** The work copy is more than its commit; `why` names the files. */
  | { kind: "not_clean"; why: string }
  /** The tests could not be run at all. */
  | { kind: "could_not_run"; error: unknown; why: string }
  /** The tests ran on `head`. `left`: what they left uncommitted, or that
   * the head moved; only beside a failure, since a pass is then not_clean. */
  | { kind: "ran"; head: string; results: CheckResult[]; left: string | null }
  /** The project has no test command in use. */
  | { kind: "no_commands"; head: string };

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs the project's test commands on the run's committed head, and keeps
 * the round. A work copy that cannot be read throws. */
export async function runGate(deps: GateDeps, at: { runId: string; workspaceId: string }): Promise<GateOutcome> {
  const before = await readWorkCopy(deps.gitKind, at.workspaceId);
  const dirty = uncommitted(before);
  if (dirty !== null) return { kind: "not_clean", why: dirty };
  let results: CheckResult[];
  try {
    if (deps.checks.commandsFor(at.workspaceId, ["test"]).length === 0) {
      // No tests, and so no second reading: this one ties the work to its commit.
      const whole = await readEveryFile(deps.gitKind, at.workspaceId);
      const left = uncommitted(whole);
      return left === null ? { kind: "no_commands", head: whole.head } : { kind: "not_clean", why: left };
    }
    results = await runCommands(deps, at, before, ["test"]);
  } catch (error) {
    return { kind: "could_not_run", error, why: errorText(error) };
  }
  let after: WorkCopy;
  try {
    after = await closeRound(deps, at, before, results);
  } catch (error) {
    return { kind: "could_not_run", error, why: errorText(error) };
  }
  const left = changedMeanwhile(before, after, uncommitted);
  if (left !== null && !results.some(blocks)) return { kind: "not_clean", why: left };
  return { kind: "ran", head: before.head, results, left };
}

/** What the work did to its own checks, from the latest round on `sha`. */
export function ownChecksAt(rounds: Pick<CheckRounds, "latest">, runId: string, sha: string): OwnChecks | null {
  const round = rounds.latest(runId, sha);
  return round !== null && "ownChecks" in round ? round.ownChecks ?? null : null;
}

/** Tells the owner that a run's checks gave no verdict, since its work
 * changed what judges it: once per run, whichever comes first, its result or
 * its merge. Any other state tells nothing here. */
export function noticeOwnChecks(notices: NoticeOwner, about: { runId: string; workspaceId: string | null; project: string }, state: CheckState | null | undefined): void {
  if (state?.kind !== "own_checks_changed") return;
  const { ownChecks } = state;
  const what = ownChecks.unread !== undefined ? `it is not known whether the work of run ${about.runId} changed its own checks (${ownChecks.unread})`
    : `the work of run ${about.runId} changed what judges it: ${namedFiles(ownCheckNames(ownChecks), 5, ownChecks.count)}`;
  notices(`own_checks:${about.runId}`, { topic: "own_checks", workspaceId: about.workspaceId, message: `${about.project}: ${what}. Its checks ran clean, which proves nothing until that change is looked at.` });
}

export interface TellOwnChecksDeps {
  hdb: { db: DatabaseSync };
  runs: Pick<RunStore, "get">;
  outbox: Pick<Outbox, "enqueue" | "deliver">;
  projects: Pick<ProjectStore, "get">;
  workspaces: Pick<WorkspaceStore, "get">;
}

/** Tells the owner when a run's result says its work changed what judges it.
 * Call it in the transaction that keeps the result, so neither is there
 * without the other. */
export function tellOwnChecks(spine: TellOwnChecksDeps, runId: string): void {
  const run = spine.runs.get(runId);
  const workspace = run?.workspaceId ? spine.workspaces.get(run.workspaceId) : null;
  if (!run || !workspace) return;
  const notify = outboxNotices(spine.outbox);
  noticeOwnChecks((key, notice) => {
    const id = notify(key, notice);
    afterCommit(spine.hdb.db, () => void spine.outbox.deliver(id));
    return id;
  }, { runId, workspaceId: workspace.id, project: spine.projects.get(workspace.projectId)?.name ?? workspace.projectId }, (run.result as DelegatedResult | null)?.checkState);
}

/** The gate's commands as a result keeps them: those that ran. */
export const ranChecks = (results: readonly CheckResult[]): NonNullable<DelegatedResult["checks"]> =>
  results.filter((found) => found.outcome !== "not-run")
    .map((found) => ({ kind: found.kind, passed: passed(found), evidenceId: found.evidenceId, sha: found.sha }));

export interface RunCheckStateDeps {
  runs: Pick<RunStore, "project" | "ended"> & { checkRounds: Pick<CheckRounds, "latest"> };
  roles: Pick<RoleStore, "versions">;
  workspaces: Pick<WorkspaceStore, "get">;
  projects: Pick<ProjectStore, "get">;
  /** The registered project whose folder the run's thread works in, or
   * null: what a run given no work copy worked on. */
  folderProject?(botId: string, threadId: string): string | null;
}

/** Reads a run's check state from the stores. */
export interface RunCheckStates {
  /** Whether the run is one whose work is checked: a delegated run that may
   * write, not one in a review checkout. */
  writes(run: Run): boolean;
  /** The state of `result`, now that it is taken (null: the run ended with
   * none), or null for a run that writes nothing. `notRun`: why Hattera ran
   * no tests on it, when it tried. */
  stateFor(run: Run, result: DelegatedResult | null, notRun?: string): CheckState | null;
  /** The state a view shows for a run: the one kept on its result, `no
   * result` for a writing run that ended without one, else null (a run
   * still going, one that writes nothing, or a result from before states
   * were kept). */
  shown(run: Run): CheckState | null;
}

export function createRunCheckStates(deps: RunCheckStateDeps): RunCheckStates {
  /** A review checkout is thrown away, and a reader role changes nothing:
   * neither has work to check. A run with no role writes. */
  function writes(run: Run): boolean {
    if (run.kind !== "delegation") return false;
    if (run.workspaceId !== null) return deps.workspaces.get(run.workspaceId)?.purpose !== "review";
    if (run.roleId === null || run.roleVersion === null) return true;
    return deps.roles.versions(run.roleId).find((version) => version.version === run.roleVersion)?.writerClass !== "reader";
  }

  function stateFor(run: Run, result: DelegatedResult | null, notRun?: string): CheckState | null {
    if (!writes(run)) return null;
    if (result === null) return checkState({ result: null, project: false, workCopy: false, noTestCommand: "none", round: null });
    const workspace = run.workspaceId === null ? null : deps.workspaces.get(run.workspaceId);
    const folder = workspace === null && run.botId !== null && run.threadId !== null ? deps.folderProject?.(run.botId, run.threadId) ?? null : null;
    const projectId = workspace?.projectId ?? folder ?? deps.runs.project(run.id);
    const project = projectId === null ? null : deps.projects.get(projectId);
    const component = project?.components.find((found) => found.componentId === workspace?.componentId) ?? null;
    const registered = project !== null && (workspace === null || component !== null);
    const sha = result.workspace?.headSha ?? null;
    const round: CheckRoundState | null = sha === null ? null : deps.runs.checkRounds.latest(run.id, sha);
    return checkState({
      result: { status: result.status, sha },
      project: registered,
      workCopy: workspace !== null,
      noTestCommand: noGate(component?.commands ?? [], ["test"]),
      round,
      ...(notRun !== undefined ? { notRun } : {}),
    });
  }

  return {
    writes,
    stateFor,
    shown(run) {
      const result = run.result as DelegatedResult | null;
      if (result !== null) return result.checkState ?? null;
      return deps.runs.ended(run) ? stateFor(run, null) : null;
    },
  };
}
