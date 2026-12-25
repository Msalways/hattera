// The match record: a result counts only when something checked it. The
// rules over plain records, then the same read from a real hattera.db. No
// engine and no server.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { CheckState } from "../../shared/check-state.ts";
import { MATCH_COUNT_OF, type MatchOutcome } from "../../shared/routing.ts";
import { HDB_FILE_NAME, openHdb, type Hdb } from "../hdb/open.ts";
import { ASSURANCE_WINDOW, buildReportFixture } from "../testing/routing-report-fixture.ts";
import { countsByEntry, matchOutcome, matchRecord, modelRecord, noMatchFacts, readMatchFacts, type MatchFacts } from "./match-record.ts";
import { createRunStore, type Run } from "./runs.ts";

const SHA = "a".repeat(40);
const command = (outcome: "passed" | "failed" | "skipped", kind: "test" | "lint" = "test") => ({ kind, command: "check", outcome });
const PASSED: CheckState = { kind: "passed", sha: SHA, commands: [command("passed")] };
const FAILED: CheckState = { kind: "failed", sha: SHA, commands: [command("failed")] };

const run = (overrides: Partial<Run> & { check?: unknown; said?: string } = {}): Run => {
  const { check, said, ...rest } = overrides;
  return {
    id: "run", kind: "delegation", roleId: "builder", status: "succeeded", failureClass: null, reviewState: "none", markedWrong: null, actualModel: null, actualSource: "unknown", createdAt: 1,
    requested: { instanceId: "acct", model: "m", frozen: true }, result: { status: said ?? "done", ...(check ? { checkState: check } : {}) }, ...rest,
  } as Run;
};
const facts = (overrides: Partial<MatchFacts> = {}): MatchFacts => ({ ...noMatchFacts(), ...overrides });
const chain = (state: "pending" | "passed" | "blocked" | "unreviewed", more: { sentBack?: boolean; acceptedOverFinding?: boolean } = {}) =>
  facts({ chains: new Map([["run", { state, sentBack: false, acceptedOverFinding: false, ...more }]]) });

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
    ["its review passed only after a rework", run({ check: PASSED, reviewState: "passed" }), chain("passed", { sentBack: true }), "reworked", ["review"]],
    ["accepted over a blocking finding", run({ check: PASSED, reviewState: "passed" }), chain("passed", { acceptedOverFinding: true }), "overridden", ["review"]],
    ["its review has not ended, accepted or not", run({ check: PASSED, reviewState: "pending" }), chain("pending", { acceptedOverFinding: true }), "review_open", []],
    ["its review gave no verdict", run({ reviewState: "unreviewed" }), chain("unreviewed"), "unreviewed", []],
    ["reviewed only as part of a group", run({ reviewState: "passed" }), facts(), "not_checked", []],
    ["its group was sent back, whoever's part it was", run({ check: PASSED, reviewState: "passed" }), facts({ groupSentBack: new Set(["run"]) }), "not_checked", []],
    ["the owner marked it wrong", run({ check: PASSED, markedWrong: { reason: "wrong", at: 1 } }), facts(), "found_wrong", ["person"]],
    ["a later run was asked to fix it", run({ check: PASSED }), facts({ fixedLater: new Set(["run"]) }), "found_wrong", ["later_fix"]],
    ["the worker gave up", run({ status: "failed", failureClass: "worker_reported", said: "failed" }), facts(), "worker_failed", []],
    ["the tests could not be run", run({ status: "failed", failureClass: "checks_failed", check: { kind: "could_not_run", sha: SHA, reason: "x", commands: [] } }), facts(), "not_checked", []],
    ["partial work whose tests pass", run({ check: PASSED, said: "partial" }), facts(), "not_checked", []],
    ["partial work whose tests fail", run({ check: FAILED, said: "partial" }), facts(), "tests_failed", ["tests"]],
    ["only a lint ran", run({ check: { ...PASSED, commands: [command("passed", "lint"), command("skipped")] } }), facts(), "not_checked", []],
    ["a state from before they were kept", run(), facts(), "not_checked", []],
    ["a check state not known here", run({ check: { kind: "own_checks_changed", sha: SHA, commands: [command("passed")] } }), facts(), "not_checked", []],
    ["a pass that carries something not known here", run({ check: { ...PASSED, judgedByItself: true } }), facts(), "not_checked", []],

    ["quota", run({ status: "failed", failureClass: "quota" }), facts(), "not_counted", []],
    ["too big", run({ status: "failed", failureClass: "worker_too_big" }), facts(), "not_counted", []],
    ["blocked on a question", run({ status: "failed", failureClass: "worker_blocked" }), facts(), "not_counted", []],
    ["cancelled", run({ status: "cancelled" }), facts(), "not_counted", []],
    ["interrupted", run({ status: "interrupted" }), facts(), "not_counted", []],
    ["two models worked on it", run({ check: PASSED }), facts({ reported: new Map([["run", ["m-1", "m-2"]]]) }), "not_counted", []],
    ["still running", run({ status: "running" }), facts(), null, []],
    ["a review or a rework of other work", run({ check: PASSED }), facts({ steps: new Set(["run"]) }), null, []],
    ["a chat turn", run({ kind: "room_turn" }), facts(), null, []],
  ])("%s", (_name, given, about, outcome, checkedBy) => {
    expect(matchOutcome(given, about)).toEqual(outcome === null ? null : { outcome, checkedBy });
  });

  it("only a checked pass is in the passed number", () => {
    expect(Object.entries(MATCH_COUNT_OF).filter(([, count]) => count === "passed").map(([outcome]) => outcome)).toEqual(["passed"]);
  });
});

describe("the model it counts for", () => {
  const did = (id: string, model: string, reported: string | null, more: Partial<Run> & { check?: unknown } = {}, source: Run["actualSource"] = reported ? "engine_reported" : "unknown") =>
    run({ id, requested: { instanceId: "acct", model, frozen: true }, actualModel: reported, actualSource: source, check: PASSED, ...more });
  const key = (model: string, instanceId = "acct") => ({ instanceId, model, variant: "" });
  const counts = (runs: Run[]) => countsByEntry(runs, matchRecord(runs, facts()));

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
      runs.transition(made.id, "succeeded", { result: { status: "done", checkState: PASSED } });
      return made.id;
    };
    const [one, two, sentBack] = [work(["full-1", "full-1"], "w1"), work(["full-1", "full-2"]), work(["full-1"])];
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
    expect(record.find((entry) => entry.runId === sentBack)).toMatchObject({ outcome: "not_checked", place: null });
  });

  it("a database from before reviews, segments and work copies reads as nothing known", () => {
    const db = new DatabaseSync(":memory:");
    db.exec("CREATE TABLE migrations (number INTEGER, applied_at INTEGER); CREATE TABLE runs (id TEXT)");
    expect(readMatchFacts(db)).toEqual(noMatchFacts());
    db.close();
  });
});
