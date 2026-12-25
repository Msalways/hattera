import { describe, expect, it } from "vitest";

import { checkStateDetails, checkStateLabel } from "./check-state";
import type { CheckState } from "../../shared/check-state";

const sha = "abcdef0123456789";

describe("the check state in the owner's words", () => {
  it.each<[CheckState, string]>([
    [{ kind: "passed", sha, commands: [] }, "Passed"],
    [{ kind: "failed", sha, commands: [] }, "Failed"],
    [{ kind: "own_checks_changed", sha, commands: [], ownChecks: { count: 1, files: [{ path: "a.test.ts", why: "deleted" }] } }, "No verdict: this work changed its own checks"],
    [{ kind: "own_checks_changed", sha, commands: [], ownChecks: { count: 0, files: [], unread: "git is away" } }, "No verdict: not known whether this work changed its own checks"],
    [{ kind: "passed", sha, commands: [], ownChecks: { count: 1, files: [{ path: "a.test.ts", why: "deleted" }] }, startChecks: { outcome: "passed", base: sha, tree: sha, commands: [{ kind: "test", command: "a", outcome: "passed" }] } }, "Passed (it changed its own checks and passes those it started with)"],
    [{ kind: "passed", sha, commands: [], ownChecks: { count: 1, files: [{ path: "a.test.ts", why: "edited" }] }, startChecks: { outcome: "passed", base: sha, tree: sha, commands: [{ kind: "test", command: "a", outcome: "skipped" }] } }, "Passed (it changed its own checks and no other code)"],
    [{ kind: "start_checks_failed", sha, commands: [], ownChecks: { count: 1, files: [{ path: "a.test.ts", why: "deleted" }] }, startChecks: { outcome: "failed", base: sha, tree: sha, commands: [] } }, "Not passed: it does not pass the checks it started with"],
    [{ kind: "nothing_to_test", sha, commands: [] }, "Not run: nothing to test"],
    [{ kind: "could_not_run", sha, reason: "setup failed", commands: [] }, "Not run: could not run (setup failed)"],
    [{ kind: "unfinished" }, "Not run: the work did not finish"],
    [{ kind: "no_result" }, "Not run: no result"],
    [{ kind: "no_test_command" }, "Unchecked: no test command"],
    [{ kind: "no_test_command", why: "none" }, "Unchecked: no test command"],
    [{ kind: "no_test_command", why: "not_tried" }, "Unchecked: no test command in use: the project's are not tried yet on the default branch"],
    [{ kind: "no_test_command", why: "try_failed" }, "Unchecked: no test command in use: the last try on the default branch did not pass"],
    [{ kind: "passed", sha, commands: [{ kind: "test", command: "a", outcome: "passed" }, { kind: "test", command: "b", outcome: "skipped" }] }, "Passed (1 of 2 commands not run)"],
    [{ kind: "passed", sha, commands: [], notCovered: { count: 2, files: [] } }, "Passed (changed files not covered: 2)"],
    [{ kind: "passed", sha, commands: [{ kind: "lint", command: "a", outcome: "passed" }], coverageUnknown: true }, "Passed (no test command ran; which changed files are covered is not known)"],
    [{ kind: "not_covered", sha, commands: [], notCovered: { count: 1, files: [] } }, "Unchecked: changes not covered"],
    [{ kind: "no_work_copy" }, "Unchecked: no work copy"],
    [{ kind: "not_a_project" }, "Unchecked: not a project"],
  ])("%o reads %s", (state, words) => {
    expect(checkStateLabel(state)).toBe(words);
  });

  it("names the commands, the commit and the files left out", () => {
    expect(checkStateDetails({ kind: "passed", sha, commands: [{ kind: "test", command: "make check", outcome: "passed" }], notCovered: { count: 3, files: [{ path: "gone.ts", why: "deleted" }] } }))
      .toEqual(["test: make check (passed)", "On commit abcdef012345", "Changed files not covered: 3: gone.ts (deleted), …"]);
    expect(checkStateDetails({ kind: "no_result" })).toEqual([]);
  });

  it("names what the work changed of its own checks first, also beside a failure", () => {
    const ownChecks = { count: 2, files: [{ path: "a.test.ts", why: "edited" as const }, { path: "Makefile", why: "command" as const }] };
    for (const kind of ["own_checks_changed", "failed"] as const) {
      expect(checkStateDetails({ kind, sha, commands: [], ownChecks })).toEqual([
        "Files that check this work and that it changed: 2: a.test.ts (existing test lines changed or removed), Makefile (says what a check command runs)",
        "A clean run proves nothing until someone has looked at that change",
      ]);
    }
  });
});
