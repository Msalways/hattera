// Review checkouts end with their review (A4). A review checkout is a
// throwaway worktree, detached at the reviewed commit, where the reviewer's
// tools may write (git-kind.ts createReview). When the last run working in
// one ends, the checkout is discarded (git-kind.ts remove): its folder and
// its worktree entry go, whatever the tools left there.
//
// - runEnded: the run store's `ended` hook. The check and the removal run
//   after the ending transaction commits, so a run that redoes the ended
//   one in the same transaction (a recovery's retry) keeps the checkout.
// - sweep: at boot, every review checkout no unfinished run works in (runs
//   an earlier boot ended, checkouts whose run was never opened, and
//   read-only checkouts from before A4).
import type { DatabaseSync } from "node:sqlite";

import type { Run, RunStore } from "../routing/runs.ts";
import { afterCommit } from "../routing/transaction.ts";
import type { GitKind } from "./git-kind.ts";
import type { Workspace, WorkspaceStore } from "./workspaces.ts";

/** States in which a review checkout is still on disk to discard. */
const LIVE_STATES: ReadonlySet<Workspace["state"]> = new Set(["ready", "active", "idle", "kept"]);

export interface ReviewCheckoutDeps {
  db: DatabaseSync;
  runs: Pick<RunStore, "list" | "ended">;
  workspaces: Pick<WorkspaceStore, "get" | "list">;
  gitKind: Pick<GitKind, "remove">;
  log?: (message: string) => void;
}

export interface ReviewCheckouts {
  /** A run ended: its review checkout goes once no unfinished run works
   * there. Call from the run store's `ended` hook. */
  runEnded(run: Pick<Run, "workspaceId">): void;
  /** Discards every review checkout no unfinished run works in; the ids
   * discarded. */
  sweep(): Promise<string[]>;
}

export function createReviewCheckouts(deps: ReviewCheckoutDeps): ReviewCheckouts {
  const log = deps.log ?? ((message: string) => console.error(`[review-checkouts] ${message}`));

  function discardable(workspace: Workspace | null): workspace is Workspace {
    if (!workspace || workspace.purpose !== "review" || !LIVE_STATES.has(workspace.state)) return false;
    return deps.runs.list({ workspaceId: workspace.id }).every((run) => deps.runs.ended(run));
  }

  async function discard(workspaceId: string): Promise<boolean> {
    try {
      const after = await deps.gitKind.remove(workspaceId);
      if (after.state === "removed") return true;
      log(`review checkout ${workspaceId} was not discarded: ${after.stateReason ?? after.state}`);
    } catch (error) {
      log(`could not discard review checkout ${workspaceId}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return false;
  }

  return {
    runEnded(run) {
      const workspaceId = run.workspaceId;
      if (!workspaceId || deps.workspaces.get(workspaceId)?.purpose !== "review") return;
      afterCommit(deps.db, () => {
        if (discardable(deps.workspaces.get(workspaceId))) void discard(workspaceId);
      });
    },
    async sweep() {
      const gone: string[] = [];
      for (const workspace of deps.workspaces.list()) {
        if (discardable(workspace) && (await discard(workspace.id))) gone.push(workspace.id);
      }
      return gone;
    },
  };
}
