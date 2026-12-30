// The match record: a result counts only when something checked it. The
// rules over plain records, then the same read from a real hattera.db. No
// engine and no server.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { UNSETTLED_KINDS, type CheckState } from "../../shared/check-state.ts";
import { MATCH_COUNT_OF, type KnownModel, type MatchOutcome, type ModelIdentity } from "../../shared/routing.ts";
import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import { HDB_FILE_NAME, openHdb, type Hdb } from "../hdb/open.ts";
import { ASSURANCE_WINDOW, buildReportFixture } from "../testing/routing-report-fixture.ts";
import { countsByEntry, matchOutcome, matchRecord, modelRecord, noMatchFacts, OWN_CHECKS_MIGRATION, readMatchFacts, readRounds, type MatchFacts } from "./match-record.ts";
import { createCommitStore } from "../workspaces/commit-store.ts";
import { reviewerKind, type Independence, type ReviewSide, type Turn } from "./independence.ts";
import { notKnown } from "./model-identity.ts";
import { createPoolStore } from "./pool.ts";
import { candidateId, previewText, routerWorld } from "./lead-routing.ts";
import { UNKNOWN_HEADROOM } from "./router.ts";
import { DOING_ASSURANCE } from "./assurance.ts";
import { createRunStore, type Run } from "./runs.ts";

const SHA = "a".repeat(40);
const stamp = (headSha: string, files = 2, workspaceId = "w") => ({ workspaceId, purpose: "slice", branch: "b", headSha, diff: { files, added: files, removed: 0 } });
const command = (outcome: "passed" | "failed" | "skipped", kind: "test" | "lint" = "test") => ({ kind, command: "check", outcome });
const PASSED: CheckState = { kind: "passed", sha: SHA, commands: [command("passed")], onlyChecks: false };
/** As kept before Hattera kept that it had looked. */
const UNSEEN: CheckState = { kind: "passed", sha: SHA, commands: [command("passed")] };
const FAILED: CheckState = { kind: "failed", sha: SHA, commands: [command("failed")] };
const OWN = { count: 1, files: [{ path: "a.test.ts", why: "edited" as const }] };
const started = (outcome: "passed" | "failed" | "no_verdict", ran: "passed" | "failed" | "skipped" = "passed") => ({ outcome, base: SHA, tree: SHA, commands: [command(ran)] });
const OWN_CHANGED: CheckState = { kind: "own_checks_changed", sha: SHA, commands: [command("passed")], ownChecks: OWN };
const START_FAILED: CheckState = { kind: "start_checks_failed", sha: SHA, commands: [command("passed")], ownChecks: OWN, startChecks: started("failed", "failed") };
const model = (maker: string, id: string, more: Partial<KnownModel> = {}): KnownModel => ({ known: true, maker, id, name: id, base: id, released: null, source: "engine-reported", ...more });

const run = (overrides: Partial<Run> & { check?: unknown; said?: string; files?: number | null } = {}): Run => {
  const { check, said, files = 2, ...rest } = overrides;
  return {
    id: "run", kind: "delegation", roleId: "builder", status: "succeeded", failureClass: null, reviewState: "none", markedWrong: null, actualModel: null, actualSource: "unknown", modelIdentity: notKnown("not-recorded"), createdAt: 1,
    requested: { instanceId: "acct", model: "m", frozen: true }, result: { status: said ?? "done", ...(check ? { checkState: check } : {}), ...(files === null ? {} : { workspace: stamp(SHA, files) }) }, ...rest,
  } as Run;
};
const facts = (overrides: Partial<MatchFacts> = {}): MatchFacts => ({ ...noMatchFacts(), ...overrides });
const chain = (state: "pending" | "passed" | "blocked" | "unreviewed", more: { sentBack?: boolean; acceptedOverFinding?: boolean; reviewer?: Independence | null; approved?: boolean } = {}) =>
  facts({ chains: new Map([["run", { state, sentBack: false, acceptedOverFinding: false, reviewer: "independent", approved: true, ...more }]]) });

const tested = (...rounds: [string, string][]) => facts({ tested: new Map([["run", readRounds(rounds.map(([sha, kind]) => ({ sha, kind })))]]) });
const EARLIER = "b".repeat(40);
/** A turn on the account, by what its engine reported. */
const turn = (reported: string | null, identity: ModelIdentity = notKnown(reported === null ? "not-reported" : "maker-unknown"), instanceId = "acct"): Turn => ({ instanceId, model: reported, identity });
const ranTurns = (...turns: Turn[]) => facts({ turns: new Map([["run", turns]]) });
const copy = (history: { nothingNew: boolean; othersWork: boolean }) => facts({ copies: new Map([["run", history]]) });

describe("how one piece of work turned out", () => {
  it.each<[string, Run, MatchFacts, MatchOutcome | null, string[]]>([
    // The three facts of the old count, which said ok, ok, and nothing.
    ["finished and never checked", run({ check: { kind: "no_test_command" } }), facts(), "not_checked", []],
    ["finished with its review blocked", run({ reviewState: "blocked" }), chain("blocked"), "review_blocked", ["review"]],
    ["failed the tests Hattera ran", run({ status: "failed", failureClass: "checks_failed", check: FAILED }), facts(), "tests_failed", ["tests"]],

    ["tests passed", run({ check: PASSED }), facts(), "passed", ["tests"]],
    ["its review passed", run({ reviewState: "passed" }), chain("passed"), "passed", ["review"]],
    ["both passed", run({ check: PASSED, reviewState: "passed" }), chain("passed"), "passed", ["tests", "review"]],
    ["tests passed and its review blocked", run({ check: PASSED, reviewState: "blocked" }), chain("blocked"), "review_blocked", ["review"]],
    ["tests passed and its group's review blocked", run({ check: PASSED, reviewState: "blocked" }), facts(), "review_blocked", ["review"]],
    ["its review stopped it only over a brief that can be read two ways", run({ check: PASSED, reviewState: "blocked" }), { ...chain("blocked"), briefUnclear: new Set(["run"]) }, "not_counted", []],
    ["as did its group's", run({ check: PASSED, reviewState: "blocked" }), facts({ briefUnclear: new Set(["run"]) }), "not_counted", []],
    ["the same, after a rework of a real fault", run({ reviewState: "blocked" }), { ...chain("blocked", { sentBack: true }), briefUnclear: new Set(["run"]) }, "reworked", ["review"]],
    ["the same bot or model reviewed it", run({ reviewState: "passed" }), chain("passed", { reviewer: "same" }), "self_reviewed", []],
    ["who reviewed it is not known", run({ reviewState: "passed" }), chain("passed", { reviewer: "unconfirmed" }), "reviewer_unknown", []],
    ["a passed review with no verdict stored", run({ reviewState: "passed" }), chain("passed", { reviewer: null }), "reviewer_unknown", []],
    ["tests passed, and the same model reviewed it", run({ check: PASSED, reviewState: "passed" }), chain("passed", { reviewer: "same" }), "passed", ["tests"]],
    ["the same model's review blocked it", run({ check: PASSED, reviewState: "blocked" }), chain("blocked", { reviewer: "same" }), "review_blocked", ["review"]],
    ["its review passed only after a rework", run({ check: PASSED, reviewState: "passed" }), chain("passed", { sentBack: true }), "reworked", ["review"]],
    ["accepted over a blocking finding", run({ check: PASSED, reviewState: "passed" }), chain("passed", { acceptedOverFinding: true }), "overridden", ["review"]],
    ["its review has not ended, accepted or not", run({ check: PASSED, reviewState: "pending" }), chain("pending", { acceptedOverFinding: true }), "review_open", []],
    ["its review gave no verdict", run({ reviewState: "unreviewed" }), chain("unreviewed"), "unreviewed", []],
    ["reviewed only as part of a group", run({ reviewState: "passed" }), facts(), "not_checked", []],
    ["its group was sent back, whoever's part it was", run({ check: PASSED, reviewState: "passed" }), facts({ groupSentBack: new Set(["run"]) }), "group_sent_back", []],
    ["the owner marked it wrong", run({ check: PASSED, markedWrong: { reason: "wrong", at: 1 } }), facts(), "found_wrong", ["person"]],
    ["a later run was asked to fix it", run({ check: PASSED }), facts({ fixedLater: new Set(["run"]) }), "found_wrong", ["later_fix"]],
    ["the worker gave up", run({ status: "failed", failureClass: "worker_reported", said: "failed" }), facts(), "worker_failed", []],
    ["the tests could not be run", run({ status: "failed", failureClass: "checks_failed", check: { kind: "could_not_run", sha: SHA, reason: "x", commands: [] } }), facts(), "not_checked", []],
    ["partial work whose tests pass", run({ check: PASSED, said: "partial" }), facts(), "partial_work", []],
    ["partial work whose tests fail", run({ check: FAILED, said: "partial" }), facts(), "tests_failed", ["tests"]],
    ["tests passed and covered none or only some of the change", run({ check: { ...PASSED, notCovered: { count: 1, files: [{ path: "api/a.ts", why: "outside" }] } } }), facts(), "partly_tested", []],
    ["tests passed, and what they cover is not known", run({ check: { ...PASSED, coverageUnknown: true } }), facts(), "partly_tested", []],
    ["partly tested, and an independent review passed", run({ check: { ...PASSED, coverageUnknown: true }, reviewState: "passed" }), chain("passed"), "passed", ["review"]],
    ["only a lint ran", run({ check: { ...PASSED, commands: [command("passed", "lint"), command("skipped")] } }), facts(), "not_checked", []],
    ["a state from before they were kept", run(), facts(), "not_checked", []],
    ["a check state not known here", run({ check: { kind: "something_new", sha: SHA, commands: [command("passed")] } }), facts(), "not_checked", []],

    ["it changed its own checks, and nothing else judged it", run({ check: OWN_CHANGED }), facts(), "own_checks_changed", []],
    ["it does not pass the checks it started with", run({ check: START_FAILED }), facts(), "start_checks_failed", []],
    ["it changed its own checks and passes the ones it started with", run({ check: { ...PASSED, ownChecks: OWN, startChecks: started("passed") } }), facts(), "passed", ["tests"]],
    ["it changed only its own checks, so there was nothing to run again", run({ check: { ...PASSED, ownChecks: OWN, startChecks: started("passed", "skipped") } }), facts(), "own_checks_changed", []],
    ["it does not pass the checks it started with, and an independent review passed", run({ check: START_FAILED, reviewState: "passed" }), chain("passed"), "passed", ["review"]],
    ["it changed its own checks, and who reviewed it is not known", run({ check: OWN_CHANGED, reviewState: "passed" }), chain("passed", { reviewer: "unconfirmed" }), "reviewer_unknown", []],
    ["it changed its own checks after its tests failed", run({ check: OWN_CHANGED }), tested([EARLIER, "failed"], [SHA, "own_checks_changed"]), "own_checks_changed", []],
    ["failed, then fixed with a test edited, and an independent review approved that", run({ check: START_FAILED, reviewState: "passed" }), { ...chain("passed"), tested: tested([EARLIER, "failed"], [SHA, "start_checks_failed"]).tested }, "passed", ["review"]],
    ["failed, then fixed with a test edited, and its own model approved that", run({ check: START_FAILED, reviewState: "passed" }), { ...chain("passed", { reviewer: "same" }), tested: tested([EARLIER, "failed"], [SHA, "start_checks_failed"]).tested }, "self_reviewed", []],
    ["failed on the very commit a review approved", run({ check: FAILED, reviewState: "passed" }), { ...chain("passed"), tested: tested([SHA, "failed"]).tested }, "tests_failed", ["tests"]],
    ["failed, and the last commit neither tested nor independently reviewed", run({ check: { kind: "could_not_run", sha: SHA, reason: "x", commands: [] } }), tested([EARLIER, "failed"], [SHA, "could_not_run"]), "tests_failed", ["tests"]],
    ["it changed its own checks after its tests failed, then quota", run({ status: "failed", failureClass: "quota", check: OWN_CHANGED }), tested([EARLIER, "failed"], [SHA, "own_checks_changed"]), "tests_failed", ["tests"]],

    ["a pass from before Hattera kept that it had looked", run({ check: UNSEEN }), facts(), "own_checks_not_seen", []],
    ["the same, and an independent review passed", run({ check: UNSEEN, reviewState: "passed" }), chain("passed"), "passed", ["review"]],
    ["everything it changed is part of its checks", run({ check: { ...PASSED, onlyChecks: true } }), facts(), "own_checks_changed", []],
    ["the same, run again with nothing to run", run({ check: { ...PASSED, onlyChecks: true, startChecks: started("passed", "skipped") } }), facts(), "own_checks_changed", []],
    ["the same, and an independent review passed", run({ check: { ...PASSED, onlyChecks: true }, reviewState: "passed" }), chain("passed"), "passed", ["review"]],

    ["only the merge found that it changed its own checks", run({ check: PASSED }), facts({ merges: new Map([["run", "start_checks_failed"]]) }), "start_checks_failed", []],
    ["the same, and an independent review passed", run({ check: PASSED, reviewState: "passed" }), { ...chain("passed"), merges: new Map([["run", "start_checks_failed" as const]]) }, "passed", ["review"]],

    ["one model reported by two names", run({ check: PASSED }), ranTurns(turn("alpha-1", model("maker-a", "alpha-1")), turn("alpha-latest", model("maker-a", "alpha-1"))), "passed", ["tests"]],
    ["a pass that carries something not known here", run({ check: { ...PASSED, judgedByItself: true } }), facts(), "not_checked", []],

    ["quota", run({ status: "failed", failureClass: "quota" }), facts(), "not_counted", []],
    ["too big", run({ status: "failed", failureClass: "worker_too_big" }), facts(), "not_counted", []],
    ["blocked on a question", run({ status: "failed", failureClass: "worker_blocked" }), facts(), "not_counted", []],
    // Hattera refused the done, then the worker said something else.
    ["too big, after its tests failed", run({ status: "failed", failureClass: "worker_too_big", check: FAILED }), facts(), "tests_failed", ["tests"]],
    ["blocked on a question, after its tests failed", run({ status: "failed", failureClass: "worker_blocked", check: FAILED }), facts(), "tests_failed", ["tests"]],
    ["quota, after its tests failed", run({ status: "failed", failureClass: "quota", check: FAILED }), facts(), "tests_failed", ["tests"]],
    ["blocked on a question, though its tests pass", run({ status: "failed", failureClass: "worker_blocked", check: PASSED }), facts(), "not_counted", []],
    // The rounds, where the result kept no failure.
    ["a refused done, then quota with no result", run({ status: "failed", failureClass: "quota", result: null }), tested([SHA, "failed"]), "tests_failed", ["tests"]],
    ["a refused done, then cancelled", run({ status: "cancelled", result: null }), tested([SHA, "failed"]), "tests_failed", ["tests"]],
    ["failed, then timed out, then blocked", run({ status: "failed", failureClass: "worker_blocked", check: { kind: "could_not_run", sha: SHA, reason: "x", commands: [] } }), tested([SHA, "failed"], [SHA, "could_not_run"]), "tests_failed", ["tests"]],
    ["failed, then passed on the same commit", run({ check: PASSED }), tested([SHA, "failed"], [SHA, "passed"]), "tests_disagreed", ["tests"]],
    ["failed on an earlier commit the worker then fixed", run({ check: PASSED }), tested([EARLIER, "failed"], [SHA, "passed"]), "passed", ["tests"]],
    ["failed, then a commit nobody tested, then blocked", run({ status: "failed", failureClass: "worker_blocked", check: { kind: "unfinished" } }), tested([EARLIER, "failed"]), "tests_failed", ["tests"]],
    ["failed, then a commit whose round could not run, then too big", run({ status: "failed", failureClass: "worker_too_big" }), tested([EARLIER, "failed"], [SHA, "could_not_run"]), "tests_failed", ["tests"]],
    ["failed and passed on one commit, then a commit nobody tested", run({ check: { kind: "unfinished" } }), tested([EARLIER, "failed"], [EARLIER, "passed"]), "tests_disagreed", ["tests"]],
    ["failed and passed on one commit, then passed on the next", run({ check: PASSED }), tested([EARLIER, "failed"], [EARLIER, "passed"], [SHA, "passed"]), "passed", ["tests"]],
    ["two models worked on it and its tests failed", run({ check: FAILED }), ranTurns(turn("m-1"), turn("m-2")), "tests_failed", ["tests"]],
    ["fixed after a failure, then quota with no result", run({ status: "failed", failureClass: "quota", result: null }), tested([EARLIER, "failed"], [SHA, "passed"]), "not_counted", []],

    ["tests passed and nothing was changed", run({ check: PASSED, files: 0 }), facts(), "nothing_changed", []],
    ["tests passed and what changed is not stored", run({ check: PASSED, files: null }), facts(), "not_checked", []],
    ["an answer with no change, approved by an independent review", run({ reviewState: "passed", files: 0 }), chain("passed"), "passed", ["review"]],
    ["the change is the one an earlier run left", run({ check: PASSED }), copy({ nothingNew: true, othersWork: true }), "nothing_changed", []],
    ["another model's commits are in what passed", run({ check: PASSED }), copy({ nothingNew: false, othersWork: true }), "others_work", []],
    ["another model's commits are in what failed", run({ check: FAILED }), copy({ nothingNew: false, othersWork: true }), "tests_failed", ["tests"]],
    ["let through on a verdict of changes", run({ reviewState: "passed" }), chain("passed", { approved: false }), "changes_asked", []],
    ["cancelled", run({ status: "cancelled" }), facts(), "not_counted", []],
    ["interrupted", run({ status: "interrupted" }), facts(), "not_counted", []],
    ["two models worked on it", run({ check: PASSED }), ranTurns(turn("m-1"), turn("m-2")), "not_counted", []],
    ["still running", run({ status: "running" }), facts(), null, []],
    ["a review or a rework of other work", run({ check: PASSED }), facts({ steps: new Set(["run"]) }), null, []],
    ["a chat turn", run({ kind: "room_turn" }), facts(), null, []],
  ])("%s", (_name, given, about, outcome, checkedBy) => {
    expect(matchOutcome(given, about)).toEqual(outcome === null ? null : { outcome, checkedBy });
  });

  it("only a checked pass is in the passed number", () => {
    expect(Object.entries(MATCH_COUNT_OF).filter(([, count]) => count === "passed").map(([outcome]) => outcome)).toEqual(["passed"]);
  });

  it("work that changed its own checks and has no verdict is counted, and never as a pass", () => {
    for (const kind of UNSETTLED_KINDS) expect(MATCH_COUNT_OF[kind]).toBe("notChecked");
  });
});

describe("whether a review was independent", () => {
  const ALPHA = turn("alpha-1", model("maker-a", "alpha-1"));
  const BETA = turn("beta-2", model("maker-b", "beta-2"));
  const side = (botId: string | null, ...turns: Turn[]) => ({ botId, turns });
  const work = side("b1", ALPHA);
  it.each<[string, [ReviewSide, ReviewSide], Independence]>([
    ["another bot, another maker's model", [work, side("b2", BETA)], "independent"],
    ["another bot, another model of one maker", [work, side("b2", turn("gamma-1", model("maker-a", "gamma-1")))], "independent"],
    ["the same bot on another model", [work, side("b1", BETA)], "same"],
    ["another bot on the same model", [work, side("b2", ALPHA)], "same"],
    ["another bot on the same model, reported by another name on another account", [work, side("b2", turn("alpha-latest", model("maker-a", "alpha-1"), "other"))], "same"],
    ["what may be a mode of the work's model", [work, side("b2", turn("alpha-1-fast", model("maker-a", "alpha-1-fast", { name: null, base: null })))], "unconfirmed"],
    ["names that share no word, with the reviewer's identity not known", [work, side("b2", turn("beta-2"))], "unconfirmed"],
    ["names that share no word, with the work's identity not known", [side("b1", turn("alpha-1")), side("b2", BETA)], "unconfirmed"],
    ["one name, with neither identity known", [side("b1", turn("alpha-1")), side("b2", turn("alpha-1"))], "unconfirmed"],
    ["a reviewer that ran on the work's model for a turn", [work, side("b2", ALPHA, BETA)], "same"],
    ["a reviewer that ran on two other models", [work, side("b2", BETA, turn("gamma-3", model("maker-c", "gamma-3")))], "independent"],
    ["a reviewer with a turn whose engine reported no model", [work, side("b2", turn(null), BETA)], "unconfirmed"],
    ["work with a turn whose engine reported no model", [side("b1", ALPHA, turn(null)), side("b2", BETA)], "unconfirmed"],
    ["no turn stored", [work, side("b2")], "unconfirmed"],
    ["the reviewer's bot not recorded", [work, side(null, BETA)], "unconfirmed"],
    ["neither bot recorded", [side(null, ALPHA), side(null, BETA)], "unconfirmed"],
  ])("%s", (_name, given, kind) => {
    expect(reviewerKind([given[0]], given[1])).toBe(kind);
  });

  it("is judged against everybody whose work it was", () => {
    const other = side("b3", turn("gamma-3", model("maker-c", "gamma-3")));
    const review = side("b2", BETA);
    expect(reviewerKind([work, other], review)).toBe("independent");
    expect(reviewerKind([work, side("b2", ALPHA)], review)).toBe("same");
    expect(reviewerKind([work, side("b3", BETA)], review)).toBe("same");
    expect(reviewerKind([work, side("b3", turn(null))], review)).toBe("unconfirmed");
    expect(reviewerKind([work, side(null, ALPHA)], review)).toBe("unconfirmed");
    expect(reviewerKind([work, side("b3")], review)).toBe("unconfirmed");
    expect(reviewerKind([], review)).toBe("unconfirmed");
  });
});

describe("the model it counts for", () => {
  const did = (id: string, model: string, reported: string | null, more: Partial<Run> & { check?: unknown } = {}, source: Run["actualSource"] = reported ? "engine_reported" : "unknown") =>
    run({ id, requested: { instanceId: "acct", model, frozen: true }, actualModel: reported, actualSource: source, check: PASSED, ...more });
  const key = (model: string, instanceId = "acct") => ({ instanceId, model, variant: "" });
  const counts = (runs: Run[]) => countsByEntry(runs, matchRecord(runs, facts()), facts());

  it("an alias and the full id it stands for share their work", () => {
    const of = counts([did("1", "short", "full-1"), did("2", "full-1", "full-1", { check: FAILED })]);
    for (const model of ["short", "full-1"]) expect(of(key(model), "builder")).toMatchObject({ passed: 1, failed: 1, modelNotReported: 0 });
    expect(of(key("full-1", "other"), "builder")).toBeNull();
    expect(of(key("short"), "verifier")).toBeNull();
  });

  it("an alias that moved leaves the old model's work behind", () => {
    const of = counts([did("1", "short", "full-1", { createdAt: 1 }), did("2", "short", "full-2", { createdAt: 2, check: FAILED })]);
    expect(of(key("short"), "builder")).toMatchObject({ passed: 0, failed: 1 });
    expect(of(key("full-1"), "builder")).toMatchObject({ passed: 1, failed: 0 });
  });

  it("a model the engine did not report is said, and an accepted switch is no report", () => {
    const runs = [did("1", "short", null), did("2", "short", "short", {}, "switch_acknowledged")];
    expect(counts(runs)(key("short"), "builder")).toMatchObject({ passed: 2, modelNotReported: 2 });
    expect(modelRecord(matchRecord(runs, facts()), facts()).rows).toEqual([expect.objectContaining({ reportedModel: null, requestedModel: "short", passed: 2 })]);
  });

  it("a failure of a run that ran on two models counts for what was asked, with the model not known", () => {
    const about = facts({ turns: new Map([["1", [turn("full-1"), turn("full-2")]]]) });
    const runs = [did("1", "short", "full-2", { check: FAILED })];
    const record = matchRecord(runs, about);
    expect(countsByEntry(runs, record, about)(key("short"), "builder")).toMatchObject({ failed: 1, modelNotReported: 1 });
    expect(countsByEntry(runs, record, about)(key("full-2"), "builder")).toBeNull();
    expect(modelRecord(record, about).rows).toEqual([expect.objectContaining({ reportedModel: null, requestedModel: "short", failed: 1 })]);
  });

  it("work with a turn whose engine reported no model is not put down to the model of the others", () => {
    const about = facts({ turns: new Map([["1", [turn(null), turn("full-1")]]]) });
    const runs = [did("1", "short", "full-1")];
    expect(modelRecord(matchRecord(runs, about), about).rows).toEqual([expect.objectContaining({ reportedModel: null, requestedModel: "short", passed: 1 })]);
  });

  it("one model reported by two names is one row, and the lead's count of its entry has both", () => {
    const alpha = model("maker-a", "alpha-1");
    const runs = [did("1", "short", "alpha-1", { modelIdentity: alpha }), did("2", "short", "alpha-latest", { modelIdentity: alpha, createdAt: 2, check: FAILED })];
    expect(counts(runs)(key("short"), "builder")).toMatchObject({ passed: 1, failed: 1, modelNotReported: 0 });
    expect(modelRecord(matchRecord(runs, facts()), facts()).rows).toEqual([expect.objectContaining({ reportedModel: "alpha-1", passed: 1, failed: 1 })]);
  });

  it("a name that moved to another model names two, in one run, in the lead's counts and in the rows", () => {
    const [before, after] = [model("maker-a", "alpha-1"), model("maker-a", "alpha-2")];
    const runs = [did("1", "alias", "alias", { modelIdentity: before }), did("2", "alias", "alias", { modelIdentity: after, createdAt: 2, check: FAILED })];
    expect(counts(runs)(key("alias"), "builder")).toMatchObject({ passed: 0, failed: 1 });
    expect(modelRecord(matchRecord(runs, facts()), facts()).rows).toMatchObject([{ passed: 1, failed: 0 }, { passed: 0, failed: 1 }]);
    expect(matchOutcome(run({ check: PASSED }), ranTurns(turn("alias", before), turn("alias", after)))).toMatchObject({ outcome: "not_counted" });
  });

  it("says how many are not checked for each reason, and the reasons add up", () => {
    const runs = [did("1", "short", "full-1", { check: UNSEEN }), did("2", "short", "full-1", { check: OWN_CHANGED }), did("3", "short", "full-1", { check: OWN_CHANGED }), did("4", "short", "full-1", { files: 0 } as never)];
    expect(modelRecord(matchRecord(runs, facts()), facts()).rows).toEqual([expect.objectContaining({ notChecked: 4, notCheckedWhy: { own_checks_not_seen: 1, own_checks_changed: 2, nothing_changed: 1 } })]);
  });

  it("keeps the provider's id exactly as given", () => {
    const runs = [did("1", "short", "Vendor/Full-1:Free[1m]")];
    expect(modelRecord(matchRecord(runs, facts()), facts()).rows[0]).toMatchObject({ reportedModel: "Vendor/Full-1:Free[1m]", requestedModel: null });
  });

  it("nothing countable is null, not a row of zeros", () => {
    expect(counts([did("1", "short", null, { status: "cancelled" })])(key("short"), "builder")).toBeNull();
  });
});

describe("read from hattera.db", () => {
  const opened: Hdb[] = [];
  afterEach(() => { for (const hdb of opened.splice(0)) hdb.close(); });

  it("review chains, reworks, fixes and the owner's marks of the assurance fixture", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-match-record-"));
    const { ids } = buildReportFixture(dataDir);
    const db = new DatabaseSync(join(dataDir, HDB_FILE_NAME), { readOnly: true });
    try {
      const names = new Map(Object.entries(ids).map(([name, id]) => [id, name]));
      const runs = (db.prepare("SELECT id FROM runs WHERE created_at >= ? ORDER BY created_at").all(ASSURANCE_WINDOW.since) as { id: string }[])
        .map(({ id }) => createRunStore({ db, bootId: "read" }).get(id)!);
      const found = Object.fromEntries(matchRecord(runs, readMatchFacts(db)).map((entry) => [names.get(entry.runId), entry.outcome]));
      expect(found).toEqual({
        A1: "found_wrong", // passed its review, then A11 was asked to fix it
        A2: "review_blocked", A3: "reworked", A4: "not_checked", A5: "found_wrong", A6: "found_wrong", A7: "worker_failed",
        A8: "not_checked", // the owner took the mark back
        A9: "unreviewed", A10: "not_checked", A11: "not_checked", Q1: "not_checked", Q2: "not_checked",
      });
    } finally {
      db.close();
    }
  });

  it("the turns' models, the work copy's project and component, and a group's review", () => {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-match-record-")), appVersion: "9.9.9" });
    opened.push(hdb);
    const { db } = hdb;
    db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p1', 'Shop', 1)").run();
    db.prepare("INSERT INTO project_components (project_id, component_id, git_dir_name, default_branch, commands_json, created_at, updated_at) VALUES ('p1', 'web', '.git', 'main', '[]', 1, 1)").run();
    db.prepare(`INSERT INTO workspaces (id, project_id, component_id, kind, purpose, state, path_rel, place_id, created_at, updated_at)
      VALUES ('w1', 'p1', 'web', 'git', 'slice', 'ready', 'w1', 'host', 1, 1)`).run();
    const runs = createRunStore(hdb);
    const work = (models: string[], workspaceId?: string) => {
      const made = runs.create({ kind: "delegation", roleId: "builder", requested: { instanceId: "acct", model: "short" }, selectionSource: "router_top", ...(workspaceId ? { workspaceId } : {}) });
      runs.transition(made.id, "running");
      models.forEach((model, index) => {
        if (index) runs.segments.next(made, "continuation");
        runs.recordActual(made.id, { actualModel: model, actualSource: "engine_reported" });
      });
      runs.transition(made.id, "succeeded", { result: { status: "done", checkState: PASSED, workspace: stamp(SHA) } });
      return made.id;
    };
    const [one, two, sentBack] = [work(["full-1", "full-1"], "w1"), work(["full-1", "full-2"]), work(["full-1"])];
    const commits = createCommitStore(db, () => 1);
    commits.put({ id: "w1", projectId: "p1", componentId: "web" }, [], { head: SHA, defaults: [], uncommitted: null, leftBy: [], heads: [] }, { began: 0, made: [{ sha: SHA, patch: null, makers: [`run:${one}`] }] });
    commits.setWork(one, { base: "base", head: SHA, commits: [SHA] });
    db.prepare("INSERT INTO review_groups (id, label, requester_bot_id, requester_thread_id, created_at) VALUES ('g', 'g', 'lead', 't', 1)").run();
    db.prepare(`INSERT INTO review_chains (id, root_run_id, risk, rounds, diversity, lasting, state, round, work_run_id, created_at, updated_at, ended_at, group_id, workspace_id, head_sha, anchor_run_id)
      VALUES ('gc', ?, 'normal', 1, 'preferred', 1, 'passed', 2, ?, 1, 1, 2, 'g', 'w1', 'x', ?)`).run(sentBack, sentBack, sentBack);
    db.prepare("INSERT INTO review_group_runs (chain_id, run_id) VALUES ('gc', ?)").run(sentBack);
    db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, created_at) VALUES ('rework', 'gc', 'rework', 1, ?, 1)").run(sentBack);

    const about = readMatchFacts(db);
    expect(about.testsKeptSince).toEqual(expect.any(Number));
    const record = matchRecord(runs.list({}), about);
    expect(record.find((entry) => entry.runId === one)).toMatchObject({ outcome: "passed", reportedModel: "full-1", place: { project: "Shop", component: "web" } });
    expect(record.find((entry) => entry.runId === two)).toMatchObject({ outcome: "not_counted" });
    expect(record.find((entry) => entry.runId === sentBack)).toMatchObject({ outcome: "group_sent_back", place: null });
  });

  it("who reviewed: the bots and the identities stored for each turn; the review that gave the verdict decides", () => {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-match-record-")), appVersion: "9.9.9" });
    opened.push(hdb);
    const { db } = hdb;
    const runs = createRunStore(hdb);
    const identities: Record<string, ModelIdentity> = { "alpha-1": model("maker-a", "alpha-1"), "alpha-latest": model("maker-a", "alpha-1"), "beta-2": model("maker-b", "beta-2") };
    const make = (botId: string, asked: string, reported: string | null, roleId = "builder", first?: string | null) => {
      const made = runs.create({ kind: "delegation", roleId, botId, requested: { instanceId: "acct", model: asked }, selectionSource: "router_top" });
      runs.transition(made.id, "running");
      const report = (name: string | null) => { if (name) runs.recordActual(made.id, { actualModel: name, actualSource: "engine_reported" }, identities[name]); };
      if (first !== undefined) {
        report(first);
        runs.segments.next(made, "continuation");
      }
      report(reported);
      runs.transition(made.id, "succeeded", { result: { status: "done" } });
      return made.id;
    };
    const reviewed = (reviews: Array<{ bot: string; model: string; reported: string | null; verdict?: null; first?: string | null }>) => {
      const work = make("maker", "short", "alpha-1");
      db.prepare(`INSERT INTO review_chains (id, root_run_id, risk, rounds, diversity, lasting, state, round, work_run_id, created_at, updated_at, ended_at)
        VALUES (?, ?, 'normal', 1, 'preferred', 1, 'passed', 1, ?, 1, 1, 2)`).run(work, work, work);
      for (const { bot, model, reported, verdict, first } of reviews) {
        db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, verdict, created_at) VALUES (?, ?, 'review', 1, ?, ?, 1)")
          .run(make(bot, model, reported, "verifier", first), work, work, verdict === null ? null : "approve");
      }
      runs.setReviewState([work], "passed");
      return work;
    };
    const cases: Array<[string, string]> = [
      [reviewed([{ bot: "other", model: "b", reported: "beta-2" }]), "passed"],
      [reviewed([{ bot: "maker", model: "b", reported: "beta-2" }]), "self_reviewed"],
      [reviewed([{ bot: "other", model: "short", reported: "alpha-1" }]), "self_reviewed"],
      [reviewed([{ bot: "other", model: "alias", reported: "alpha-1" }]), "self_reviewed"],
      [reviewed([{ bot: "other", model: "alias", reported: "alpha-latest" }]), "self_reviewed"],
      // Reported, and which model that is was never established.
      [reviewed([{ bot: "other", model: "c", reported: "gamma-3" }]), "reviewer_unknown"],
      [reviewed([{ bot: "other", model: "b", reported: null }]), "reviewer_unknown"],
      // A turn before the last: on nothing known, and on the work's own model.
      [reviewed([{ bot: "other", model: "b", reported: "beta-2", first: null }]), "reviewer_unknown"],
      [reviewed([{ bot: "other", model: "b", reported: "beta-2", first: "alpha-latest" }]), "self_reviewed"],
      // The first attempt gave no verdict; the one that did was the maker's.
      [reviewed([{ bot: "other", model: "b", reported: "beta-2", verdict: null }, { bot: "maker", model: "short", reported: "alpha-1" }]), "self_reviewed"],
    ];
    const about = readMatchFacts(db);
    const record = matchRecord(runs.list({}), about);
    expect(cases.map(([id]) => record.find((entry) => entry.runId === id)?.outcome)).toEqual(cases.map(([, outcome]) => outcome));
    expect(modelRecord(record, about).rows).toEqual([expect.objectContaining({ reportedModel: "alpha-1", passed: 1, passedByReviewOnly: 1, notChecked: 9, notCheckedWhy: { self_reviewed: 6, reviewer_unknown: 3 } })]);
  });

  /** A database with one work copy, and a way to run work in it. */
  function copyFixture() {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-match-record-")), appVersion: "9.9.9" });
    opened.push(hdb);
    const { db } = hdb;
    db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p1', 'Shop', 1)").run();
    db.prepare("INSERT INTO project_components (project_id, component_id, git_dir_name, default_branch, commands_json, created_at, updated_at) VALUES ('p1', 'web', '.git', 'main', '[]', 1, 1)").run();
    const place = db.prepare("INSERT INTO workspaces (id, project_id, component_id, kind, purpose, state, path_rel, place_id, created_at, updated_at) VALUES (?, 'p1', 'web', 'git', ?, 'ready', ?, 'host', 1, 1)");
    for (const [id, purpose] of [["w", "slice"], ["w2", "slice"], ["wi", "integration"]] as const) place.run(id, purpose, id);
    let clock = 1;
    const runs = createRunStore(hdb, () => clock++);
    const commits = createCommitStore(db, () => clock++);
    /** What each work copy holds, as each run's own reading records it. */
    const held = new Map<string, string[]>();
    const commit = (runId: string, workspaceId: string, head: string, files: number) => {
      const before = held.get(workspaceId) ?? [];
      const mine = files > 0 && !before.includes(head) ? [head] : [];
      const began = commits.last(workspaceId)?.id ?? 0;
      commits.put({ id: workspaceId, projectId: "p1", componentId: "web" }, [], { head, defaults: [], uncommitted: null, leftBy: [], heads: [] }, { began, made: mine.map((sha) => ({ sha, patch: null, makers: [`run:${runId}`] })) });
      held.set(workspaceId, [...before, ...mine]);
      commits.setWork(runId, { base: "base", head, commits: held.get(workspaceId)! });
    };
    const work = (workspaceId: string, model: string, head: string | null, files = 2, on: { instanceId: string; identity?: ModelIdentity } = { instanceId: "acct" }) => {
      const made = runs.create({ kind: "delegation", roleId: "builder", requested: { instanceId: on.instanceId, model }, selectionSource: "router_top", workspaceId });
      runs.transition(made.id, "running");
      runs.recordActual(made.id, { actualModel: `full-${model}`, actualSource: "engine_reported" }, on.identity);
      commit(made.id, workspaceId, head ?? `left-by-${made.id}`, files);
      if (head === null) runs.transition(made.id, "failed", { failureClass: "quota" });
      else runs.transition(made.id, "succeeded", { result: { status: "done", checkState: { ...PASSED, sha: head }, workspace: stamp(head, files, workspaceId) } });
      return made.id;
    };
    const outcomes = (ids: string[]) => {
      const record = matchRecord(runs.list({}), readMatchFacts(db));
      return ids.map((id) => record.find((entry) => entry.runId === id)?.outcome);
    };
    return { db, runs, work, outcomes };
  }

  it("whose commits a work copy holds: a redo gets no credit for what another model, or an earlier run, left", () => {
    const { work, outcomes } = copyFixture();
    const ids = [work("w", "a", "c1"), work("w", "a", "c2"), work("w", "a", "c2"), work("w", "b", "c3"),
      work("w2", "a", "base", 0), work("w2", "b", "d1"), work("w2", "a", null), work("w2", "b", "d2"), work("wi", "a", "e1")];
    expect(outcomes(ids)).toEqual(["passed", "passed", "nothing_changed", "others_work",
      "nothing_changed", "passed", "not_counted", "others_work", "passed"]);
  });

  it("work from before commits were recorded keeps the credit it had", () => {
    const { db, work, outcomes } = copyFixture();
    const ids = [work("w", "a", "c1"), work("w", "a", "c2"), work("w", "a", "c2"), work("w", "b", "c3"), work("w2", "a", "d1"), work("wi", "a", "e1")];
    db.exec("DELETE FROM work_ranges");
    expect(outcomes(ids)).toEqual(["passed", "passed", "nothing_changed", "others_work", "passed", "others_work"]);
    // The same, over only after that: its commits should have been recorded.
    db.exec("UPDATE migrations SET applied_at = 0 WHERE name = '0105_commit_makers'");
    expect(outcomes([ids[0]!, ids[4]!])).toEqual(["others_work", "others_work"]);
  });

  it("no credit for commits nobody accounts for, the owner's, or a result whose commits were not recorded", () => {
    const { db, work, outcomes } = copyFixture();
    const commits = createCommitStore(db, () => 1);
    const [gap, owners, unread] = [work("w", "a", "c1"), work("w2", "a", "d1"), work("wi", "a", "e1")];
    commits.setWork(gap, { base: "base", head: "c1", commits: ["c0", "c1"] });
    commits.put({ id: "w2", projectId: "p1", componentId: "web" }, [], { head: "d0", defaults: [], uncommitted: null, leftBy: [], heads: [] }, { began: 0, made: [{ sha: "d0", patch: null, makers: ["owner"] }] });
    commits.setWork(owners, { base: "base", head: "d1", commits: ["d0", "d1"] });
    db.prepare("DELETE FROM work_ranges WHERE work_id = ?").run(unread);
    expect(outcomes([gap, owners, unread])).toEqual(["others_work", "others_work", "others_work"]);
  });

  it("the same model going on on a second account is no other model's work; one whose identity is not known may be", () => {
    const { work, outcomes } = copyFixture();
    const identity = model("maker-a", "alpha-1");
    const ids = [work("w", "a", "c1", 2, { instanceId: "acct", identity }), work("w", "again", "c2", 2, { instanceId: "second", identity }),
      work("w2", "a", "d1"), work("w2", "a", "d2", 2, { instanceId: "second" })];
    expect(outcomes(ids)).toEqual(["passed", "passed", "passed", "others_work"]);
  });

  it("a name that moved between two runs makes the earlier one's commits another model's", () => {
    const { work, outcomes } = copyFixture();
    const on = (id: string) => ({ instanceId: "acct", identity: model("maker-a", id) });
    expect(outcomes([work("w", "a", "c1", 2, on("alpha-1")), work("w", "a", "c2", 2, on("alpha-2"))])).toEqual(["passed", "others_work"]);
  });

  it("what only a merge found about the work's own checks is read from the merge's round", () => {
    const { runs, work, outcomes } = copyFixture();
    const id = work("w", "a", "c1");
    runs.checkRounds.record(id, "wi", { ...START_FAILED, sha: "m1" } as Extract<CheckState, { kind: "start_checks_failed" }>);
    expect(outcomes([id])).toEqual(["start_checks_failed"]);
  });

  it("a refused done leaves its failure in the rounds, and a later round on that commit does not erase it", () => {
    const { runs, work, outcomes } = copyFixture();
    const refused = runs.create({ kind: "delegation", roleId: "builder", requested: { instanceId: "acct", model: "a" }, selectionSource: "router_top", workspaceId: "w" });
    runs.transition(refused.id, "running");
    runs.checkRounds.record(refused.id, "w", { kind: "failed", sha: "c1", commands: [command("failed")] });
    runs.transition(refused.id, "failed", { failureClass: "quota" });
    const flaky = work("w2", "a", "d1");
    runs.checkRounds.record(flaky, "w2", { kind: "failed", sha: "d1", commands: [command("failed")] });
    runs.checkRounds.record(flaky, "w2", { kind: "passed", sha: "d1", commands: [command("passed")] });
    expect(outcomes([refused.id, flaky])).toEqual(["tests_failed", "tests_disagreed"]);
  });

  it("a group's review that blocked leaves its trace when a later head passes", () => {
    const { db, runs, work, outcomes } = copyFixture();
    const id = work("w", "a", "c1");
    db.prepare("INSERT INTO review_groups (id, label, requester_bot_id, requester_thread_id, created_at) VALUES ('g', 'g', 'lead', 't', 1)").run();
    for (const [chainId, state] of [["g1", "blocked"], ["g2", "passed"]] as const) {
      db.prepare(`INSERT INTO review_chains (id, root_run_id, risk, rounds, diversity, lasting, state, round, work_run_id, created_at, updated_at, ended_at, group_id, workspace_id, head_sha, anchor_run_id)
        VALUES (?, ?, 'normal', 0, 'preferred', 1, ?, 1, ?, 1, 1, 2, 'g', 'wi', ?, ?)`).run(chainId, id, state, id, chainId, id);
      db.prepare("INSERT INTO review_group_runs (chain_id, run_id) VALUES (?, ?)").run(chainId, id);
    }
    runs.setReviewState([id], "passed");
    expect(outcomes([id])).toEqual(["group_sent_back"]);
  });

  it("knows the migration that comes with noticing changed tests by the name it has", () => {
    // Without it the owner's page says nobody looks.
    expect(HDB_MIGRATIONS.map((migration) => migration.name)).toContain(OWN_CHECKS_MIGRATION);
  });

  it("from stored rows to the line the lead reads", () => {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-match-record-")), appVersion: "9.9.9" });
    opened.push(hdb);
    const runs = createRunStore(hdb);
    const work = (check: CheckState, end: "succeeded" | "failed" = "succeeded", failureClass?: string) => {
      const made = runs.create({ kind: "delegation", roleId: "builder", requested: { instanceId: "acct", model: "short" }, selectionSource: "router_top" });
      runs.transition(made.id, "running");
      runs.recordActual(made.id, { actualModel: "full-1", actualSource: "engine_reported" });
      runs.transition(made.id, end, { result: { status: "done", checkState: check, workspace: stamp(SHA) }, ...(failureClass ? { failureClass } : {}) });
      return made.id;
    };
    work(PASSED);
    work({ kind: "no_test_command" });
    work(FAILED, "failed", "checks_failed");
    runs.setReviewState([work(PASSED)], "blocked");

    const key = { instanceId: "acct", model: "short", variant: "" };
    const base = createPoolStore(hdb).list([]);
    const entry = { ...key, vendor: null, vendorSource: "engine" as const, status: "in_pool" as const, place: "host" as const,
      addedAt: 1, addedReason: "seed" as const, updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null, usable: true, whyNot: null, isNew: false, suggestedGroup: null, placedBy: null, olderThan: null, shownAs: { name: "Short", exactId: null, from: null, disagrees: false }, alsoAs: [] };
    const role = { roleId: "builder", writerClass: "none" as const, version: 1, mayDelegate: false, outputSchema: "submit_result" as const, assurance: DOING_ASSURANCE,
      diversity: [], required: {}, bots: [], botsSource: "none" as const, source: "seed" as const, updatedAt: 1 };
    const world = routerWorld({ engines: [], declared: () => null, context: {}, pool: { ...base, entries: [entry] }, runs: runs.list({ kind: "delegation" }), matchFacts: () => readMatchFacts(hdb.db),
      quota: UNKNOWN_HEADROOM, now: 1 });
    const text = previewText(world, role, {}, {
      candidates: [{ key, vendor: null, level: "normal", rank: 1, verified: false, headroom: "unknown", priceBasis: "unknown", reasons: [] }], excluded: [],
    } as unknown as Parameters<typeof previewText>[3], null);
    expect(text).toContain(`1 ${candidateId(key)} `);
    expect(text).toContain(" past:1p/1f/1b/1u\n");
  });

  it("a database from before reviews, segments and work copies reads as nothing known", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE migrations (name TEXT, applied_at INTEGER); CREATE TABLE runs (id TEXT)");
    expect(readMatchFacts(db)).toEqual(noMatchFacts());
    db.close();
  });
});
