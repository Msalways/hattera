// Review checkouts end with their review (A4). A review checkout is a
// throwaway clone at the reviewed commit, where the reviewer's tools may
// write (git-kind.ts createReview). It is discarded (git-kind.ts remove)
// once no run works there: every run that worked there has ended, and no
// live process Hattera started has its working folder in the checkout, so
// nothing still writes there while it is deleted. The process check reads
// each spawn's recorded cwd (0090), so it holds for every engine, whether
// or not its driver tagged the spawn with its thread. `remove` asks reviewCheckoutUse for every caller
// (these triggers, the janitor, a review start that lost its race).
//
// Triggers:
// - runEnded: the run store's `ended` hook, after the ending transaction
//   commits (a recovery's retry, opened in the same transaction, keeps the
//   checkout).
// - processExited: a process exited (spine.ts's process recorder): the
//   checkout of its run, and any checkout its working folder was in, is
//   discarded once nothing else uses it.
// - sweep: at boot, every review checkout no run uses (runs an earlier boot
//   ended, checkouts whose run was never opened, failed ones, and read-only
//   ones from before A4).
import { isAbsolute, relative } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import type { ProcessStore } from "../routing/processes.ts";
import type { Run, RunStore } from "../routing/runs.ts";
import { afterCommit } from "../routing/transaction.ts";
import { REVIEW_IN_USE, type GitKind } from "./git-kind.ts";
import { comparablePath } from "./real-path.ts";
import { workspaceFolder } from "./root.ts";
import { WorkspaceError, type Workspace, type WorkspaceStore } from "./workspaces.ts";

/** States in which a review checkout may still be on disk to discard. */
const ON_DISK: ReadonlySet<Workspace["state"]> = new Set(["creating", "ready", "active", "idle", "kept", "failed"]);

/** Why a review checkout is still in use, or null: a run that works there
 * has not ended, an engine process tagged with one has not exited, or any
 * live process was started inside the checkout. GitKind's `reviewInUse`. An
 * app's program (`isProgram`) holds nothing up: it belongs to a conversation
 * and may stay for long after the run, and `remove` ends it. */
export function reviewCheckoutUse(deps: { runs: Pick<RunStore, "list" | "ended">; processes?: Pick<ProcessStore, "liveForRun" | "liveUnder">; isProgram?: (pid: number) => boolean }): (workspaceId: string, path: string) => string | null {
  return (workspaceId, path) => {
    for (const run of deps.runs.list({ workspaceId })) {
      if (!deps.runs.ended(run)) return `run ${run.id} works there and has not ended`;
      if (deps.processes?.liveForRun(run.id).length) return `the engine of run ${run.id} has not exited`;
    }
    const inside = (deps.processes?.liveUnder(path) ?? []).filter((row) => !deps.isProgram?.(row.pid));
    if (inside.length) return `process ${inside[0]!.pid} was started there and has not exited`;
    return null;
  };
}

export interface ReviewCheckoutDeps {
  db: DatabaseSync;
  runs: Pick<RunStore, "get">;
  workspaces: Pick<WorkspaceStore, "get" | "list">;
  gitKind: Pick<GitKind, "remove">;
  /** The root of workspaces stored without one (root.ts
   * legacyWorkspaceRoot), to find the checkout a process ran in. */
  legacyRoot?: string;
  processes?: Pick<ProcessStore, "get">;
  log?: (message: string) => void;
}

export interface ReviewCheckouts {
  /** A run ended: its review checkout goes once nothing uses it. Call from
   * the run store's `ended` hook. */
  runEnded(run: Pick<Run, "workspaceId">): void;
  /** An engine process exited (its process row's id): the review checkout
   * of its run goes once nothing uses it. */
  processExited(processId: string): void;
  /** Discards every review checkout nothing uses; the ids discarded. */
  sweep(): Promise<string[]>;
}

export function createReviewCheckouts(deps: ReviewCheckoutDeps): ReviewCheckouts {
  const log = deps.log ?? ((message: string) => console.error(`[review-checkouts] ${message}`));

  const isReview = (workspace: Workspace | null): workspace is Workspace => workspace?.purpose === "review" && ON_DISK.has(workspace.state);

  /** True when it is gone. Still in use is no failure: a later trigger
   * comes. */
  async function discard(workspaceId: string): Promise<boolean> {
    try {
      const after = await deps.gitKind.remove(workspaceId);
      if (after.state === "removed") return true;
      log(`review checkout ${workspaceId} was kept: ${after.stateReason ?? after.state}`);
    } catch (error) {
      // Still in use is no failure: a later trigger comes. Any other
      // refusal is said.
      if (error instanceof WorkspaceError && error.status === 409 && error.message.startsWith(REVIEW_IN_USE)) return false;
      log(`could not discard review checkout ${workspaceId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
  }

  function soon(workspaceId: string | null | undefined): void {
    if (!workspaceId || !isReview(deps.workspaces.get(workspaceId))) return;
    afterCommit(deps.db, () => {
      if (isReview(deps.workspaces.get(workspaceId))) void discard(workspaceId);
    });
  }

  return {
    runEnded(run) {
      soon(run.workspaceId);
    },
    processExited(processId) {
      const row = deps.processes?.get(processId);
      if (!row) return;
      if (row.runId) soon(deps.runs.get(row.runId)?.workspaceId);
      // An untagged spawn: the checkout its working folder was in.
      if (row.cwd && deps.legacyRoot) {
        const cwd = comparablePath(row.cwd);
        for (const workspace of deps.workspaces.list()) {
          if (!isReview(workspace)) continue;
          const inside = relative(comparablePath(workspaceFolder(workspace, deps.legacyRoot)), cwd);
          if (inside === "" || (!inside.startsWith("..") && !isAbsolute(inside))) soon(workspace.id);
        }
      }
    },
    async sweep() {
      const gone: string[] = [];
      for (const workspace of deps.workspaces.list()) {
        if (isReview(workspace) && (await discard(workspace.id))) gone.push(workspace.id);
      }
      return gone;
    },
  };
}
