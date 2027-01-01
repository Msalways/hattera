// The match record: for each piece of delegated work, the exact model that
// did it, the kind of work, and how the work turned out. It is the one
// definition of "good" for a model: a result counts only when something
// checked it. The lead's counts (lead-routing.ts routerWorld) and the
// owner's "How models did" (report.ts) both read it.
//
// Derived on read from what the runs, their review chains, their segments
// and their work copies already store. No second store: a review that ends
// later, or the owner marking a result wrong, shows at the next read, and a
// run from before check states were kept reads as not checked, never as a
// guess about what a check would have said.
//
// Nothing here picks a model, ranks one or draws a conclusion; the one thing
// that does is learned-levels.ts.
import type { DatabaseSync } from "node:sqlite";

import { isUnsettled, noTestRan, UNSETTLED_KINDS, type CheckState, type UnsettledState } from "../../shared/check-state.ts";
import {
  isLevel, LEVELS, MATCH_COUNT_OF, type Level, type MatchCheckedBy, type MatchCounts, type MatchOutcome, type ModelIdentity, type NotCheckedOutcome, type PoolKey, type ReportModelRecord, type ReportModelRecordRow,
} from "../../shared/routing.ts";
import { hasColumn, tablesOf } from "../hdb/sql.ts";
import type { DelegatedResult } from "./delegate.ts";
import { CHECKS_FAILED_CLASS, WORKER_FAILURE_CLASSES } from "./failures.ts";
import { NOTHING_KNOWN, notKnown, sameModel, type NameStandsFor } from "./model-identity.ts";
import { readTurns, reportedHere, type Independence, type Turn } from "./independence.ts";
import type { LevelRaise } from "./levels.ts";
import { reviewerOf } from "./makers.ts";
import { whoMade } from "../workspaces/commit-store.ts";
import { createRunStore, UNFINISHED, type Run } from "./runs.ts";

/** A review chain that judged this run's work alone. */
interface OwnChain {
  state: "pending" | "passed" | "blocked" | "unreviewed";
  /** It sent the work back: a rework was asked for. */
  sentBack: boolean;
  /** Someone accepted the work over a blocking finding still open. */
  acceptedOverFinding: boolean;
  /** Its last verdict was "approve". A chain passes when no blocking finding
   * is open, also on "changes" with minor findings alone. */
  approved: boolean;
  /** Who gave its last verdict; null when it has none. */
  reviewer: Independence | null;
}

const standsFor = ({ model, identity }: Pick<Turn, "model" | "identity">): NameStandsFor => ({ identity, resolvesTo: model });

/** Whether two turns are known to have run on one model: by identity, or on
 * one account by what was reported there. */
const knownSame = (a: Turn, b: Turn): boolean => sameModel(a.identity, b.identity) === "yes"
  || (a.model !== null && b.model !== null && a.instanceId === b.instanceId && reportedHere(a.model, standsFor(a), { model: b.model, identity: b.identity }));

/** The model a run's work is put down to: the last its engine reported, when
 * every turn is known to have run on it. `several`: turns reported ids that
 * are not known to be one model. */
interface RanOn extends Turn {
  several: boolean;
}

function ranOn(run: Pick<Run, "id" | "requested" | "actualModel" | "actualSource" | "modelIdentity">, facts: Pick<MatchFacts, "turns">): RanOn {
  const { instanceId } = run.requested;
  return modelOfTurns(instanceId, facts.turns.get(run.id) ?? [{ instanceId, model: run.actualSource === "engine_reported" ? run.actualModel : null, identity: run.modelIdentity }]);
}

function modelOfTurns(instanceId: string, turns: readonly Turn[]): RanOn {
  const told = turns.filter((turn) => turn.model !== null);
  const last = told.at(-1);
  const several = last !== undefined && told.some((turn) => !knownSame(turn, last));
  return last && !several && told.length === turns.length ? { ...last, several } : { instanceId, model: null, identity: notKnown("not-reported"), several };
}

/** What the rounds of the project's tests Hattera ran for a run showed. */
export interface TestedCommits {
  commits: ReadonlyMap<string, { failed: boolean; passed: boolean }>;
  /** The failure no later round cleared, or null. */
  standing: TestFailure | null;
}
type TestFailure = "tests_failed" | "tests_disagreed";

/** Reads a run's rounds in order. A failure stands until a later round
 * passes on another commit, which is the worker having fixed it. A commit
 * nobody tested, or a round that could not run, clears nothing. Nor does a
 * pass on the commit that failed: one content cannot both fail and pass, so
 * that is a flaky or altered check (`tests_disagreed`). */
export function readRounds(rounds: readonly { sha: string; kind: string }[]): TestedCommits {
  const commits = new Map<string, { failed: boolean; passed: boolean }>();
  let open = new Set<string>();
  for (const { sha, kind } of rounds) {
    const commit = commits.get(sha) ?? { failed: false, passed: false };
    if (kind === "failed") {
      commit.failed = true;
      open.add(sha);
    } else if (kind === "passed") {
      commit.passed = true;
      open = new Set([...open].filter((failed) => failed === sha));
    }
    commits.set(sha, commit);
  }
  const standing = open.size === 0 ? null : [...open].every((sha) => commits.get(sha)!.passed) ? "tests_disagreed" : "tests_failed";
  return { commits, standing };
}

/** Whose commits a run's result is. */
interface CopyHistory {
  /** None of them is the run's own. */
  nothingNew: boolean;
  /** Some of its commits another model, or somebody else, may have made. */
  othersWork: boolean;
}

/** What the record reads about runs beyond the run itself. */
export interface MatchFacts {
  /** Runs that are a review or a rework of other work. */
  steps: ReadonlySet<string>;
  chains: ReadonlyMap<string, OwnChain>;
  /** Runs covered by a review of their group that sent the group's work
   * back or blocked it, also when a later head passed: whose part was at fault is not known. */
  groupSentBack: ReadonlySet<string>;
  /** Runs whose work a check stopped only because their brief can be read two
   * ways: which reading the work should have done was not settled. */
  briefUnclear: ReadonlySet<string>;
  /** Runs whose delivered work a later run was delegated to fix. */
  fixedLater: ReadonlySet<string>;
  /** Each run's turns in order. A switch the engine accepted without naming
   * the model is no report. */
  turns: ReadonlyMap<string, readonly Turn[]>;
  /** What Hattera's rounds of tests showed, whichever result was kept. */
  tested: ReadonlyMap<string, TestedCommits>;
  /** What merging a run's work showed, when only that found that it changed
   * its own checks: the merge's round is kept with the run, for the work
   * copy it was merged into. */
  merges: ReadonlyMap<string, UnsettledState["kind"]>;
  copies: ReadonlyMap<string, CopyHistory>;
  /** The project and component of the run's work copy, when it had one. */
  places: ReadonlyMap<string, { project: string; component: string }>;
  /** The level each run's work was at, by its decision. */
  levels: ReadonlyMap<string, Level>;
  /** Where results started a run's work at a harder level, by its decision. */
  learnedRaises: ReadonlyMap<string, LevelRaise>;
  /** Runs whose own review has a blocking finding that held: not taken back
   * after the worker disputed it, not accepted as it is, and about the work,
   * not about its brief. */
  faultHeld: ReadonlySet<string>;
  /** When Hattera began keeping test results with a run (migration 0094);
   * null on a database from before it. */
  testsKeptSince: number | null;
  /** When Hattera began to keep whether anything but its own checks judged
   * the work, and each turn's model (migration 0101); null when it does not
   * yet. */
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
   * reported none on some turn, or more than one over the run. Never a copy
   * of the request. */
  reportedModel: string | null;
  /** Which model that is. */
  identity: ModelIdentity;
  outcome: MatchOutcome;
  checkedBy: MatchCheckedBy[];
}

type RunFacts = Pick<Run, "leadRead" | "id" | "kind" | "status" | "failureClass" | "result" | "reviewState" | "markedWrong" | "requested" | "actualModel" | "actualSource" | "modelIdentity">;

const resultOf = (run: Pick<Run, "result">) => (run.result ?? null) as Partial<DelegatedResult> | null;

/** Every field a pass can carry. A pass with one that is not here says
 * something this record has not learned to read, so it is not taken as a
 * pass; the type makes a new field a decision to take here. */
const PASS_FIELDS: Record<keyof Extract<CheckState, { kind: "passed" }>, true> = { kind: true, sha: true, commands: true, notCovered: true, coverageUnknown: true, onlyChecks: true, ownChecks: true, startChecks: true };

/** What Hattera's own run of the project's tests said about the result.
 * `partly`: they passed, and some changed file was covered by none of them,
 * or which files they cover is not known; a pass like that can leave the
 * whole change untested. Work that changed what judges it and did not pass
 * the checks it started with keeps the name of its state. A pass is one only
 * when something the work could not change judged it: Hattera looked, more
 * than its checks was changed, and where the checks it started with were run
 * again, a test was among them. Null when they said nothing: not run, could
 * not run, or a state not known here. */
type TestsSaid = "passed" | "partly" | "failed" | "own_checks_not_seen" | UnsettledState["kind"];
function testsSaid(state: CheckState | undefined): TestsSaid | null {
  if (state?.kind === "failed") return "failed";
  if (isUnsettled(state)) return state.kind;
  if (state?.kind !== "passed" || noTestRan(state.commands)) return null;
  if (!Object.keys(state).every((field) => Object.hasOwn(PASS_FIELDS, field))) return null;
  if (state.onlyChecks === undefined) return "own_checks_not_seen";
  const { startChecks } = state;
  const again = startChecks?.commands.some((command) => command.kind === "test" && command.outcome === "passed");
  if (state.onlyChecks || (startChecks ? !again : state.ownChecks)) return "own_checks_changed";
  return state.notCovered || state.coverageUnknown ? "partly" : "passed";
}

/** The test failure on the commit the run's result is stamped with, if any.
 * Who asked for a round, the gate or the worker itself, is not stored, so
 * both are read alike. */
function failedAtEnd(run: Pick<Run, "id" | "result">, facts: MatchFacts): TestFailure | null {
  const result = resultOf(run);
  const end = facts.tested.get(run.id)?.commits.get(result?.workspace?.headSha ?? "");
  if (end?.failed) return end.passed ? "tests_disagreed" : "tests_failed";
  return testsSaid(result?.checkState) === "failed" ? "tests_failed" : null;
}

const MISSES: ReadonlySet<keyof MatchCounts | null> = new Set(["failed", "blocked", "workerFailed"]);

/** How one piece of delegated work turned out, or null when the run is none
 * (another kind of run, a review or rework step) or has not ended. */
export function matchOutcome(run: RunFacts, facts: MatchFacts): Pick<MatchEntry, "outcome" | "checkedBy"> | null {
  const found = outcomeOf(run, facts);
  // Two models worked on it: what went well is neither's, and what went
  // wrong is still a fact, kept under what was asked for (matchRecord).
  return found && ranOn(run, facts).several && !MISSES.has(MATCH_COUNT_OF[found.outcome]) ? { outcome: "not_counted", checkedBy: [] } : found;
}

function outcomeOf(run: RunFacts, facts: MatchFacts): Pick<MatchEntry, "outcome" | "checkedBy"> | null {
  if (run.kind !== "delegation" || facts.steps.has(run.id)) return null;
  const said = (outcome: MatchOutcome, ...checkedBy: MatchCheckedBy[]) => ({ outcome, checkedBy });
  const own = testsSaid(resultOf(run)?.checkState);
  const unsettled = (UNSETTLED_KINDS as readonly unknown[]).includes(own);
  // What the merge found out, where the result does not already say it.
  const tests = own === "failed" || unsettled ? own : facts.merges.get(run.id) ?? own;
  if (UNFINISHED.includes(run.status)) return null;
  const ended = run.status === "succeeded" || run.status === "completed_with_held";
  /** A failure on an earlier commit that no later round cleared. */
  const standing = facts.tested.get(run.id)?.standing ?? null;
  // Before how the run ended: what the worker said, or what stopped it
  // after, never takes back a failure Hattera saw.
  const failure = failedAtEnd(run, facts) ?? (ended ? null : standing);
  if (failure) return said(failure, "tests");
  if (run.status === "failed" && run.failureClass === CHECKS_FAILED_CLASS) return said("not_checked");
  if (run.status === "failed" && run.failureClass === WORKER_FAILURE_CLASSES.failed) return said("worker_failed");
  if (!ended) return said("not_counted");

  const chain = facts.chains.get(run.id);
  // The run's own state is also what a review of its group left it in.
  const unclear = facts.briefUnclear.has(run.id);
  if (!unclear && (run.reviewState === "blocked" || chain?.state === "blocked")) return said("review_blocked", "review");
  if (run.markedWrong !== null) return said("found_wrong", "person");
  if (facts.fixedLater.has(run.id)) return said("found_wrong", "later_fix");
  if (run.reviewState === "pending" || chain?.state === "pending") return said("review_open");
  if (chain?.acceptedOverFinding) return said("overridden", "review");
  // The lead is another bot than the maker: what it sent back was found wrong
  // as much as what a checker sent back.
  if (chain?.sentBack || run.leadRead === "sent_back") return said("reworked", "review");
  // The brief was at fault, not the work: no word on the model either way.
  if (unclear) return said("not_counted");
  // The record compares models, so only another model's word counts in it: a
  // review by the model that did the work holds for the work, and is counted
  // apart here.
  const reviewPassed = chain?.state === "passed" && chain.approved && chain.reviewer === "independent";
  // The work is judged as it ended: a failure of an earlier commit stands
  // only while nothing has judged the last one.
  if (standing && !reviewPassed && !unsettled) return said(standing, "tests");
  if (facts.groupSentBack.has(run.id)) return said("group_sent_back");
  // How many files the run's work copy changed; undefined without a stamp.
  const changed = resultOf(run)?.workspace?.diff.files;
  const copy = facts.copies.get(run.id);
  // Tests that pass on no change, or on work its worker calls partial, do
  // not say that work was done.
  const testsPassed = tests === "passed" && (changed ?? 0) > 0 && resultOf(run)?.status !== "partial";
  if (testsPassed || reviewPassed) {
    // The change that passed is the one the run before it left.
    if ((changed ?? 0) > 0 && copy?.nothingNew) return said("nothing_changed");
    if ((changed ?? 0) > 0 && copy?.othersWork) return said("others_work");
    return said("passed", ...(testsPassed ? ["tests" as const] : []), ...(reviewPassed ? ["review" as const] : []));
  }
  if (chain?.state === "passed") return said(!chain.approved && chain.reviewer !== null ? "changes_asked" : chain.reviewer === "same" ? "self_reviewed" : "reviewer_unknown");
  if (tests === "own_checks_not_seen" || tests === "own_checks_changed" || tests === "start_checks_failed") return said(tests);
  if (tests === "partly") return said("partly_tested");
  if (tests === "passed" && changed === 0) return said("nothing_changed");
  if (chain?.state === "unreviewed") return said("unreviewed");
  return said(tests === "passed" && resultOf(run)?.status === "partial" ? "partial_work" : "not_checked");
}

/** Whether something other than the worker found this run's own result wrong:
 * a review that sent it back or blocked it (`sentBack`), the project's tests
 * on the result it ended with, a person or a later fix. What the worker said
 * of itself is no check, and neither are tests that failed on the way of a
 * run that something stopped. */
export function failedACheck(run: RunFacts, facts: MatchFacts, sentBack: boolean): boolean {
  if (sentBack || run.leadRead === "sent_back" || run.markedWrong !== null || facts.fixedLater.has(run.id)) return true;
  if (failedAtEnd(run, facts)) return true;
  const ended = run.status === "succeeded" || run.status === "completed_with_held";
  return ended && ["tests_failed", "tests_disagreed"].includes(outcomeOf(run, facts)?.outcome ?? "");
}

/** The record of these runs' work, in the runs' order. */
export function matchRecord(runs: readonly Run[], facts: MatchFacts): MatchEntry[] {
  return runs.flatMap((run) => {
    const found = matchOutcome(run, facts);
    if (!found) return [];
    const { model, identity } = ranOn(run, facts);
    return [{
      runId: run.id, createdAt: run.createdAt, roleId: run.roleId, place: facts.places.get(run.id) ?? null,
      instanceId: run.requested.instanceId, requestedModel: run.requested.model, variant: run.requested.variant ?? "",
      reportedModel: model, identity, ...found,
    }];
  });
}

export const noMatchFacts = (): MatchFacts => ({
  steps: new Set(), chains: new Map(), groupSentBack: new Set(), briefUnclear: new Set(), fixedLater: new Set(), turns: new Map(), tested: new Map(), merges: new Map(), copies: new Map(), places: new Map(), levels: new Map(), learnedRaises: new Map(), faultHeld: new Set(), testsKeptSince: null, ownChecksSeenSince: null,
});

/** The migration from which on it is kept. A database without it has not
 * looked. */
export const OWN_CHECKS_MIGRATION = "0101_turn_model_identity";

/** SQL: the blocking findings `which` selects say only that the brief can be
 * read two ways (0111), which is no word on the work. */
export const onlyUnclear = (which: string): string => `(EXISTS (SELECT 1 FROM review_findings f WHERE ${which} AND f.severity = 'blocking' AND f.for_lead = 'unclear')
  AND NOT EXISTS (SELECT 1 FROM review_findings f WHERE ${which} AND f.severity = 'blocking' AND f.for_lead IS NOT 'unclear'))`;

/** Reads only. A database from before a migration lacks its records, which
 * then read as none. */
export function readMatchFacts(db: DatabaseSync): MatchFacts {
  const present = tablesOf(db, ["review_chains", "review_group_runs", "run_segments", "workspaces", "projects", "check_rounds"]);
  const steps = new Map<string, { chainId: string; rework: boolean }>();
  const chains = new Map<string, OwnChain>();
  const groupSentBack = new Set<string>();
  const briefUnclear = new Set<string>();
  const turns = present.has("run_segments") ? readTurns(db) : new Map<string, Turn[]>();
  if (present.has("review_chains")) {
    for (const row of db.prepare("SELECT run_id, chain_id, step FROM review_runs").all() as Array<{ run_id: string; chain_id: string; step: string }>) {
      steps.set(row.run_id, { chainId: row.chain_id, rework: row.step === "rework" });
    }
    const reviewers = readReviewers(db);
    const grouped = present.has("review_group_runs");
    const marked = hasColumn(db, "review_findings", "for_lead");
    if (marked) {
      const stopped = `c.state = 'blocked' AND ${onlyUnclear("f.chain_id = c.id AND f.fate IN ('open', 'accepted-open') AND NOT EXISTS (SELECT 1 FROM review_findings l WHERE l.repeats = f.id)")}`;
      for (const { id } of db.prepare(`SELECT c.id FROM review_chains c WHERE ${stopped}${grouped ? ` AND c.group_id IS NULL
          UNION SELECT g.run_id FROM review_group_runs g JOIN review_chains c ON c.id = g.chain_id WHERE ${stopped}` : ""}`).all() as Array<{ id: string }>) briefUnclear.add(id);
    }
    // A run's own chain is keyed by the run; a group's has its own id.
    for (const row of db.prepare(`SELECT c.id, c.state,
        EXISTS (SELECT 1 FROM review_runs s WHERE s.chain_id = c.id AND s.step = 'rework') AS sent_back,
        EXISTS (SELECT 1 FROM review_findings f WHERE f.chain_id = c.id AND f.severity = 'blocking' AND f.fate = 'accepted-open'${marked ? " AND f.for_lead IS NOT 'unclear'" : ""}) AS accepted_over
      FROM review_chains c ${grouped ? "WHERE c.group_id IS NULL" : ""}`).all() as Array<{ id: string; state: OwnChain["state"]; sent_back: number; accepted_over: number }>) {
      chains.set(row.id, { state: row.state, sentBack: Number(row.sent_back) === 1, acceptedOverFinding: Number(row.accepted_over) === 1, reviewer: reviewers.get(row.id)?.kind ?? null, approved: reviewers.get(row.id)?.approved ?? false });
    }
    if (grouped) {
      for (const row of db.prepare(`SELECT DISTINCT g.run_id FROM review_group_runs g JOIN review_chains c ON c.id = g.chain_id
          WHERE c.state = 'blocked' OR EXISTS (SELECT 1 FROM review_runs s WHERE s.chain_id = c.id AND s.step = 'rework')`).all() as Array<{ run_id: string }>) {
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
  const tested = present.has("check_rounds") ? readTested(db) : new Map();
  const merges = present.has("check_rounds") && present.has("workspaces") ? readMerges(db) : new Map();
  const since = (name: string) => {
    const row = db.prepare("SELECT applied_at FROM migrations WHERE name = ?").get(name) as { applied_at: number } | undefined;
    return row ? Number(row.applied_at) : null;
  };
  const copies = present.has("workspaces") && present.has("run_segments") ? readCopies(db, turns, since("0105_commit_makers")) : new Map();
  return { steps: new Set(steps.keys()), chains, groupSentBack, briefUnclear, fixedLater, turns, tested, merges, copies, places, levels: readLevels(db), learnedRaises: readLearnedRaises(db), faultHeld: present.has("review_chains") ? readFaultHeld(db) : new Set(), testsKeptSince: since("0094_check_rounds"), ownChecksSeenSince: since(OWN_CHECKS_MIGRATION) };
}

/** The latest merge of each run's work that found so, as Needs you reads it
 * (needs-you/own-checks.ts). */
function readMerges(db: DatabaseSync): Map<string, UnsettledState["kind"]> {
  const kinds = UNSETTLED_KINDS.map((kind) => `'${kind}'`).join(", ");
  const rows = db.prepare(`SELECT c.run_id, json_extract(c.state_json, '$.kind') AS kind FROM check_rounds c JOIN runs r ON r.id = c.run_id
    WHERE c.workspace_id IS NOT r.workspace_id AND json_extract(c.state_json, '$.kind') IN (${kinds}) ORDER BY c.rowid`).all() as Array<{ run_id: string; kind: UnsettledState["kind"] }>;
  return new Map(rows.map((row) => [row.run_id, row.kind]));
}

function readTested(db: DatabaseSync): Map<string, TestedCommits> {
  const rounds = new Map<string, { sha: string; kind: string }[]>();
  for (const row of db.prepare("SELECT run_id, sha, json_extract(state_json, '$.kind') AS kind FROM check_rounds ORDER BY rowid").all() as Array<{ run_id: string; sha: string; kind: string }>) {
    rounds.set(row.run_id, [...(rounds.get(row.run_id) ?? []), row]);
  }
  return new Map([...rounds].map(([runId, found]) => [runId, readRounds(found)]));
}

/** Whose commits each run's result is, by the one derivation the reviews use
 * (commit-makers.ts whoMade). A result whose commits are not recorded, or that
 * holds one nobody accounts for, may be somebody else's work. A run that was
 * over before commits were recorded (0105) is read by its place in its work
 * copy's history, as it always was: the runs there in the order of their
 * first turns. One with no stamp may have left commits; in an integration, and
 * in a folder Hattera adopted, the commits are other runs' or the owner's. */
function readCopies(db: DatabaseSync, turns: MatchFacts["turns"], recordedSince: number | null): Map<string, CopyHistory> {
  const rows = db.prepare(`SELECT r.id, r.workspace_id, w.purpose = 'integration' OR w.authority = 'adopted' AS shared,
      json_extract(r.requested_json, '$.instanceId') AS instance_id, json_extract(r.requested_json, '$.model') AS requested,
      json_extract(r.result_json, '$.workspace.headSha') AS head, json_extract(r.result_json, '$.workspace.diff.files') AS files, s.last
    FROM runs r JOIN workspaces w ON w.id = r.workspace_id AND w.purpose <> 'review'
      JOIN (SELECT run_id, min(rowid) AS first, max(CASE status WHEN 'running' THEN NULL ELSE ended_at END) AS last FROM run_segments GROUP BY run_id) s ON s.run_id = r.id
    ORDER BY s.first`).all() as Array<{
    id: string; workspace_id: string; shared: number; instance_id: string; requested: string; head: string | null; files: number | null; last: number | null;
  }>;
  type Maker = RanOn & { selection: string };
  const makers = new Map(rows.map((row): [string, Maker] => [row.id, { ...modelOfTurns(row.instance_id, turns.get(row.id) ?? []), selection: JSON.stringify([row.instance_id, row.requested]) }]));
  /** Where neither run's model is known, the same pick is all there is. */
  const same = (a: Maker, b: Maker) => (a.model === null && b.model === null ? !a.several && !b.several && a.selection === b.selection : knownSame(a, b));
  const made = whoMade(db);
  const copies = new Map<string, CopyHistory>();
  const held = new Map<string, { head: string | null; makers: Maker[] }>();
  for (const row of rows) {
    const maker = makers.get(row.id)!;
    const work = made.get(row.id);
    if (work) {
      const others = work.runs.filter((run) => run !== row.id).map((run) => makers.get(run));
      copies.set(row.id, { nothingNew: !work.unknown && !work.runs.includes(row.id), othersWork: work.unknown || work.owner || others.some((other) => !other || !same(other, maker)) });
    } else if (recordedSince === null || (row.last !== null && row.last < recordedSince)) {
      const before = held.get(row.workspace_id);
      const nothingNew = before !== undefined && row.head !== null && row.head === before.head;
      copies.set(row.id, { nothingNew, othersWork: Number(row.shared) === 1 || (before?.makers ?? []).some((other) => !same(other, maker)) });
      const left = [...(before?.makers ?? [])];
      if (!nothingNew && (row.files === null || Number(row.files) > 0)) left.push(maker);
      held.set(row.workspace_id, { head: row.head, makers: left });
    } else copies.set(row.id, { nothingNew: false, othersWork: true });
  }
  return copies;
}

/** Whether each chain's last verdict was an independent review's (makers.ts,
 * the one answer), and whether it approved. A group's chain is not read. */
function readReviewers(db: DatabaseSync): Map<string, { kind: Independence; approved: boolean }> {
  const grouped = hasColumn(db, "review_chains", "group_id");
  const rows = db.prepare(`SELECT s.chain_id, s.run_id, s.verdict FROM review_runs s JOIN review_chains c ON c.id = s.chain_id
    WHERE s.step = 'review' AND s.verdict IS NOT NULL ${grouped ? "AND c.group_id IS NULL" : ""} ORDER BY s.round, s.rowid`).all() as Array<{ chain_id: string; run_id: string; verdict: string }>;
  const runs = createRunStore({ db, bootId: "read" });
  return new Map([...new Map(rows.map((row) => [row.chain_id, row])).values()]
    .map((row) => [row.chain_id, { kind: reviewerOf(db, runs, row.run_id)?.independence ?? "unconfirmed", approved: row.verdict === "approve" }]));
}

/** The level each run's work was at, by its decision; a run with none has no
 * level decided for it. */
function readLevels(db: DatabaseSync): Map<string, Level> {
  if (!hasColumn(db, "route_decisions", "work_level")) return new Map();
  const rows = db.prepare("SELECT r.id, d.work_level AS level FROM runs r JOIN route_decisions d ON d.id = r.route_decision_id WHERE d.work_level IS NOT NULL").all() as Array<{ id: string; level: string }>;
  return new Map(rows.flatMap((row) => (isLevel(row.level) ? [[row.id, row.level]] : [])));
}

function readLearnedRaises(db: DatabaseSync): MatchFacts["learnedRaises"] {
  if (!hasColumn(db, "route_decisions", "raised_json")) return new Map();
  const rows = db.prepare("SELECT r.id, d.raised_json AS raised FROM runs r JOIN route_decisions d ON d.id = r.route_decision_id WHERE d.raised_json IS NOT NULL").all() as Array<{ id: string; raised: string }>;
  return new Map(rows.flatMap((row) => (JSON.parse(row.raised) as LevelRaise[]).map((raise) => [row.id, raise] as const)));
}

/** A group's chain is left out: whose part was at fault is not known. */
function readFaultHeld(db: DatabaseSync): Set<string> {
  const rows = db.prepare(`SELECT DISTINCT c.id FROM review_chains c JOIN review_findings f ON f.chain_id = c.id
    WHERE f.severity = 'blocking' AND f.fate IN ('open', 'fixed')${hasColumn(db, "review_findings", "for_lead") ? " AND f.for_lead IS NULL" : ""}
      ${hasColumn(db, "review_chains", "group_id") ? "AND c.group_id IS NULL" : ""}`).all() as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

const noCounts = (): MatchCounts => ({ passed: 0, failed: 0, blocked: 0, notChecked: 0, workerFailed: 0 });

/** What the lead reads of an entry's past work: the counts, how many passes
 * rest on an independent review alone, and how much of it all ran on a model
 * the engine did not report. */
export interface EntryCounts extends MatchCounts {
  passedByReviewOnly: number;
  /** Of `notChecked`: work only its own bot or model reviewed. */
  selfReviewed: number;
  modelNotReported: number;
}

/** The counts of a pool entry's past work per role, as the lead reads them.
 * An entry stands for the model its newest run was reported to run on, so an
 * alias and the full id it stands for share their work, and an alias that
 * moved leaves the old model's behind. Runs asked for by the entry's name
 * whose engine reported no one model are counted with it, and said
 * (`modelNotReported`). Null when no work of the role counts. */
export function countsByEntry(runs: readonly Run[], record: readonly MatchEntry[], facts: Pick<MatchFacts, "turns">): (key: PoolKey, roleId: string) => EntryCounts | null {
  const standsNow = modelsNow(runs, facts);
  return (key, roleId) => {
    const stands = standsNow(key);
    const counts: EntryCounts = { ...noCounts(), passedByReviewOnly: 0, selfReviewed: 0, modelNotReported: 0 };
    let counted = false;
    for (const entry of record) {
      if (entry.roleId !== roleId || entry.instanceId !== key.instanceId || entry.variant !== key.variant) continue;
      // Without a model it is counted with the entry it was asked for by.
      if (entry.reportedModel === null ? entry.requestedModel !== key.model : !reportedHere(key.model, stands, { model: entry.reportedModel, identity: entry.identity })) continue;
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

/** The model each pool entry stands for: the one its newest run was reported
 * to run on. */
export function modelsNow(runs: readonly Run[], facts: Pick<MatchFacts, "turns">): (key: PoolKey) => NameStandsFor {
  const nowRuns = new Map<string, { at: number; stands: NameStandsFor }>();
  const id = (key: PoolKey) => JSON.stringify([key.instanceId, key.model, key.variant]);
  for (const run of runs) {
    const ran = ranOn(run, facts);
    if (ran.model === null) continue;
    const entry = id({ instanceId: run.requested.instanceId, model: run.requested.model, variant: run.requested.variant ?? "" });
    if ((nowRuns.get(entry)?.at ?? -Infinity) <= run.createdAt) nowRuns.set(entry, { at: run.createdAt, stands: standsFor(ran) });
  }
  return (key) => nowRuns.get(id(key))?.stands ?? NOTHING_KNOWN(key);
}

/** The counts of a role's work at a level, whatever model did it; null when
 * none counts. */
export function countsByLevel(record: readonly MatchEntry[], facts: Pick<MatchFacts, "levels">): (roleId: string, level: Level) => MatchCounts | null {
  const found = new Map<string, MatchCounts>();
  const key = (roleId: string | null, level: Level | null) => JSON.stringify([roleId, level]);
  for (const entry of record) {
    const count = MATCH_COUNT_OF[entry.outcome];
    const level = facts.levels.get(entry.runId);
    if (count === null || !level) continue;
    const counts = found.get(key(entry.roleId, level)) ?? noCounts();
    counts[count] += 1;
    found.set(key(entry.roleId, level), counts);
  }
  return (roleId, level) => found.get(key(roleId, level)) ?? null;
}

/** The same record per level, hardest first, so that a level which often fails
 * shows; work no level was decided for comes last. Levels with none are left
 * out. */
function levelRows(record: readonly MatchEntry[], facts: Pick<MatchFacts, "levels">): ReportModelRecord["levels"] {
  const rows = new Map<Level | null, MatchCounts>();
  for (const entry of record) {
    const count = MATCH_COUNT_OF[entry.outcome];
    if (count === null) continue;
    const level = facts.levels.get(entry.runId) ?? null;
    const counts = rows.get(level) ?? noCounts();
    counts[count] += 1;
    rows.set(level, counts);
  }
  return [...LEVELS, null].flatMap((level) => { const counts = rows.get(level); return counts ? [{ level, ...counts }] : []; });
}

/** "How models did": the record per model and kind of work, in name order
 * and never by result. A model reported by two names is one row, under the
 * first of them here. Work whose engine reported no model is its own row
 * under what was asked for. */
export function modelRecord(record: readonly MatchEntry[], facts: Pick<MatchFacts, "testsKeptSince" | "ownChecksSeenSince" | "levels">): ReportModelRecord {
  const groups = new Map<string, Array<{ row: ReportModelRecordRow; ran: Turn }>>();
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
    const key = JSON.stringify([entry.instanceId, requested, entry.variant, entry.roleId, entry.place]);
    const group = groups.get(key) ?? [];
    groups.set(key, group);
    const ran: Turn = { instanceId: entry.instanceId, model: entry.reportedModel, identity: entry.identity };
    let found = group.find((other) => ran.model === null || knownSame(other.ran, ran));
    if (!found) {
      found = { ran, row: {
        instanceId: entry.instanceId, reportedModel: entry.reportedModel, requestedModel: requested, variant: entry.variant, roleId: entry.roleId, place: entry.place,
        ...noCounts(), passedByReviewOnly: 0, notCheckedWhy: {}, firstAt: entry.createdAt, lastAt: entry.createdAt,
      } };
      group.push(found);
    }
    const { row } = found;
    row[count] += 1;
    if (count === "notChecked") {
      const why = entry.outcome as NotCheckedOutcome;
      row.notCheckedWhy[why] = (row.notCheckedWhy[why] ?? 0) + 1;
    }
    if (count === "passed" && !entry.checkedBy.includes("tests")) row.passedByReviewOnly += 1;
    row.firstAt = Math.min(row.firstAt, entry.createdAt);
    row.lastAt = Math.max(row.lastAt, entry.createdAt);
  }
  const order = (row: ReportModelRecordRow) => [row.instanceId, row.reportedModel ?? row.requestedModel ?? "", row.variant, row.roleId ?? "", row.place?.project ?? "", row.place?.component ?? ""];
  return {
    rows: [...groups.values()].flat().map(({ row }) => row).sort((a, b) => {
      const [left, right] = [order(a), order(b)];
      const at = left.findIndex((value, index) => value !== right[index]);
      return at < 0 ? 0 : left[at]!.localeCompare(right[at]!);
    }),
    levels: levelRows(record, facts), underReview, notCounted, testsKeptSince: facts.testsKeptSince, ownChecksSeenSince: facts.ownChecksSeenSince,
  };
}
