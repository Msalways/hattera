// The match record: for each piece of delegated work, the exact model that
// did it, the kind of work, and how the work turned out. It is the one
// definition of "good" for a model: a result counts only when something
// checked it. The lead's counts (lead-routing.ts pastOutcomes) and the
// owner's "How models did" (report.ts) both read it.
//
// Derived on read from what the runs, their review chains, their segments
// and their work copies already store. No second store: a review that ends
// later, or the owner marking a result wrong, shows at the next read, and a
// run from before check states were kept reads as not checked, never as a
// guess about what a check would have said.
//
// Nothing here picks a model, ranks one or draws a conclusion.
import type { DatabaseSync } from "node:sqlite";

import { noTestRan, type CheckState } from "../../shared/check-state.ts";
import {
  MATCH_COUNT_OF, type MatchCheckedBy, type MatchCounts, type MatchOutcome, type PoolKey, type ReportModelRecord, type ReportModelRecordRow,
} from "../../shared/routing.ts";
import { hasColumn, tablesOf } from "../hdb/sql.ts";
import type { DelegatedResult } from "./delegate.ts";
import { CHECKS_FAILED_CLASS, WORKER_FAILURE_CLASSES } from "./failures.ts";
import { UNFINISHED, type Run } from "./runs.ts";

/** A review chain that judged this run's work alone. */
interface OwnChain {
  state: "pending" | "passed" | "blocked" | "unreviewed";
  /** It sent the work back: a rework was asked for. */
  sentBack: boolean;
  /** Someone accepted the work over a blocking finding still open. */
  acceptedOverFinding: boolean;
  /** Who gave its last verdict; null when it has none. */
  reviewer: ReviewerKind | null;
}

/** Whether a review was by another bot on another model than the work's:
 * `self` when either was the same, `unknown` when what is stored does not
 * say. */
export type ReviewerKind = "independent" | "self" | "unknown";

/** What is stored about one side of a review. */
interface ReviewSide {
  botId: string | null;
  requestedModel: string;
  /** The model its engine reported, or null. */
  reportedModel: string | null;
  /** Every model reported over the run's turns. */
  seen: readonly string[];
}

/** Independent only when both bots are known and differ, and both engines
 * reported their model and those differ. The pick's own "diversity met"
 * (review_runs.diversity_json) compares names, and an alias is another name
 * for the same model, so it proves nothing; its "not met" does say that no
 * other model was there to pick. */
export function reviewerKind(work: ReviewSide, review: ReviewSide, diversityNotMet: boolean): ReviewerKind {
  if (work.botId !== null && work.botId === review.botId) return "self";
  const models = (side: ReviewSide) => [side.reportedModel ?? side.requestedModel, ...side.seen];
  if (models(work).some((model) => models(review).includes(model))) return "self";
  if (work.reportedModel === null || review.reportedModel === null) return diversityNotMet ? "self" : "unknown";
  return work.botId === null || review.botId === null ? "unknown" : "independent";
}

/** What the record reads about runs beyond the run itself. */
export interface MatchFacts {
  /** Runs that are a review or a rework of other work. */
  steps: ReadonlySet<string>;
  chains: ReadonlyMap<string, OwnChain>;
  /** Runs covered by a review of their group that sent the group's work
   * back: whose part was at fault is not known. */
  groupSentBack: ReadonlySet<string>;
  /** Runs whose delivered work a later run was delegated to fix. */
  fixedLater: ReadonlySet<string>;
  /** The models the engine reported over the run's turns, when any. */
  reported: ReadonlyMap<string, readonly string[]>;
  /** The project and component of the run's work copy, when it had one. */
  places: ReadonlyMap<string, { project: string; component: string }>;
  /** When Hattera began keeping test results with a run (migration 0094);
   * null on a database from before it. */
  testsKeptSince: number | null;
  /** When Hattera began to notice work that changed what judges it; null
   * when it does not yet. */
  ownChecksSeenSince: number | null;
}

/** One piece of delegated work, as the record has it. */
export interface MatchEntry {
  runId: string;
  createdAt: number;
  roleId: string | null;
  place: { project: string; component: string } | null;
  instanceId: string;
  /** The id asked for, as the pool names it; it may be an alias. */
  requestedModel: string;
  variant: string;
  /** The id the engine itself reported, exactly as given; null when it
   * reported none. Never a copy of the request. */
  reportedModel: string | null;
  outcome: MatchOutcome;
  checkedBy: MatchCheckedBy[];
}

type RunFacts = Pick<Run, "id" | "kind" | "status" | "failureClass" | "result" | "reviewState" | "markedWrong">;

const resultOf = (run: Pick<Run, "result">) => (run.result ?? null) as Partial<DelegatedResult> | null;

/** Every field a pass can carry. A pass with one that is not here says
 * something this record has not learned to read, so it is not taken as a
 * pass; the type makes a new field a decision to take here. */
const PASS_FIELDS: Record<keyof Extract<CheckState, { kind: "passed" | "failed" }>, true> = { kind: true, sha: true, commands: true, notCovered: true, coverageUnknown: true };

/** What Hattera's own run of the project's tests said about the result.
 * `partly`: they passed, and some changed file was covered by none of them,
 * or which files they cover is not known; a pass like that can leave the
 * whole change untested. Null when they said nothing: not run, could not
 * run, or a state not known here. */
function testsSaid(state: CheckState | undefined): "passed" | "partly" | "failed" | null {
  if (state?.kind === "failed") return "failed";
  if (state?.kind !== "passed" || noTestRan(state.commands)) return null;
  if (!Object.keys(state).every((field) => Object.hasOwn(PASS_FIELDS, field))) return null;
  return state.notCovered || state.coverageUnknown ? "partly" : "passed";
}

/** How one piece of delegated work turned out, or null when the run is none
 * (another kind of run, a review or rework step) or has not ended. */
export function matchOutcome(run: RunFacts, facts: MatchFacts): Pick<MatchEntry, "outcome" | "checkedBy"> | null {
  if (run.kind !== "delegation" || facts.steps.has(run.id)) return null;
  const said = (outcome: MatchOutcome, ...checkedBy: MatchCheckedBy[]) => ({ outcome, checkedBy });
  const tests = testsSaid(resultOf(run)?.checkState);
  if (UNFINISHED.includes(run.status)) return null;
  // Two models worked on it: the result is neither's.
  if ((facts.reported.get(run.id)?.length ?? 0) > 1) return said("not_counted");
  // Before how the run ended: what the worker said, or what stopped it
  // after, never takes back a failure Hattera saw on its result.
  if (tests === "failed") return said("tests_failed", "tests");
  if (run.status === "failed" && run.failureClass === CHECKS_FAILED_CLASS) return said("not_checked");
  if (run.status === "failed" && run.failureClass === WORKER_FAILURE_CLASSES.failed) return said("worker_failed");
  if (run.status !== "succeeded" && run.status !== "completed_with_held") return said("not_counted");

  const chain = facts.chains.get(run.id);
  // The run's own state is also what a review of its group left it in.
  if (run.reviewState === "blocked" || chain?.state === "blocked") return said("review_blocked", "review");
  if (run.markedWrong !== null) return said("found_wrong", "person");
  if (facts.fixedLater.has(run.id)) return said("found_wrong", "later_fix");
  if (run.reviewState === "pending" || chain?.state === "pending") return said("review_open");
  if (chain?.acceptedOverFinding) return said("overridden", "review");
  if (chain?.sentBack) return said("reworked", "review");
  if (facts.groupSentBack.has(run.id)) return said("not_checked");
  // Tests that pass on work its worker calls partial do not say it is done.
  const testsPassed = tests === "passed" && resultOf(run)?.status !== "partial";
  // A review by the bot or the model that did the work checks nothing.
  const reviewPassed = chain?.state === "passed" && chain.reviewer === "independent";
  if (testsPassed || reviewPassed) return said("passed", ...(testsPassed ? ["tests" as const] : []), ...(reviewPassed ? ["review" as const] : []));
  if (chain?.state === "passed") return said(chain.reviewer === "self" ? "self_reviewed" : "reviewer_unknown");
  if (tests === "partly") return said("partly_tested");
  return said(chain?.state === "unreviewed" ? "unreviewed" : "not_checked");
}

/** The record of these runs' work, in the runs' order. */
export function matchRecord(runs: readonly Run[], facts: MatchFacts): MatchEntry[] {
  return runs.flatMap((run) => {
    const found = matchOutcome(run, facts);
    if (!found) return [];
    return [{
      runId: run.id, createdAt: run.createdAt, roleId: run.roleId, place: facts.places.get(run.id) ?? null,
      instanceId: run.requested.instanceId, requestedModel: run.requested.model, variant: run.requested.variant ?? "",
      reportedModel: reportedModelOf(run), ...found,
    }];
  });
}

/** The model the engine itself said the run ran on. A switch the engine
 * accepted without naming the model is the id Hattera sent, which may be an
 * alias: not a report. */
export const reportedModelOf = (run: Pick<Run, "actualModel" | "actualSource">): string | null => (run.actualSource === "engine_reported" ? run.actualModel : null);

export const noMatchFacts = (): MatchFacts => ({
  steps: new Set(), chains: new Map(), groupSentBack: new Set(), fixedLater: new Set(), reported: new Map(), places: new Map(), testsKeptSince: null, ownChecksSeenSince: null,
});

/** The migration that comes with noticing it. A database without it has not
 * looked. */
const OWN_CHECKS_MIGRATION = "0098_evidence_own_checks";

/** Reads only. A database from before a migration lacks its records, which
 * then read as none. */
export function readMatchFacts(db: DatabaseSync): MatchFacts {
  const present = tablesOf(db, ["review_chains", "review_group_runs", "run_segments", "workspaces", "projects"]);
  const steps = new Map<string, { chainId: string; rework: boolean }>();
  const chains = new Map<string, OwnChain>();
  const groupSentBack = new Set<string>();
  // First: who reviewed is told by the models the engines reported.
  const reported = new Map<string, string[]>();
  if (present.has("run_segments")) {
    for (const row of db.prepare("SELECT DISTINCT run_id, model_actual FROM run_segments WHERE actual_source = 'engine_reported'").all() as Array<{ run_id: string; model_actual: string }>) {
      reported.set(row.run_id, [...(reported.get(row.run_id) ?? []), row.model_actual]);
    }
  }
  if (present.has("review_chains")) {
    for (const row of db.prepare("SELECT run_id, chain_id, step FROM review_runs").all() as Array<{ run_id: string; chain_id: string; step: string }>) {
      steps.set(row.run_id, { chainId: row.chain_id, rework: row.step === "rework" });
    }
    const reviewers = readReviewers(db, reported);
    const grouped = present.has("review_group_runs");
    // A run's own chain is keyed by the run; a group's has its own id.
    for (const row of db.prepare(`SELECT c.id, c.state,
        EXISTS (SELECT 1 FROM review_runs s WHERE s.chain_id = c.id AND s.step = 'rework') AS sent_back,
        EXISTS (SELECT 1 FROM review_findings f WHERE f.chain_id = c.id AND f.severity = 'blocking' AND f.fate = 'accepted-open') AS accepted_over
      FROM review_chains c ${grouped ? "WHERE c.group_id IS NULL" : ""}`).all() as Array<{ id: string; state: OwnChain["state"]; sent_back: number; accepted_over: number }>) {
      chains.set(row.id, { state: row.state, sentBack: Number(row.sent_back) === 1, acceptedOverFinding: Number(row.accepted_over) === 1, reviewer: reviewers.get(row.id) ?? null });
    }
    if (grouped) {
      for (const row of db.prepare("SELECT DISTINCT g.run_id FROM review_group_runs g JOIN review_runs s ON s.chain_id = g.chain_id AND s.step = 'rework'").all() as Array<{ run_id: string }>) {
        groupSentBack.add(row.run_id);
      }
    }
  }
  const fixedLater = new Set<string>();
  if (hasColumn(db, "runs", "fixes_run_id")) {
    for (const { id } of db.prepare("SELECT DISTINCT fixes_run_id AS id FROM runs WHERE fixes_run_id IS NOT NULL").all() as Array<{ id: string }>) {
      // A fix of a rework is a fix of the work that was sent back.
      const step = steps.get(id);
      fixedLater.add(step?.rework ? step.chainId : id);
    }
  }
  const places = new Map<string, { project: string; component: string }>();
  if (present.has("workspaces") && present.has("projects")) {
    for (const row of db.prepare(`SELECT r.id, coalesce(p.name, w.project_id) AS project, w.component_id FROM runs r
        JOIN workspaces w ON w.id = r.workspace_id LEFT JOIN projects p ON p.id = w.project_id`).all() as Array<{ id: string; project: string; component_id: string }>) {
      places.set(row.id, { project: row.project, component: row.component_id });
    }
  }
  const since = (name: string) => {
    const row = db.prepare("SELECT applied_at FROM migrations WHERE name = ?").get(name) as { applied_at: number } | undefined;
    return row ? Number(row.applied_at) : null;
  };
  return { steps: new Set(steps.keys()), chains, groupSentBack, fixedLater, reported, places, testsKeptSince: since("0094_check_rounds"), ownChecksSeenSince: since(OWN_CHECKS_MIGRATION) };
}

/** Who gave each chain's last verdict. */
function readReviewers(db: DatabaseSync, reported: MatchFacts["reported"]): Map<string, ReviewerKind> {
  type Side = { id: string; bot: string | null; model: string; actual: string | null };
  const side = (from: Side): ReviewSide => ({
    botId: from.bot, requestedModel: from.model, reportedModel: from.actual, seen: reported.get(from.id) ?? [],
  });
  const columns = (run: string, as: string) => `${run}.id AS ${as}_id, ${run}.bot_id AS ${as}_bot, json_extract(${run}.requested_json, '$.model') AS ${as}_model,
    CASE WHEN ${run}.actual_source = 'engine_reported' THEN ${run}.actual_model END AS ${as}_actual`;
  const rows = db.prepare(`SELECT s.chain_id, json_extract(s.diversity_json, '$.met') AS met, ${columns("w", "work")}, ${columns("r", "review")}
    FROM review_runs s JOIN runs w ON w.id = s.reviewed_run_id JOIN runs r ON r.id = s.run_id
    WHERE s.step = 'review' AND s.verdict IS NOT NULL ORDER BY s.round, s.rowid`).all() as Array<Record<string, string | number | null>>;
  const pick = (row: Record<string, string | number | null>, as: string) =>
    side({ id: row[`${as}_id`] as string, bot: row[`${as}_bot`] as string | null, model: row[`${as}_model`] as string, actual: row[`${as}_actual`] as string | null });
  return new Map(rows.map((row) => [row.chain_id as string, reviewerKind(pick(row, "work"), pick(row, "review"), row.met !== null && Number(row.met) === 0)]));
}

const noCounts = (): MatchCounts => ({ passed: 0, failed: 0, blocked: 0, notChecked: 0, selfReviewed: 0, workerFailed: 0 });

/** What the lead reads of an entry's past work: the counts, how many passes
 * rest on an independent review alone, and how much of it all ran on a model
 * the engine did not report. */
export interface EntryCounts extends MatchCounts {
  passedByReviewOnly: number;
  modelNotReported: number;
}

/** The counts of a pool entry's past work per role, as the lead reads them.
 * An entry stands for the model its newest run was reported to run on, so an
 * alias and the full id it stands for share their work, and an alias that
 * moved leaves the old model's behind. Runs asked for by the entry's name
 * whose engine reported no model are counted with it, and said
 * (`modelNotReported`). Null when no work of the role counts. */
export function countsByEntry(runs: readonly Run[], record: readonly MatchEntry[]): (key: PoolKey, roleId: string) => EntryCounts | null {
  const nowRuns = new Map<string, { at: number; model: string }>();
  const id = (key: PoolKey) => JSON.stringify([key.instanceId, key.model, key.variant]);
  for (const run of runs) {
    const model = reportedModelOf(run);
    if (model === null) continue;
    const entry = id({ instanceId: run.requested.instanceId, model: run.requested.model, variant: run.requested.variant ?? "" });
    if ((nowRuns.get(entry)?.at ?? -Infinity) <= run.createdAt) nowRuns.set(entry, { at: run.createdAt, model });
  }
  return (key, roleId) => {
    const model = nowRuns.get(id(key))?.model ?? key.model;
    const counts: EntryCounts = { ...noCounts(), passedByReviewOnly: 0, modelNotReported: 0 };
    let counted = false;
    for (const entry of record) {
      if (entry.roleId !== roleId || entry.instanceId !== key.instanceId || entry.variant !== key.variant) continue;
      if (entry.reportedModel === null ? entry.requestedModel !== key.model : entry.reportedModel !== model) continue;
      const count = MATCH_COUNT_OF[entry.outcome];
      if (count === null) continue;
      counts[count] += 1;
      if (entry.outcome === "self_reviewed") counts.selfReviewed += 1;
      if (count === "passed" && !entry.checkedBy.includes("tests")) counts.passedByReviewOnly += 1;
      if (entry.reportedModel === null) counts.modelNotReported += 1;
      counted = true;
    }
    return counted ? counts : null;
  };
}

/** "How models did": the record per model and kind of work, in name order
 * and never by result. Work whose engine reported no model is its own row
 * under what was asked for. */
export function modelRecord(record: readonly MatchEntry[], facts: Pick<MatchFacts, "testsKeptSince" | "ownChecksSeenSince">): ReportModelRecord {
  const rows = new Map<string, ReportModelRecordRow>();
  let underReview = 0;
  let notCounted = 0;
  for (const entry of record) {
    const count = MATCH_COUNT_OF[entry.outcome];
    if (count === null) {
      if (entry.outcome === "review_open") underReview += 1;
      else notCounted += 1;
      continue;
    }
    const requested = entry.reportedModel === null ? entry.requestedModel : null;
    const key = JSON.stringify([entry.instanceId, entry.reportedModel, requested, entry.variant, entry.roleId, entry.place]);
    const row = rows.get(key) ?? {
      instanceId: entry.instanceId, reportedModel: entry.reportedModel, requestedModel: requested, variant: entry.variant, roleId: entry.roleId, place: entry.place,
      ...noCounts(), passedByReviewOnly: 0, firstAt: entry.createdAt, lastAt: entry.createdAt,
    };
    row[count] += 1;
    if (entry.outcome === "self_reviewed") row.selfReviewed += 1;
    if (count === "passed" && !entry.checkedBy.includes("tests")) row.passedByReviewOnly += 1;
    row.firstAt = Math.min(row.firstAt, entry.createdAt);
    row.lastAt = Math.max(row.lastAt, entry.createdAt);
    rows.set(key, row);
  }
  const order = (row: ReportModelRecordRow) => [row.instanceId, row.reportedModel ?? row.requestedModel ?? "", row.variant, row.roleId ?? "", row.place?.project ?? "", row.place?.component ?? ""];
  return {
    rows: [...rows.values()].sort((a, b) => {
      const [left, right] = [order(a), order(b)];
      const at = left.findIndex((value, index) => value !== right[index]);
      return at < 0 ? 0 : left[at]!.localeCompare(right[at]!);
    }),
    underReview, notCounted, testsKeptSince: facts.testsKeptSince, ownChecksSeenSince: facts.ownChecksSeenSince,
  };
}
