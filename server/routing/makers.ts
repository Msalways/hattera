// Whose work a review was of, and the one answer to who did it: another bot
// or not, on another model or not (independence.ts decides both). The answer is
// stored with a review when it ends (0099, 0110); an older review's is worked out from what
// is stored now, by the same function. The merge gate, the views and the match
// record all read it here.
//
// Work in a work copy is made by whoever made its commits, the ones under
// review and no others (server/workspaces/commit-makers.ts); a commit that
// nobody recorded accounts for is a maker nothing is known about, for that
// work alone. Who may review it counts more than who is credited for it: also
// the runs those runs are linked to, whether or not they have commits of
// their own elsewhere. A run may put what one it asked made into a commit of
// its own, and a redo what the run before it answered.
import type { DatabaseSync } from "node:sqlite";

import { hasColumn } from "../hdb/sql.ts";
import { whoMade, workMakersOf, type WorkMakers } from "../workspaces/commit-store.ts";
import type { DelegatedResult } from "./delegate.ts";
import { byAnotherBot, readTurns, reviewerKind, type Independence, type Maker, type NameFacts } from "./independence.ts";
import type { Run, RunStore } from "./runs.ts";

type MakerRuns = Pick<RunStore, "get" | "children" | "ended" | "segments">;

/** Whether a run's result is of commits in a work copy. */
const hasCommits = (run: Pick<Run, "result">): boolean => {
  const stamp = (run.result as DelegatedResult | null)?.workspace;
  return stamp !== undefined && stamp.purpose !== "review";
};

/** The run, and those it is linked to, to any depth: the runs it delegated to
 * and the one it redoes. A review, and a retry of one, is no part of it; nor
 * is an attempt that ended before it did anything (an account that could not
 * start), whose bot and model may still review. */
function linkedTo(db: DatabaseSync, runs: MakerRuns, given: Run): Run[] {
  const step = db.prepare("SELECT 1 FROM review_runs WHERE run_id = ? AND step = 'review'");
  const tookPart = (run: Run) => !runs.ended(run) || run.result !== null || run.status === "succeeded" || runs.segments.list(run.id).some((turn) => turn.toolCalls > 0 || turn.toolCallsUnsure);
  // What is found on the way, so a long line of redos is walked once.
  const reviewing = new Map<string, boolean>();
  const reviewsWork = (run: Run): boolean => {
    const walked: string[] = [];
    let answer = false;
    for (let at: Run | null = run; at; at = at.previousRunId ? runs.get(at.previousRunId) : null) {
      const before = reviewing.get(at.id);
      if (before !== undefined) { answer = before; break; }
      walked.push(at.id);
      reviewing.set(at.id, false);
      if (step.get(at.id) !== undefined) { answer = true; break; }
    }
    for (const id of walked) reviewing.set(id, answer);
    return answer;
  };
  const seen = new Set<string>();
  const found: Run[] = [];
  const todo = [given.id];
  while (todo.length) {
    const id = todo.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const run = runs.get(id);
    if (!run || (id !== given.id && reviewsWork(run))) continue;
    if (id === given.id || tookPart(run)) found.push(run);
    if (run.previousRunId) todo.push(run.previousRunId);
    todo.push(...runs.children(id).map((child) => child.id));
  }
  return found;
}

/** The makers of a piece of work: the runs that delivered it, whoever made its
 * commits, and the runs linked to them. `commits`: who made those, for each
 * piece; undefined where it is not recorded which they are. */
function makersOfWork(db: DatabaseSync, runs: MakerRuns, delivered: readonly string[], commits: readonly (WorkMakers | undefined)[], facts?: NameFacts): Maker[] {
  let unknown = false;
  const given = delivered.map((id) => runs.get(id)).filter((run): run is Run => run !== null);
  const made = [...given];
  if (given.some(hasCommits)) {
    for (const work of commits) {
      const makers = (work?.runs ?? []).map((id) => runs.get(id));
      // A run that is no longer kept says nothing of whose bot it was.
      if (!work || work.unknown || makers.includes(null)) unknown = true;
      made.push(...makers.filter((run): run is Run => run !== null));
    }
  }
  const found = new Map(made.flatMap((run) => linkedTo(db, runs, run)).map((run) => [run.id, run]));
  const nobody: Maker = { runId: "", botId: null, turns: [], requested: null, vendor: null };
  return [...(unknown ? [nobody] : []), ...[...found.values()].map((run): Maker => ({ runId: run.id, botId: run.botId, turns: readTurns(db, run.id).get(run.id) ?? [], requested: run.requested, vendor: facts?.vendorOf(run.requested) ?? null }))];
}

/** The makers of one run's work, reviewed or not. */
export const makersOf = (db: DatabaseSync, runs: MakerRuns, runId: string, facts?: NameFacts): Maker[] => makersOfWork(db, runs, [runId], [whoMade(db, runId).get(runId)], facts);

/** The makers of the work a chain reviews now: its latest rework's, or for a
 * review group everything its review covers (review-start.ts records which
 * commits that is, under the chain). */
export function makersOfChain(db: DatabaseSync, runs: MakerRuns, chainId: string, facts?: NameFacts): Maker[] {
  const chain = db.prepare("SELECT group_id, work_run_id FROM review_chains WHERE id = ?").get(chainId) as { group_id: string | null; work_run_id: string } | undefined;
  if (!chain) return [];
  if (chain.group_id === null) return makersOf(db, runs, chain.work_run_id, facts);
  const covered = (db.prepare("SELECT run_id FROM review_group_runs WHERE chain_id = ? ORDER BY rowid").all(chainId) as { run_id: string }[]).map((row) => row.run_id);
  return makersOfWork(db, runs, [...new Set([...covered, chain.work_run_id])], [whoMade(db, chainId).get(chainId)], facts);
}

/** Who did a review, against who made the work: whether another bot did, and
 * whether that ran another model (independence.ts). */
export interface Reviewer {
  otherBot: boolean;
  independence: Independence;
}

/** Who did a review, from what the turns of its makers and of the reviewer are
 * stored to have run on. */
export function judgeReview(db: DatabaseSync, runs: MakerRuns, chainId: string, review: Pick<Run, "id" | "botId">): Reviewer {
  const makers = makersOfChain(db, runs, chainId);
  const side = { botId: review.botId, turns: readTurns(db, review.id).get(review.id) ?? [] };
  return { otherBot: byAnotherBot(makers, side), independence: reviewerKind(makers, side) };
}

/** The one reader: the answer stored with the review, else the same function
 * asked now. Null when there is no such review. */
export function reviewerOf(db: DatabaseSync, runs: MakerRuns, reviewRunId: string): Reviewer | null {
  // Before 0099 nothing says who else's work a review was of.
  if (!hasColumn(db, "review_runs", "independence")) return { otherBot: false, independence: "unconfirmed" };
  const row = db.prepare(`SELECT chain_id, independence, ${hasColumn(db, "review_runs", "other_bot") ? "other_bot" : "CASE WHEN independence = 'independent' THEN 1 END"} AS other_bot
    FROM review_runs WHERE run_id = ? AND step = 'review'`).get(reviewRunId) as { chain_id: string; independence: Independence | null; other_bot: number | null } | undefined;
  if (!row) return null;
  if (row.independence !== null && row.other_bot !== null) return { otherBot: Number(row.other_bot) === 1, independence: row.independence };
  const review = runs.get(reviewRunId);
  const judged = review ? judgeReview(db, runs, row.chain_id, review) : { otherBot: false, independence: "unconfirmed" as const };
  return { ...judged, ...(row.independence !== null ? { independence: row.independence } : {}) };
}

/** Whether the bot made none of the work a run hands in: every maker is known,
 * and it is none of them. Asked as the run ends, so from what its stamp says:
 * its last commits are not recorded before its turn is over. */
export const madeByOthers = (db: DatabaseSync, runs: MakerRuns, run: Run, botId: string): boolean =>
  byAnotherBot(makersOfWork(db, runs, [run.id], [workMakersOf((run.result as DelegatedResult | null)?.workspace?.makers)]), { botId });

/** Whether the run's review passed, and another bot than its makers did it. */
export function reviewedByAnother(db: DatabaseSync, runs: MakerRuns, run: Pick<Run, "id" | "reviewState">): boolean {
  if (run.reviewState !== "passed" || !hasColumn(db, "review_runs", "independence")) return false;
  const reviews = db.prepare(`SELECT s.run_id FROM review_runs s WHERE s.step = 'review' AND s.outcome = 'passed' AND s.chain_id IN (
    SELECT id FROM review_chains WHERE id = ?1 AND group_id IS NULL
    UNION SELECT chain_id FROM review_group_runs WHERE run_id = ?1
    UNION SELECT chain_id FROM review_runs WHERE run_id = ?1 AND step = 'rework')`).all(run.id) as { run_id: string }[];
  return reviews.some((review) => reviewerOf(db, runs, review.run_id)?.otherBot === true);
}
