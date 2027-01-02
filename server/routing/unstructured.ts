// Engines with no submit_result (assurance-routing plan section 5.4, C12
// and R3). A worker whose engine cannot mount the agents tools ends with
// its last message as its result (`unstructured`, delegate.ts). Its text
// alone reaches the lead, so nothing was checked and nothing reviewed.
//
// When such a run worked in a writing workspace and left commits there,
// Hattera checks the committed head itself, on the done gate's path
// (server/workspaces/checks.ts: the component's `test` commands, evidence
// kept per command):
// - none fails, or the component has no test command in use (recorded as
//   no checks; the check state says which of these it was):
//   the result becomes `done_unverified`, stamped with the workspace and
//   the checks, and the review chain applies as for `done`;
// - one fails, they cannot be run, the workspace cannot be read, or it holds
//   more than its commit (check-gate.ts, as for submit_result): the run ends
//   as a refused "done" would leave it, failed (`checks_failed`), with the
//   check output (or why) for the lead.
// No workspace, a review checkout, or no commits: unchanged, the lead reads
// the text.
//
// "Commits": the worktree's HEAD moved since the run took the workspace
// (the parent of its `start` run ref), else since the workspace was made
// (its base). The checks run before settle, since they take time; settle
// applies what they found in its own transaction, so the result, a risk
// area's raise, the run's end, the chain start and the lead's wake still
// land together (P8).
import type { Checks } from "../workspaces/checks.ts";
import { blocks, checksText } from "../workspaces/checks.ts";
import { errorText, ownChecksAt, ranChecks, runGate, type GateDeps } from "../workspaces/check-gate.ts";
import type { GitKind } from "../workspaces/git-kind.ts";
import type { ProjectStore } from "../workspaces/projects.ts";
import { workBase } from "../workspaces/work-base.ts";
import { workShown } from "../workspaces/work-shown.ts";
import type { WorkspaceStore } from "../workspaces/workspaces.ts";
import type { UnstructuredCheck } from "./delegate.ts";
import { doneRaise, ownChecksRaise } from "./risk.ts";
import type { Run } from "./runs.ts";

export interface UnstructuredDeps {
  workspaces: Pick<WorkspaceStore, "get" | "list" | "setHead" | "runStarts">;
  gitKind: Pick<GitKind, "head" | "uncommitted" | "diff" | "settled" | "runStartHead" | "withGit" | "noteWork" | "workMakers">;
  checks: Pick<Checks, "run" | "commandsFor">;
  projects: Pick<ProjectStore, "get">;
  runs: GateDeps["runs"];
}

const short = (sha: string) => sha.slice(0, 12);

/** Whether the run is one Hattera checks itself when its turn ends: it is
 * running, submitted nothing, and works in a writing workspace. */
export function unstructuredCheckDue(run: Run | null, workspaces: Pick<WorkspaceStore, "get">): boolean {
  if (!run || run.kind !== "delegation" || run.status !== "running" || run.result !== null || !run.workspaceId) return false;
  const workspace = workspaces.get(run.workspaceId);
  return workspace !== null && workspace.purpose !== "review";
}

/** What Hattera finds on the run's committed head, or null when the run
 * left no commits (or is not one to check): see the file comment. */
export async function checkUnstructured(deps: UnstructuredDeps, run: Run): Promise<UnstructuredCheck | null> {
  if (!unstructuredCheckDue(run, deps.workspaces)) return null;
  try {
    return await check(deps, run);
  } catch (error) {
    // Hattera cannot tell what the run left: never taken as done unseen.
    const message = errorText(error);
    return { runId: run.id, kind: "refused", workspace: null, checks: [], notRun: `the work copy could not be read: ${message}`,
      failure: `the worker ended without submit_result in workspace ${run.workspaceId}, and Hattera could not read what it committed there, so the work is not taken as done: ${message}` };
  }
}

async function check(deps: UnstructuredDeps, run: Run): Promise<UnstructuredCheck | null> {
  const workspace = deps.workspaces.get(run.workspaceId!)!;
  // The run's start ref is written in the background when it takes the lease.
  await deps.gitKind.settled(workspace.id);
  const head = await deps.gitKind.head(workspace.id);
  const started = await deps.gitKind.runStartHead(workspace.id, run.id) ?? workspace.baseSha;
  if (started === null || head === started) return null;
  const from = await workBase(deps, workspace, run.id, head);
  const diff = await deps.gitKind.diff(workspace.id, from ? { base: from.base } : {});
  if (from) await deps.gitKind.noteWork(workspace.id, { id: run.id, head, base: from.base, merged: from.merged, copies: [workspace.id] });
  const makers = from ? await deps.gitKind.workMakers(workspace.id, run.id) : undefined;
  deps.workspaces.setHead(workspace.id, head);
  const shown = from ? await workShown(deps, workspace, { base: from.base, head, totals: diff.totals }) : {};
  const stamp = { workspaceId: workspace.id, purpose: workspace.purpose, branch: workspace.branch, headSha: head, ...(from ? { baseSha: from.base } : {}), diff: diff.totals, ...shown, ...(makers ? { makers } : {}) };
  const areas = deps.projects.get(workspace.projectId)?.components.find((found) => found.componentId === workspace.componentId)?.riskAreas ?? [];
  const why = `the worker ended without submit_result and left commits in workspace ${workspace.id} at ${short(head)}`;
  const refused = (failure: string, notRun: string): UnstructuredCheck => ({ runId: run.id, kind: "refused", workspace: stamp, checks: [], failure, notRun });
  const gate = await runGate(deps, { runId: run.id, workspaceId: workspace.id });
  if (gate.kind === "not_clean") return refused(`${why}; the work is not taken as done: ${gate.why}. Redo it with previous_run ${run.id}.`, gate.why);
  if (gate.kind === "could_not_run") return refused(`${why}; Hattera could not run the project's tests there, so the work is not taken as done: ${gate.why}`, gate.why);
  if (gate.head !== head) {
    const moved = `the work copy moved to commit ${short(gate.head)} before the tests ran`;
    return refused(`${why}; the work is not taken as done: ${moved}`, moved);
  }
  const raise = doneRaise(run.risk.level, areas, diff.files.map((file) => file.path)) ?? ownChecksRaise(run.risk.level, ownChecksAt(deps.runs.checkRounds, run.id, head));
  if (gate.kind === "no_commands") return { runId: run.id, kind: "verified", workspace: stamp, checks: [], noChecks: true, raise };
  const { results } = gate;
  const checks = ranChecks(results);
  const failing = results.filter(blocks).length;
  if (failing) {
    return { runId: run.id, kind: "refused", workspace: stamp, checks,
      failure: `${why}; Hattera ran the project's tests there and ${failing === 1 ? "one command" : `${failing} commands`} did not pass, so the work is not taken as done. Redo it with previous_run ${run.id}, briefed with the failures.\n${checksText(results)}${gate.left ? `\nAlso, ${gate.left}.` : ""}` };
  }
  return { runId: run.id, kind: "verified", workspace: stamp, checks, noChecks: false, raise };
}
