// The check state's pure rules (stage 1, slice 1): what a round of commands
// showed, the one state each result gets, and its words.
import { describe, expect, it } from "vitest";

import type { CheckRoundState } from "../../shared/check-state.ts";
import { checkState, checkStatesLine, checkStateText, namedFiles, roundState, type CheckFacts, type CheckOutcome } from "./check-state.ts";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const outcome = (more: Partial<CheckOutcome> = {}): CheckOutcome => ({ kind: "test", command: "make check", exitCode: 0, timedOut: false, evidenceId: "E1", ...more });
const passedRound: CheckRoundState = roundState(SHA, [outcome()]);
const facts = (more: Partial<CheckFacts> = {}): CheckFacts => ({ result: { status: "partial", sha: SHA }, project: true, workCopy: true, testCommand: true, round: null, ...more });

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

  it("nothing to test when no command had a file left; one that ran decides, and the files left out are named either way", () => {
    const skipped = outcome({ ran: false, exitCode: null, skippedFiles: ["gone.ts"] });
    expect(roundState(SHA, [skipped])).toEqual({ kind: "nothing_to_test", sha: SHA, commands: [{ kind: "test", command: "make check", outcome: "skipped" }], skippedFiles: ["gone.ts"] });
    expect(roundState(SHA, [skipped, outcome({ skippedFiles: ["gone.ts", "far.ts"] })])).toMatchObject({ kind: "passed", skippedFiles: ["gone.ts", "far.ts"] });
  });
});

describe("the one state of a result", () => {
  it.each<[string, Partial<CheckFacts>, string]>([
    ["no result at all", { result: null, project: false, workCopy: false }, "no_result"],
    ["a folder that is no project", { project: false, workCopy: false }, "not_a_project"],
    ["a project's folder", { workCopy: false }, "no_work_copy"],
    ["no test command", { testCommand: false }, "no_test_command"],
    ["a partial with no evidence", {}, "unfinished"],
    ["a failed with no evidence", { result: { status: "failed", sha: SHA } }, "unfinished"],
    ["a worker's last words", { result: { status: "unstructured", sha: null } }, "no_result"],
    ["tests Hattera could not run", { notRun: "setup failed" }, "could_not_run"],
    ["evidence for the commit", { round: passedRound }, "passed"],
    ["evidence, though the command is gone since", { round: passedRound, testCommand: false }, "passed"],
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
    expect(checkStateText(passedRound)).toBe("passed. Hattera's test run on commit aaaaaaaaaaaa: test (make check) passed, evidence E1");
    expect(checkStateText(roundState(SHA, [outcome({ ran: false, skippedFiles: ["gone.ts"] })])))
      .toBe("not run: nothing to test. Hattera's test run on commit aaaaaaaaaaaa: test (make check) skipped. files left out: gone.ts");
    expect(checkStateText({ kind: "could_not_run", sha: null, reason: "setup failed", commands: [] })).toBe("not run: could not run (setup failed)");
    expect(checkStateText({ kind: "unfinished" })).toBe("not run: the work did not finish");
    expect(checkStateText({ kind: "no_result" })).toBe("not run: no result");
    expect(checkStateText({ kind: "no_test_command" })).toBe("unchecked: no test command");
    expect(checkStateText({ kind: "no_work_copy" })).toBe("unchecked: no work copy");
    expect(checkStateText({ kind: "not_a_project" })).toBe("unchecked: not a project");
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
