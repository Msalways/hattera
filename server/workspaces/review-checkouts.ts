// Review checkouts end with their review (A4). A review checkout is a
// throwaway clone at the reviewed commit, where the reviewer's tools may
// write (git-kind.ts createReview). It is discarded (git-kind.ts remove)
// once no run works there: every run that worked there has ended, and its
// engine processes have exited, so nothing still writes in the folder
// while it is deleted. `remove` asks reviewCheckoutUse for every caller
// (these triggers, the janitor, a review start that lost its race).
//
// Triggers:
// - runEnded: the run store's `ended` hook, after the ending transaction
//   commits (a recovery's retry, opened in the same transaction, keeps the
//   checkout).
// - processExited: an engine process of a run exited (spine.ts's process
//   recorder): a run that ended while its engine was still stopping is
//   discarded once the engine is gone.
// - sweep: at boot, every review checkout no run uses (runs an earlier boot
//   ended, checkouts whose run was never opened, failed ones, and read-only
//   ones from before A4).
import type { DatabaseSync } from "node:sqlite";

import type { ProcessStore } from "../routing/processes.ts";
import type { Run, RunStore } from "../routing/runs.ts";
import { afterCommit } from "../routing/transaction.ts";
import type { GitKind } from "./git-kind.ts";
import { WorkspaceError, type Workspace, type WorkspaceStore } from "./workspaces.ts";

/** States in which a review checkout may still be on disk to discard. */
const ON_DISK: ReadonlySet<Workspace["state"]> = new Set(["creating", "ready", "active", "idle", "kept", "failed"]);

/** Why a review checkout is still in use, or null: a run that works there
 * has not ended, or an engine process of one has not exited. GitKind's
 * `reviewInUse`. */
export function reviewCheckoutUse(deps: { runs: Pick<RunStore, "list" | "ended">; processes?: Pick<ProcessStore, "liveForRun"> }): (workspaceId: string) => string | null {
  return (workspaceId) => {
    for (const run of deps.runs.list({ workspaceId })) {
      if (!deps.runs.ended(run)) return `run ${run.id} works there and has not ended`;
      if (deps.processes?.liveForRun(run.id).length) return `the engine of run ${run.id} has not exited`;
    }
    return null;
  };
}

export interface ReviewCheckoutDeps {
  db: DatabaseSync;
  runs: Pick<RunStore, "get">;
  workspaces: Pick<WorkspaceStore, "get" | "list">;
  gitKind: Pick<GitKind, "remove">;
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
      if (error instanceof WorkspaceError && error.status === 409) return false;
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
      const runId = deps.processes?.get(processId)?.runId;
      if (runId) soon(deps.runs.get(runId)?.workspaceId);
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
