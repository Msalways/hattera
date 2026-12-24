import { describe, expect, it } from "vitest";

import { checkStateDetails, checkStateLabel } from "./check-state";
import type { CheckState } from "../../shared/check-state";

const sha = "abcdef0123456789";

describe("the check state in the owner's words", () => {
  it.each<[CheckState, string]>([
    [{ kind: "passed", sha, commands: [] }, "Passed"],
    [{ kind: "failed", sha, commands: [] }, "Failed"],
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
});
