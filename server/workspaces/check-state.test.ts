// The check state's pure rules (stage 1, slice 1): what a round of commands
// showed, the one state each result gets, and its words.
import { describe, expect, it } from "vitest";

import type { CheckRoundState } from "../../shared/check-state.ts";
import type { ProjectCommandView } from "../../shared/projects.ts";
import { checkState, checkStateShort, checkStatesLine, checkStateText, namedFiles, roundState, noGate, type CheckFacts, type CommandResult } from "./check-state.ts";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
/** One command's result; its outcome follows from how it exited unless given. */
const outcome = (more: Partial<CommandResult> = {}): CommandResult => {
  const how = { exitCode: 0, timedOut: false, ...more };
  return { kind: "test", command: "make check", evidenceId: "E1", uncovered: [], outcome: how.exitCode === 0 && !how.timedOut ? "passed" : "failed", ...how };
};
const passedRound: CheckRoundState = roundState(SHA, [outcome()]);
const facts = (more: Partial<CheckFacts> = {}): CheckFacts => ({ result: { status: "partial", sha: SHA }, project: true, workCopy: true, noTestCommand: null, round: null, ...more });

describe("what a round of commands showed", () => {
  it("passed only when every command that ran exited clean, naming each", () => {
    expect(passedRound).toEqual({ kind: "passed", sha: SHA, commands: [{ kind: "test", command: "make check", outcome: "passed", evidenceId: "E1" }] });
    expect(roundState(SHA, [outcome(), outcome({ exitCode: 1 })]).kind).toBe("failed");
  });

  it("a command that gave no verdict is could not run, with the reason; a real failure beside it still wins", () => {
    expect(roundState(SHA, [outcome(), outcome({ command: "slow", exitCode: null, timedOut: true })])).toMatchObject({ kind: "could_not_run", reason: "slow reached its time limit" });
    expect(roundState(SHA, [outcome({ exitCode: null })])).toMatchObject({ kind: "could_not_run", reason: expect.stringContaining("did not start") });
    expect(roundState(SHA, [outcome({ exitCode: 127 })])).toMatchObject({ kind: "could_not_run", reason: expect.stringContaining("exit 127, usually a missing command") });
    expect(roundState(SHA, [outcome({ exitCode: 126 })])).toMatchObject({ kind: "could_not_run", reason: expect.stringContaining("exit 126, usually") });
    expect(roundState(SHA, [outcome({ exitCode: null, timedOut: true }), outcome({ exitCode: 2 })]).kind).toBe("failed");
  });

  const left = (...paths: string[]) => paths.map((path) => ({ path, why: "outside" as const }));
  const notRun = (uncovered: CommandResult["uncovered"], more: Partial<CommandResult> = {}) => outcome({ outcome: "not-run", exitCode: null, uncovered, ...more });

  it("nothing to test only when the work changed no file at all", () => {
    expect(roundState(SHA, [notRun([])])).toEqual({ kind: "nothing_to_test", sha: SHA, commands: [{ kind: "test", command: "make check", outcome: "skipped", evidenceId: "E1" }] });
  });

  it("changes not covered when files changed and no command could be given one, each with why", () => {
    const gone = [{ path: "gone.ts", why: "deleted" as const }];
    expect(roundState(SHA, [notRun(gone)])).toMatchObject({ kind: "not_covered", notCovered: { count: 1, files: gone } });
    // Beside a failure the failure decides, and still says it.
    expect(roundState(SHA, [notRun(gone), outcome({ exitCode: 1, uncovered: gone })])).toMatchObject({ kind: "failed", notCovered: { count: 1 } });
  });

  it("a file is covered when one command was given it, or one command does not take the changed files", () => {
    expect(roundState(SHA, [outcome({ uncovered: left("a.ts", "far.ts") }), outcome({ uncovered: left("b.ts", "far.ts") })])).toMatchObject({ kind: "passed", notCovered: { count: 1, files: left("far.ts") } });
    expect(roundState(SHA, [notRun(left("a.ts")), outcome({ uncovered: [] })])).toEqual({ kind: "passed", sha: SHA, commands: [expect.objectContaining({ outcome: "skipped" }), expect.objectContaining({ outcome: "passed" })] });
  });

  it("a lint beside the tests covers nothing; without a test in the round the others decide; one that cannot say leaves it unsaid", () => {
    const lint = outcome({ kind: "lint", uncovered: [] });
    expect(roundState(SHA, [lint, outcome({ uncovered: left("far.ts") })])).toMatchObject({ kind: "passed", notCovered: { count: 1, files: left("far.ts") } });
    expect(roundState(SHA, [lint, outcome({ kind: "check", uncovered: left("far.ts") })])).not.toHaveProperty("notCovered");
    const unknown = roundState(SHA, [outcome({ uncovered: left("far.ts") }), outcome({ uncovered: undefined })]);
    expect(unknown).toMatchObject({ kind: "passed", coverageUnknown: true });
    expect(unknown).not.toHaveProperty("notCovered");
    expect(checkStateShort(unknown)).toBe("check state: passed (which changed files are covered is not known)");
    // The short words too say that no test had a part in it.
    expect(checkStateShort(roundState(SHA, [lint]))).toBe("check state: passed (no test command ran)");
  });

  it("counts every file and keeps the first ones", () => {
    const many = left(...Array.from({ length: 80 }, (_unused, index) => `f${index}.ts`));
    const state = roundState(SHA, [notRun(many)]);
    expect(state).toMatchObject({ kind: "not_covered", notCovered: { count: 80, files: many.slice(0, 50) } });
    expect(checkStateText(state)).toMatch(/80 changed files were not covered: f0\.ts \(outside the command's folder\), .*, and 72 more$/);
  });
});

describe("why no command is in use", () => {
  const command = (kind: "test" | "lint", gate: boolean, lastTry: ProjectCommandView["lastTry"] = null): ProjectCommandView => ({ kind, cmd: ["x"], cwdRel: "", gate, lastTry });
  const failed = { outcome: "failed" as const, at: 1, sha: null, exitCode: 1 };

  it("tells a project with none from one whose commands were never tried or whose try did not pass", () => {
    expect(noGate([], ["test"])).toBe("none");
    expect(noGate([command("lint", true)], ["test"])).toBe("none");
    expect(noGate([command("test", false)], ["test"])).toBe("not_tried");
    expect(noGate([command("test", false), command("test", false, failed)], ["test"])).toBe("try_failed");
    expect(noGate([command("test", false, failed), command("test", true)], ["test"])).toBeNull();
    expect(noGate([command("lint", true)])).toBeNull();
  });
});

describe("the one state of a result", () => {
  it.each<[string, Partial<CheckFacts>, string]>([
    ["no result at all", { result: null, project: false, workCopy: false }, "no_result"],
    ["a folder that is no project", { project: false, workCopy: false }, "not_a_project"],
    ["a project's folder", { workCopy: false }, "no_work_copy"],
    ["no test command", { noTestCommand: "none" }, "no_test_command"],
    ["a partial with no evidence", {}, "unfinished"],
    ["a failed with no evidence", { result: { status: "failed", sha: SHA } }, "unfinished"],
    ["a worker's last words", { result: { status: "unstructured", sha: null } }, "no_result"],
    ["tests Hattera could not run", { notRun: "setup failed" }, "could_not_run"],
    ["evidence for the commit", { round: passedRound }, "passed"],
    ["evidence, though the command is gone since", { round: passedRound, noTestCommand: "none" }, "passed"],
  ])("%s: %s", (_name, more, kind) => {
    expect(checkState(facts(more)).kind).toBe(kind);
  });

  it("evidence for another commit, or for a result with no commit, says nothing", () => {
    expect(checkState(facts({ round: roundState(OTHER, [outcome()]) })).kind).toBe("unfinished");
    expect(checkState(facts({ result: { status: "partial", sha: null }, round: passedRound })).kind).toBe("unfinished");
  });

  it("a done with no recorded round is never passed", () => {
    for (const status of ["done", "done_unverified"]) expect(checkState(facts({ result: { status, sha: SHA } })).kind).toBe("could_not_run");
  });
});

describe("the state in words", () => {
  it("names the commands, the commit and the files left out", () => {
    expect(checkStateText(passedRound)).toBe("passed. Hattera's run on commit aaaaaaaaaaaa: test (make check) passed, evidence E1");
    const skipped = { outcome: "not-run" as const, exitCode: null };
    expect(checkStateText(roundState(SHA, [outcome({ ...skipped, uncovered: [] })])))
      .toBe("not run: nothing to test. Hattera's run on commit aaaaaaaaaaaa: test (make check) not run, it was given no changed file, evidence E1");
    expect(checkStateText(roundState(SHA, [outcome({ ...skipped, uncovered: [{ path: "gone.ts", why: "deleted" }] })])))
      .toBe("unchecked: changes not covered. Hattera's run on commit aaaaaaaaaaaa: test (make check) not run, it was given no changed file, evidence E1. 1 changed file was not covered: gone.ts (deleted)");
    expect(checkStateText(roundState(SHA, [outcome({ uncovered: [{ path: "gone.ts", why: "deleted" }, { path: "up", why: "link" }] })])))
      .toBe("passed (changed files not covered: 2). Hattera's run on commit aaaaaaaaaaaa: test (make check) passed, evidence E1. 2 changed files were not covered: gone.ts (deleted), up (a link out of the command's folder)");
    expect(checkStateText({ kind: "could_not_run", sha: null, reason: "setup failed", commands: [] })).toBe("not run: could not run (setup failed)");
    expect(checkStateText({ kind: "unfinished" })).toBe("not run: the work did not finish");
    expect(checkStateText({ kind: "no_result" })).toBe("not run: no result");
    expect(checkStateText({ kind: "no_test_command" })).toBe("unchecked: no test command");
    expect(checkStateText({ kind: "no_test_command", why: "not_tried" })).toBe("unchecked: no test command in use: the project's are not tried yet on the default branch");
    expect(checkStateText({ kind: "no_test_command", why: "try_failed" })).toBe("unchecked: no test command in use: the last try on the default branch did not pass");
    expect(checkStateText(roundState(SHA, [outcome({ outcome: "not-run", exitCode: null, command: "one" }), outcome({ command: "two" })])))
      .toBe("passed (1 of 2 commands not run). Hattera's run on commit aaaaaaaaaaaa: test (one) not run, it was given no changed file, evidence E1; test (two) passed, evidence E1");
    expect(checkStateText({ kind: "no_work_copy" })).toBe("unchecked: no work copy");
    expect(checkStateText({ kind: "not_a_project" })).toBe("unchecked: not a project");
  });

  it("in a run list is the state alone, in the same words", () => {
    expect(checkStateShort(passedRound)).toBe("check state: passed");
    expect(checkStateShort({ kind: "could_not_run", sha: null, reason: "setup failed", commands: [] })).toBe("check state: not run: could not run");
    expect(checkStateShort({ kind: "no_test_command", why: "not_tried" })).toBe("check state: unchecked: no test command in use");
    expect(checkStateShort({ kind: "not_covered", sha: SHA, commands: [], notCovered: { count: 1, files: [] } })).toBe("check state: unchecked: changes not covered");
  });

  it("puts several runs on one line, alike ones together, and leaves out those with no state", () => {
    expect(checkStatesLine([{ id: "R1", state: null }])).toBe("");
    expect(checkStatesLine([{ id: "R1", state: { kind: "no_result" } }, { id: "R2", state: { kind: "no_result" } }, { id: "R3", state: null }])).toBe("check state: not run: no result");
    expect(checkStatesLine([{ id: "R1", state: { kind: "no_result" } }, { id: "R2", state: { kind: "unfinished" } }]))
      .toBe("check state: run R1 not run: no result | run R2 not run: the work did not finish");
  });

  it("caps a list of files", () => {
    expect(namedFiles(["a", "b"], 2)).toBe("a, b");
    expect(namedFiles(["a", "b", "c", "d"], 2)).toBe("a, b, and 2 more");
  });
});
