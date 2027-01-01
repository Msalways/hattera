// Needs you for work that changed its own checks (server/workspaces/
// check-own.ts), did not pass the ones it started with, or got no verdict from
// them (check-rerun.ts), and ended or was merged with no review of it passed.
//
// The item is derived from the stored runs and their reviews, never written:
// - one for each piece of work, whatever it took: a run, its reworks and its
//   redos are one piece (previous_run), judged by its latest run that
//   succeeded;
// - none while the work goes on, or while a review is due or under way: the
//   review reads the change. A review that waits for something only the owner
//   can end has an item of its own (review-waiting.ts), and so has work held
//   at the merge gate until the owner accepts it (runs.ts);
// - work that was merged before its review passed is listed all the same;
// - it leaves when a review passes, when the owner accepts the work, or when
//   a later run of it leaves the checks alone. Seen, it leaves too.
import { botPath, settingsPath, settingsSpot } from "../../shared/app-paths.ts";
import { isUnsettled, UNSETTLED_KINDS, type UnsettledState } from "../../shared/check-state.ts";
import type { DelegatedResult } from "../routing/delegate.ts";
import { OWNER_ACCEPTS } from "../routing/review-chain.ts";
import type { Run } from "../routing/runs.ts";
import type { RoutingSpine } from "../routing/spine.ts";
import { namedFiles, ownCheckNames } from "../workspaces/check-state.ts";
import type { DeliveredNotice } from "../workspaces/notices.ts";

type Spine = Pick<RoutingSpine, "runs" | "workspaces" | "projects"> & { hdb: Pick<RoutingSpine["hdb"], "db">; chains: Pick<RoutingSpine["chains"], "acceptedWork" | "ownerAcceptDue" | "leadStillReads"> };
const KINDS = `(${UNSETTLED_KINDS.map((kind) => `'${kind}'`).join(", ")})`;

/** Runs one piece of work is followed over: a bound, never a rule. */
const PIECE_MAX = 200;
const FILES_NAMED = 5;

/** The runs whose result, or whose merge, says so since `since`. */
function flaggedRuns(spine: Spine, since: number): string[] {
  return (spine.hdb.db.prepare(`SELECT id FROM runs WHERE kind = 'delegation' AND updated_at >= ?1 AND json_extract(result_json, '$.checkState.kind') IN ${KINDS}
    UNION SELECT c.run_id FROM check_rounds c JOIN runs r ON r.id = c.run_id WHERE c.created_at >= ?1 AND c.workspace_id IS NOT r.workspace_id AND json_extract(c.state_json, '$.kind') IN ${KINDS}`)
    .all(since) as { id: string }[]).map((row) => row.id);
}

/** The state of the run's result, or of its merge when only that says so. */
function stateOf(spine: Spine, run: Run): UnsettledState | null {
  const state = (run.result as DelegatedResult | null)?.checkState;
  if (isUnsettled(state)) return state;
  const row = spine.hdb.db.prepare(`SELECT state_json FROM check_rounds WHERE run_id = ? AND workspace_id IS NOT ? AND json_extract(state_json, '$.kind') IN ${KINDS} ORDER BY rowid DESC LIMIT 1`)
    .get(run.id, run.workspaceId) as { state_json: string } | undefined;
  return row ? JSON.parse(row.state_json) as UnsettledState : null;
}

/** Every run of the piece of work `runId` belongs to, first to last. */
function pieceOf(spine: Spine, runId: string): Run[] {
  let first = runId;
  for (let steps = 0; steps < PIECE_MAX; steps += 1) {
    const before = spine.runs.get(first)?.previousRunId;
    if (!before || !spine.runs.get(before)) break;
    first = before;
  }
  const ids = [first];
  const after = spine.hdb.db.prepare("SELECT id FROM runs WHERE previous_run_id = ? ORDER BY created_at, rowid");
  for (let at = 0; at < ids.length && ids.length < PIECE_MAX; at += 1) ids.push(...(after.all(ids[at]!) as { id: string }[]).map((row) => row.id));
  return ids.flatMap((id) => spine.runs.get(id) ?? []).sort((a, b) => a.createdAt - b.createdAt);
}

/** Why the owner looks at it, or null when a review does, did, or need not. */
function unreviewed(spine: Spine, run: Run): string | null {
  if (spine.runs.reviewedByAnother(run)) return null;
  const merged = spine.runs.mergeOf(run.id) !== null;
  // Held at the merge gate, it has a blocking item of its own (runs.ts).
  if (spine.chains.ownerAcceptDue(run)) return null;
  if (spine.chains.leadStillReads(run)) return null;
  const accepted = spine.chains.acceptedWork(run.id);
  if (accepted?.by === OWNER_ACCEPTS) return null;
  if (accepted) return "The lead accepted it without a passed review";
  if (run.reviewState === "pending" || run.reviewState === "grouped") return merged ? "It was merged before a review of it passed" : null;
  if (run.reviewState === "passed") return "Its review was not by another bot on a model known to be another";
  return run.reviewState === "blocked" ? "Its review found problems that are still open" : "Nobody reviewed it";
}

export function ownChecksNotices(spine: Spine, since: number): DeliveredNotice[] {
  const pieces = new Map<string, Run[]>();
  for (const id of flaggedRuns(spine, since)) {
    const piece = pieceOf(spine, id);
    if (piece[0]) pieces.set(piece[0].id, piece);
  }
  return [...pieces].flatMap(([first, piece]): DeliveredNotice[] => {
    if (piece.some((run) => !spine.runs.ended(run))) return [];
    const run = piece.filter((found) => found.status === "succeeded").at(-1);
    const state = run ? stateOf(spine, run) : null;
    const why = run && state ? unreviewed(spine, run) : null;
    if (!run || !state || why === null) return [];
    const workspace = run.workspaceId ? spine.workspaces.get(run.workspaceId) : null;
    const project = workspace ? `${spine.projects.get(workspace.projectId)?.name ?? workspace.projectId}: ` : "";
    const { ownChecks } = state;
    const what = ownChecks.unread !== undefined ? `it is not known whether the work of run ${run.id} changed its own checks (${ownChecks.unread})`
      : `the work of run ${run.id} changed what judges it: ${namedFiles(ownCheckNames(ownChecks), FILES_NAMED, ownChecks.count)}`;
    return [{
      id: `own_checks:${first}`, createdAt: run.updatedAt,
      notice: { source: "workspaces", topic: "own_checks", workspaceId: run.workspaceId, message: `${project}${what}. ${state.kind === "start_checks_failed" ? "It does not pass the checks it started with" : "Its clean checks prove nothing yet"}. ${why}.` },
      // The run's conversation has the change beside it.
      link: run.botId !== null && run.threadId !== null ? botPath(run.botId, run.threadId) : settingsPath("routing", settingsSpot.run(run.id)),
    }];
  }).sort((a, b) => b.createdAt - a.createdAt);
}
