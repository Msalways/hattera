// Whose work a review was of, and the one answer to whether it was
// independent (independence.ts reviewerKind decides it). The answer is stored
// with a review when it ends (0099); an older review's is worked out from what
// is stored now, by the same function. The merge gate, the views and the match
// record all read it here.
//
// Work in a work copy is made by whoever made its commits, the ones under
// review and no others (server/workspaces/commit-makers.ts); a commit that
// nobody recorded accounts for is a maker nothing is known about, for that
// work alone. The match record credits by the same answer. A run that made some
// of it may have had help with no commit to show, from a run it asked that
// left its answer and nothing in a work copy: that one is a maker too. Work
// that left no commit is its result: whoever gave it, and the runs it was built
// on.
import type { DatabaseSync } from "node:sqlite";

import { hasColumn } from "../hdb/sql.ts";
import { whoMade } from "../workspaces/commit-store.ts";
import type { DelegatedResult } from "./delegate.ts";
import { readTurns, reviewerKind, type Independence, type Maker, type NameFacts } from "./independence.ts";
import type { Run, RunStore } from "./runs.ts";

type MakerRuns = Pick<RunStore, "get" | "children" | "ended" | "segments">;

/** Whether a run's result is of commits in a work copy. */
const hasCommits = (run: Pick<Run, "result">): boolean => {
  const stamp = (run.result as DelegatedResult | null)?.workspace;
  return stamp !== undefined && stamp.purpose !== "review";
};

/** The run, and those whose answers it was built on, to any depth: the runs it
 * delegated to and, unless its work is `commits`, what it redoes. For
 * commits, a run that left some of its own counts for those alone. A
 * review, and a retry of one, is no part of it; nor is an attempt that ended
 * before it did anything (an account that could not start), whose bot and
 * model may still review. */
function builtOn(db: DatabaseSync, runs: MakerRuns, given: Run, commits: boolean): Run[] {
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
    if (!run || (id !== given.id && (reviewsWork(run) || (commits && hasCommits(run))))) continue;
    if (id === given.id || tookPart(run)) found.push(run);
    if (!commits && run.previousRunId) todo.push(run.previousRunId);
    todo.push(...runs.children(id).map((child) => child.id));
  }
  return found;
}

/** The makers of a piece of work: the runs that delivered it, and whoever made
 * its commits. `ranges`: under which ids those commits are recorded
 * (work_ranges). */
function makersOfWork(db: DatabaseSync, runs: MakerRuns, delivered: readonly string[], ranges: readonly string[], facts?: NameFacts): Maker[] {
  const found = new Map<string, Run>();
  const add = (run: Run | null) => { if (run) found.set(run.id, run); };
  let unknown = false;
  let commits = false;
  const given = delivered.map((id) => runs.get(id)).filter((run): run is Run => run !== null);
  if (given.some(hasCommits)) {
    for (const range of ranges) {
      const made = whoMade(db, range).get(range);
      if (!made || made.unknown) unknown = true;
      if (!made || made.commits > 0) commits = true;
      for (const id of made?.runs ?? []) add(runs.get(id));
    }
  }
  const committed = [...found.values()];
  for (const run of committed) for (const one of builtOn(db, runs, run, true)) add(one);
  for (const run of given) for (const one of builtOn(db, runs, run, commits && hasCommits(run))) add(one);
  const nobody: Maker = { runId: "", botId: null, turns: [], requested: null, vendor: null };
  return [...(unknown ? [nobody] : []), ...[...found.values()].map((run): Maker => ({ runId: run.id, botId: run.botId, turns: readTurns(db, run.id).get(run.id) ?? [], requested: run.requested, vendor: facts?.vendorOf(run.requested) ?? null }))];
}

/** The makers of one run's work, reviewed or not. */
export const makersOf = (db: DatabaseSync, runs: MakerRuns, runId: string, facts?: NameFacts): Maker[] => makersOfWork(db, runs, [runId], [runId], facts);

/** The makers of the work a chain reviews now: its latest rework's, or for a
 * review group everything its review covers (review-start.ts records which
 * commits that is, under the chain). */
export function makersOfChain(db: DatabaseSync, runs: MakerRuns, chainId: string, facts?: NameFacts): Maker[] {
  const chain = db.prepare("SELECT group_id, work_run_id FROM review_chains WHERE id = ?").get(chainId) as { group_id: string | null; work_run_id: string } | undefined;
  if (!chain) return [];
  if (chain.group_id === null) return makersOf(db, runs, chain.work_run_id, facts);
  const covered = (db.prepare("SELECT run_id FROM review_group_runs WHERE chain_id = ? ORDER BY rowid").all(chainId) as { run_id: string }[]).map((row) => row.run_id);
  return makersOfWork(db, runs, [...new Set([...covered, chain.work_run_id])], [chainId], facts);
}

/** Whether a review was independent, from what the turns of its makers and of
 * the reviewer are stored to have run on. */
export function judgeReview(db: DatabaseSync, runs: MakerRuns, chainId: string, review: Pick<Run, "id" | "botId">): Independence {
  return reviewerKind(makersOfChain(db, runs, chainId), { botId: review.botId, turns: readTurns(db, review.id).get(review.id) ?? [] });
}

/** The one reader: the answer stored with the review, else the same function
 * asked now. Null when there is no such review. */
export function independenceOfReview(db: DatabaseSync, runs: MakerRuns, reviewRunId: string): Independence | null {
  // Before 0099 nothing says who else's work a review was of.
  if (!hasColumn(db, "review_runs", "independence")) return "unconfirmed";
  const row = db.prepare("SELECT chain_id, independence FROM review_runs WHERE run_id = ? AND step = 'review'").get(reviewRunId) as { chain_id: string; independence: Independence | null } | undefined;
  if (!row) return null;
  if (row.independence !== null) return row.independence;
  const review = runs.get(reviewRunId);
  return review ? judgeReview(db, runs, row.chain_id, review) : "unconfirmed";
}

/** Whether the run's review passed, and the one that passed it was
 * independent. */
export function independentlyReviewed(db: DatabaseSync, runs: MakerRuns, run: Pick<Run, "id" | "reviewState">): boolean {
  if (run.reviewState !== "passed" || !hasColumn(db, "review_runs", "independence")) return false;
  const reviews = db.prepare(`SELECT s.run_id FROM review_runs s WHERE s.step = 'review' AND s.outcome = 'passed' AND s.chain_id IN (
    SELECT id FROM review_chains WHERE id = ?1 AND group_id IS NULL
    UNION SELECT chain_id FROM review_group_runs WHERE run_id = ?1
    UNION SELECT chain_id FROM review_runs WHERE run_id = ?1 AND step = 'rework')`).all(run.id) as { run_id: string }[];
  return reviews.some((review) => independenceOfReview(db, runs, review.run_id) === "independent");
}
