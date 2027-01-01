// Who reads easy work: the lead, from its own report, only while everything
// that makes that enough is known to hold.
import { describe, expect, it } from "vitest";

import { DOING_ASSURANCE, leadReads, leadReadsLine, testsToRead } from "./assurance.ts";
import type { DelegatedResult } from "./delegate.ts";

const SHA = "a".repeat(40);
const run = { botId: "builder", requester: { botId: "lead", threadId: "t" }, previousRunId: null, fixesRunId: null, reviewGroupId: null,
  risk: { level: "normal" as const, source: "default" as const, reason: null, raisedAt: null, area: null } };
const stamp = { workspaceId: "w", purpose: "slice" as const, branch: "b", headSha: SHA, diff: { files: 1, added: 1, removed: 1 }, patch: "-a\n+b" };
const test = { kind: "test" as const, command: "pnpm test", outcome: "passed" as const };
const passed = { kind: "passed" as const, sha: SHA, commands: [test], onlyChecks: false };
const result = (more: Partial<DelegatedResult> = {}): DelegatedResult =>
  ({ status: "done", summary: "s", artifacts: [], openQuestions: [], proposedSplit: [], workspace: stamp, checkState: passed, ...more });
const normal = DOING_ASSURANCE.normal;
const edited = { count: 1, files: [{ path: "total.test.ts", why: "edited" as const }] };
const unsettled = { kind: "start_checks_failed" as const, sha: SHA, commands: [test], ownChecks: edited,
  startChecks: { outcome: "failed" as const, base: SHA, tree: SHA, commands: [{ ...test, outcome: "failed" as const }] } };

describe("who reads easy work", () => {
  it("is the lead when its report holds the whole change and the project's tests passed on it", () => {
    expect(leadReads(run, result(), normal, "easy")).toBe(true);
    expect(leadReads(run, result(), normal, "very_easy")).toBe(true);
  });

  it("is the lead too when the work changed the text of tests, which the report shows", () => {
    const added = { ...passed, ownChecks: { count: 1, files: [{ path: "a.test.ts", why: "extended" as const }] }, startChecks: { ...unsettled.startChecks, outcome: "passed" as const, commands: [test] } };
    expect(leadReads(run, result({ checkState: added }), normal, "easy")).toBe(true);
    expect(testsToRead(result({ checkState: added }))).toBeNull();
    expect(leadReads(run, result({ checkState: unsettled }), normal, "easy")).toBe(true);
    expect(leadReadsLine("r", undefined, testsToRead(result({ checkState: unsettled })))).toMatch(/total\.test\.ts.*does not pass.*run_id r before/);
    expect(leadReadsLine("r")).not.toContain("request_review");
  });

  it.each([
    ["normal work", run, result(), normal, "normal"],
    ["hard work", run, result(), normal, "hard"],
    ["a level nobody knows", run, result(), normal, null],
    ["high risk", { ...run, risk: { ...run.risk, level: "high" as const } }, result(), DOING_ASSURANCE.high, "easy"],
    ["a policy that always asks", run, result(), { ...normal, review: "always" as const }, "easy"],
    ["a redo", { ...run, previousRunId: "before" }, result(), normal, "easy"],
    ["the fix of work that was delivered", { ...run, fixesRunId: "delivered" }, result(), normal, "easy"],
    ["a slice of a review group", { ...run, reviewGroupId: "g" }, result(), normal, "easy"],
    ["a lead that did it itself", { ...run, botId: "lead" }, result(), normal, "easy"],
    ["work nobody asked for", { ...run, requester: null }, result(), normal, "easy"],
    ["a part of the work", run, result({ status: "partial" }), normal, "easy"],
    ["work its maker did not call done", run, result({ status: "done_unverified" }), normal, "easy"],
    ["a change its report cannot hold", run, result({ workspace: { ...stamp, patch: undefined } }), normal, "easy"],
    ["no known check", run, result({ checkState: undefined }), normal, "easy"],
    ["no tests in the project", run, result({ checkState: { kind: "no_test_command" } }), normal, "easy"],
    ["a pass on another commit", run, result({ checkState: { ...passed, sha: "b".repeat(40) } }), normal, "easy"],
    ["a pass in which no test ran", run, result({ checkState: { ...passed, commands: [{ ...test, kind: "typecheck" }] } }), normal, "easy"],
    ["a pass with the test left out", run, result({ checkState: { ...passed, commands: [{ ...test, outcome: "skipped" }] } }), normal, "easy"],
    ["a pass that does not cover all of it", run, result({ checkState: { ...passed, notCovered: { count: 1, files: ["a.sql"] } } as never }), normal, "easy"],
    ["a pass of which the cover is not known", run, result({ checkState: { ...passed, coverageUnknown: true } }), normal, "easy"],
    ...(["deleted", "switched_off", "command", "settings", "added"] as const).map((why) =>
      [`work with a test ${why}`, run, result({ checkState: { ...passed, ownChecks: { count: 2, files: [{ path: "a.test.ts", why: "edited" }, { path: "b", why }] } } }), normal, "easy"] as const),
    ["changed checks not all named", run, result({ checkState: { ...passed, ownChecks: { count: 60, files: [{ path: "a.test.ts", why: "edited" }] } } }), normal, "easy"],
    ["changed checks that could not be read", run, result({ checkState: { kind: "own_checks_changed", sha: SHA, commands: [test], ownChecks: { count: 0, files: [], unread: "git" } } }), normal, "easy"],
    ["changed tests on another commit", run, result({ checkState: { ...unsettled, sha: "b".repeat(40) } }), normal, "easy"],
    ["changed tests that do not cover all of it", run, result({ checkState: { ...unsettled, coverageUnknown: true } }), normal, "easy"],
    ["work that is nothing but checks", run, result({ checkState: { ...passed, onlyChecks: true } }), normal, "easy"],
    ["a pass from before that was looked at", run, result({ checkState: { kind: "passed", sha: SHA, commands: [test] } }), normal, "easy"],
  ] as const)("is a second bot for %s", (_what, who, what, step, level) => {
    expect(leadReads(who, what, step, level)).toBe(false);
  });
});
