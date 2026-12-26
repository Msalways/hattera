// Whose work a review was of, and the one answer to whether it was
// independent (independence.ts reviewerKind decides it). The answer is stored
// with a review when it ends (0099); an older review's is worked out from what
// is stored now, by the same function. The merge gate, the views and the match
// record all read it here.
import type { DatabaseSync } from "node:sqlite";

import { hasColumn } from "../hdb/sql.ts";
import type { DelegatedResult } from "./delegate.ts";
import { readTurns, reviewerKind, type Independence, type Maker, type NameFacts } from "./independence.ts";
import type { Run, RunStore } from "./runs.ts";

type MakerRuns = Pick<RunStore, "get" | "children" | "ended" | "workedBefore" | "workIn" | "segments">;

/** Every run whose work is in what is reviewed of these runs, to any depth:
 * their lineage; the runs those delegated to; and, linked or not, the runs
 * that worked in the same work copy before them, whose commits the reviewed
 * change holds. In an integration workspace (`integration`: a group's), also
 * what was merged into it. Where others' work was merged into a slice since,
 * a run before it may count that the change no longer holds: one maker too
 * many, never one too few. A review, and a retry of one, is no part of it;
 * nor is an attempt that ended before it did anything (an account that could
 * not start), whose bot and model may still review. */
export function makersOf(db: DatabaseSync, runs: MakerRuns, runIds: readonly string[], facts?: NameFacts, integration: string | null = null): Maker[] {
  const step = db.prepare("SELECT s.step, s.chain_id, c.group_id FROM review_runs s JOIN review_chains c ON c.id = s.chain_id WHERE s.run_id = ?");
  const stepOf = (runId: string) => step.get(runId) as { step: string; chain_id: string; group_id: string | null } | undefined;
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
      if (stepOf(at.id)?.step === "review") { answer = true; break; }
    }
    for (const id of walked) reviewing.set(id, answer);
    return answer;
  };
  const seen = new Set<string>();
  const found: Run[] = [];
  const todo = [...runIds];
  const places = new Set<string>();
  // Merges nobody recorded the runs of: a maker nothing is known about.
  let unknown = false;
  const mergedInto = (workspaceId: string) => {
    if (places.has(workspaceId)) return;
    places.add(workspaceId);
    const work = runs.workIn(workspaceId);
    if (!work.complete) unknown = true;
    todo.push(...work.runs);
  };
  if (integration !== null) mergedInto(integration);
  while (todo.length) {
    const id = todo.pop()!;
    if (seen.has(id)) continue;
    const run = runs.get(id);
    seen.add(id);
    if (!run || reviewsWork(run)) continue;
    if (runIds.includes(id) || tookPart(run)) found.push(run);
    const own = stepOf(id);
    if (run.previousRunId) todo.push(run.previousRunId);
    if (own?.step === "rework" && own.group_id !== null) todo.push(...coveredBy(db, own.chain_id));
    todo.push(...runs.children(id).map((child) => child.id), ...runs.workedBefore(run));
    if (run.workspaceId !== null && (run.result as DelegatedResult | null)?.workspace?.purpose === "integration") mergedInto(run.workspaceId);
  }
  const nobody: Maker = { runId: "", botId: null, turns: [], requested: null, vendor: null };
  return [...(unknown ? [nobody] : []), ...found.map((run): Maker => ({ runId: run.id, botId: run.botId, turns: readTurns(db, run.id).get(run.id) ?? [], requested: run.requested, vendor: facts?.vendorOf(run.requested) ?? null }))];
}

const coveredBy = (db: DatabaseSync, chainId: string): string[] =>
  (db.prepare("SELECT run_id FROM review_group_runs WHERE chain_id = ? ORDER BY rowid").all(chainId) as { run_id: string }[]).map((row) => row.run_id);

/** The makers of the work a chain reviews, its reworks' too. */
export function makersOfChain(db: DatabaseSync, runs: MakerRuns, chainId: string, facts?: NameFacts): Maker[] {
  const chain = db.prepare("SELECT group_id, workspace_id, work_run_id FROM review_chains WHERE id = ?").get(chainId) as { group_id: string | null; workspace_id: string | null; work_run_id: string } | undefined;
  if (!chain) return [];
  const reworks = (db.prepare("SELECT run_id FROM review_runs WHERE chain_id = ? AND step = 'rework'").all(chainId) as { run_id: string }[]).map((row) => row.run_id);
  return makersOf(db, runs, [...new Set([...(chain.group_id === null ? [chainId] : coveredBy(db, chainId)), ...reworks, chain.work_run_id])], facts, chain.group_id === null ? null : chain.workspace_id);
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
