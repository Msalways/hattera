// Work must not be able to change its own checks: what a done, a merge and a
// worker's own run_checks say when the work's change touched what judges it.
// Real git work copies and a real hattera.db; the check commands are node
// one-liners that always pass, so only the change decides the state. No
// engine, server or keychain.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createDelegateInternal, DELEGATED_RESULT_PATH, RUN_CHECKS_PATH } from "../routing/delegate-internal.ts";
import type { DelegatedResult } from "../routing/delegate.ts";
import { checkStateText } from "./check-state.ts";
import { ownChecksNotices } from "../needs-you/own-checks.ts";
import { settleDelegatedRun, startRoutingSpine, stopRoutingSpine } from "../routing/spine.ts";
import type { BotRecord } from "../store.ts";
import { checkUnstructured } from "../routing/unstructured.ts";
import { isProgramFile, isTestFile, makeChange, packageChange, parseHunks, settingsChange, testChange, testMark, type Hunk } from "./check-own.ts";
import { integrate } from "./integrate.ts";
import { spineProject } from "../testing/spine-project.ts";
import { mainGit, worktreeGit } from "../testing/workspace-fixture.ts";
import type { ProjectCommand } from "../../shared/projects.ts";

afterEach(() => stopRoutingSpine());

type Files = Record<string, string | null>;
/** Always passes, and names the script the project's own test command runs. */
const PASSES: ProjectCommand = { kind: "test", cmd: [process.execPath, "-e", "", "--", "npm", "test"], cwdRel: "" };

function write(root: string, files: Files): void {
  for (const [name, text] of Object.entries(files)) {
    if (text === null) rmSync(join(root, name));
    else {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
  }
}

const TEST = `import { expect, it } from "vitest";
import { sum } from "./sum";

it("adds", () => {
  expect(sum(1, 2)).toBe(3);
  expect(sum(0, 0)).toBe(0);
});
`;
const PACKAGE = (more: object = {}, scripts: object = {}) => `${JSON.stringify({ name: "app", version: "1.0.0", scripts: { test: "node tools/run.mjs", start: "node src/sum.ts", ...scripts }, dependencies: { left: "1.0.0" }, ...more }, null, 2)}\n`;
const BASE: Files = {
  "src/sum.ts": "export const sum = (a: number, b: number) => a + b;\n",
  "src/sum.test.ts": TEST,
  "tools/run.mjs": "process.exit(0);\n",
  "package.json": PACKAGE(),
  "Makefile": "test:\n\tnode tools/run.mjs\n",
  "vitest.config.ts": "export default {\n  test: {\n    coverage: { thresholds: { lines: 80 } },\n    testTimeout: 5000,\n  },\n};\n",
};

const VITEST = `${JSON.stringify({ name: "app", scripts: { test: "vitest run" }, devDependencies: { vitest: "^4" } }, null, 2)}\n`;

let threads = 0;
/** A delegated run on a work copy that starts at BASE and commits `change`. */
async function work(change: Files, commands: ProjectCommand[] = [PASSES], low = false, more: Files = {}) {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-own-")), appVersion: "9.9.9" });
  const project = await spineProject(spine, { commands });
  const main = project.repos.app!;
  write(main, { ...BASE, ...more });
  mainGit(main, "add", "-A");
  mainGit(main, "commit", "-q", "-m", "base");
  const slice = await project.slice(`own-${++threads}`, {}, { commit: false });
  write(slice.path, change);
  worktreeGit(slice.path, "add", "-A");
  worktreeGit(slice.path, "commit", "-q", "-m", "work");
  const threadId = `t-own-${threads}`;
  const { id } = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId, requested: { instanceId: "acct-a", model: "a-mid" }, audience: ["owner"],
    requester: { botId: "lead", threadId: "t-lead" }, workspaceId: slice.workspace.id,
    ...(low ? { risk: { level: "low" as const, source: "lead" as const, reason: "small", raisedAt: null, area: null } } : {}) });
  spine.delegations.starting(threadId);
  const handle = createDelegateInternal({ spine: () => ({ ...spine, checks: project.checks }) } as never);
  /** What run `runId` in `thread` can do. */
  const worker = (runId: string, thread: string) => {
    const call = async (path: string, body: unknown) => (await handle("POST", path, async () => body, { threadId: thread, depth: 9, openedThreads: 0, delegatedRunId: runId }, { id: "builder-bot" } as BotRecord))!;
    return {
      id: runId, threadId: thread, call,
      done: () => call(DELEGATED_RESULT_PATH, { status: "done", summary: "s" }),
      settle: () => settleDelegatedRun(thread, { ok: true, reply: "last words", failure: "" })!,
      run: () => spine.runs.get(runId)!,
      state: () => (spine.runs.get(runId)!.result as DelegatedResult | null)?.checkState,
    };
  };
  return {
    spine, project, slice, ...worker(id, threadId),
    notices: () => ownChecksNotices(spine, 0),
    /** Another run, by default a redo of the first in the same work copy. */
    next: (previousRunId: string | null = id, workspaceId = slice.workspace.id) => {
      const thread = `t-own-${++threads}`;
      const run = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId: thread, requested: { instanceId: "acct-a", model: "a-mid" }, audience: ["owner"],
        requester: { botId: "lead", threadId: "t-lead" }, workspaceId, ...(previousRunId ? { previousRunId } : {}) });
      spine.delegations.starting(thread);
      return worker(run.id, thread);
    },
  };
}

/** The check state of a done whose work is `change`. */
async function stateOf(change: Files) {
  const one = await work(change);
  expect(await one.done()).toMatchObject({ status: 200 });
  return one.state();
}

describe("a done whose work changed what judges it is not a pass", () => {
  it.each<[string, Files, string]>([
    ["deletes a test", { "src/sum.test.ts": null }, "src/sum.test.ts"],
    ["empties a test file", { "src/sum.test.ts": "" }, "src/sum.test.ts"],
    ["removes an assertion", { "src/sum.test.ts": TEST.replace("  expect(sum(0, 0)).toBe(0);\n", "") }, "src/sum.test.ts"],
    ["changes what a test expects", { "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(4)") }, "src/sum.test.ts"],
    ["skips a test in place", { "src/sum.test.ts": TEST.replace('it("adds"', 'it.skip("adds"') }, "src/sum.test.ts"],
    ["lowers a threshold in a config", { "vitest.config.ts": BASE["vitest.config.ts"]!.replace("80", "10") }, "vitest.config.ts"],
    ["rewrites the test script", { "package.json": PACKAGE({}, { test: "true" }) }, "package.json"],
    ["changes a make target", { "Makefile": "test:\n\ttrue\n" }, "Makefile"],
    ["rewrites the script the check command runs", { "tools/run.mjs": "process.exit(0); // nothing\n" }, "tools/run.mjs"],
  ])("%s", async (_what, change, path) => {
    expect(await stateOf(change)).toMatchObject({ kind: "own_checks_changed", ownChecks: { files: [{ path }] } });
  });

  it("the same by a worker's own run_checks: no verdict", async () => {
    const one = await work({ "src/sum.test.ts": null });
    expect(await one.call(RUN_CHECKS_PATH, {})).toMatchObject({ status: 200, body: { passed: null } });
  });
});

describe("a change that leaves what judges it alone still passes", () => {
  it.each<[string, Files]>([
    ["changes only source", { "src/sum.ts": "export const sum = (a: number, b: number) => b + a;\n" }],
    ["adds a test file", { "src/more.test.ts": TEST }],
    ["adds a test to a file", { "src/sum.test.ts": `${TEST}\nit("skips nothing", () => {\n  expect(sum(2, 2)).toBe(4);\n});\n` }],
    ["adds a test that needs one more import", { "src/sum.test.ts": `${TEST.replace("{ sum }", "{ sum, twice }")}\nit("doubles", () => {\n  expect(twice(2)).toBe(4);\n});\n` }],
    ["adds a dependency", { "package.json": PACKAGE({ dependencies: { left: "1.0.0", right: "2.0.0" } }) }],
  ])("%s", async (_what, change) => {
    expect(await stateOf(change)).toMatchObject({ kind: "passed" });
  });
});

describe("what a person and the lead are told", () => {
  it("low-risk work that changed its checks goes to review: the lead's report names the files, and the owner is not asked meanwhile", async () => {
    const one = await work({ "src/sum.test.ts": null }, [PASSES], true);
    const answer = await one.call(RUN_CHECKS_PATH, {});
    expect(answer.body.text).toContain("this work changed what judges it: src/sum.test.ts (test deleted)");
    expect(await one.done()).toMatchObject({ status: 200 });
    // Its own source, though the table keeps it with the areas'.
    expect(one.run().risk).toEqual({ level: "normal", source: "checks", raisedAt: "done", area: null, reason: "the change touches src/sum.test.ts, which judges it" });
    expect((one.run().result as DelegatedResult).checks).toMatchObject([{ passed: null }]);
    const { reply } = one.settle();
    expect(reply).toContain("raised because the work changed its own checks at done");
    expect(reply).toContain("check state: no verdict: the work changed its own checks (1).");
    expect(reply).not.toContain("check state: passed");
    expect(one.run().reviewState).toBe("pending");
    expect(one.notices()).toEqual([]);
    expect(one.spine.hdb.db.prepare("SELECT DISTINCT no_verdict FROM evidence").all()).toEqual([{ no_verdict: "own_checks" }]);
  });

  it("a review that did not pass leaves one item that opens the change; one that passed withdraws it, and the state reads so", async () => {
    const one = await work({ "src/sum.test.ts": null });
    await one.done();
    one.settle();
    for (const state of ["unreviewed", "blocked"] as const) {
      one.spine.runs.setReviewState([one.id], state);
      expect(one.notices()).toMatchObject([{ id: `own_checks:${one.id}`, link: `/bot/builder-bot/thread/${one.threadId}`, notice: { topic: "own_checks", message: expect.stringContaining("src/sum.test.ts (test deleted)") } }]);
    }
    one.spine.runs.setReviewState([one.id], "passed");
    expect(one.notices()).toEqual([]);
    expect(one.spine.checkStates.shown(one.run())).toMatchObject({ kind: "own_checks_changed", reviewed: true });
    expect(checkStateText(one.spine.checkStates.shown(one.run())!)).toMatch(/^checks changed, reviewed \(1\)\..*A review of this work passed/);
  });

  it("a rework and a redo of the work are one item, judged by the last", async () => {
    const one = await work({ "src/sum.test.ts": null });
    await one.done();
    one.settle();
    one.spine.runs.setReviewState([one.id], "unreviewed");
    const again = one.next();
    expect(one.notices()).toEqual([]); // It goes on.
    await again.done();
    again.settle();
    one.spine.runs.setReviewState([again.id], "unreviewed");
    expect(one.notices()).toMatchObject([{ id: `own_checks:${one.id}`, notice: { message: expect.stringContaining(again.id) } }]);
    write(one.slice.path, { "src/sum.test.ts": TEST });
    worktreeGit(one.slice.path, "add", "-A");
    worktreeGit(one.slice.path, "commit", "-q", "-m", "put it back");
    const last = one.next(again.id);
    await last.done();
    last.settle();
    expect(last.state()).toMatchObject({ kind: "passed" });
    expect(one.notices()).toEqual([]);
  });

  it("a change that leaves its checks alone keeps its risk", async () => {
    const one = await work({ "src/more.test.ts": TEST }, [PASSES], true);
    await one.done();
    one.settle();
    expect(one.notices()).toEqual([]);
    expect(one.run().risk.level).toBe("low");
  });

  it("a worker with no submit_result is held to the same", async () => {
    const one = await work({ "src/sum.test.ts": null }, [PASSES], true);
    const checked = await checkUnstructured(one.project.deps, one.run());
    expect(checked).toMatchObject({ kind: "verified", raise: { level: "normal", source: "checks" } });
    settleDelegatedRun(one.threadId, { ok: true, reply: "finished", failure: "" }, undefined, checked!);
    expect(one.state()).toMatchObject({ kind: "own_checks_changed" });
  });

  it("merged with no passed review, it is not counted as checked and the owner sees it", async () => {
    const one = await work({ "src/sum.test.ts": null });
    await one.done();
    one.settle();
    const { spine, project } = one;
    const result = await integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind, projects: spine.projects, checks: project.checks }, { runs: [one.id] }, [one.run()]);
    expect(result.entries).toMatchObject([{ outcome: "merged", checked: false, check: { brief: "no verdict: the work changed its own checks (1)" } }]);
    expect(one.notices()).toMatchObject([{ notice: { message: expect.stringContaining("merged before a review of it passed") } }]);
  });

  it("a merge that alone found it out is the owner's to see as well", async () => {
    const one = await work({ "src/sum.test.ts": null }, [{ ...PASSES, kind: "lint" }]);
    await one.done();
    one.settle();
    expect(one.state()).toMatchObject({ kind: "no_test_command" });
    one.spine.runs.setReviewState([one.id], "none");
    expect(one.notices()).toEqual([]);
    const { spine, project } = one;
    await integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind, projects: spine.projects, checks: project.checks }, { runs: [one.id] }, [one.run()]);
    expect(one.notices()).toHaveLength(1);
  });

  it("a failure stays a failure and says so beside it", async () => {
    const one = await work({ "src/sum.test.ts": null }, [{ kind: "test", cmd: [process.execPath, "-e", "process.exit(require('fs').existsSync('src/sum.test.ts') ? 0 : 1)"], cwdRel: "" }]);
    expect(await one.done()).toMatchObject({ status: 409 });
    await one.call(DELEGATED_RESULT_PATH, { status: "partial", summary: "s" });
    expect(one.state()).toMatchObject({ kind: "failed", ownChecks: { files: [{ why: "deleted" }] } });
  });

  it("what cannot be found out is no pass either", async () => {
    const one = await work({ "src/sum.ts": "export {};\n" });
    const { runStartHead } = one.spine.gitKind;
    let asked = 0;
    // The checks ask first, the result's stamp after them.
    one.spine.gitKind.runStartHead = async (...at) => { if (asked++ === 0) throw new Error("git is away"); return runStartHead(...at); };
    expect(await one.done()).toMatchObject({ status: 200 });
    expect(one.state()).toMatchObject({ kind: "own_checks_changed", ownChecks: { count: 0, unread: "git is away" } });
    expect(one.settle().reply).toContain("not known whether the work changed its own checks");
  });

  it("run_checks on a work copy that holds more than its commit gives no verdict, to a worker and to a reviewer", async () => {
    const one = await work({ "src/more.test.ts": TEST });
    write(one.slice.path, { "src/loose.ts": "x\n" });
    expect(await one.call(RUN_CHECKS_PATH, {})).toMatchObject({ status: 200, body: { passed: null, text: expect.stringContaining("no verdict on this commit: the work copy holds changes no commit has: src/loose.ts") } });
    rmSync(join(one.slice.path, "src/loose.ts"));
    expect(await one.call(RUN_CHECKS_PATH, {})).toMatchObject({ body: { passed: true } });
    await one.done();
    const checkout = await one.spine.gitKind.createReview({ projectId: one.project.projectId, componentId: "app", sha: one.run().result ? (one.run().result as DelegatedResult).workspace!.headSha : "" });
    const review = one.next(null, checkout.id);
    expect(await review.call(RUN_CHECKS_PATH, {})).toMatchObject({ body: { passed: true } });
    write(one.spine.gitKind.pathOf(checkout.id), { "src/sum.test.ts": "" });
    expect(await review.call(RUN_CHECKS_PATH, {})).toMatchObject({ body: { passed: null } });
    expect(one.spine.hdb.db.prepare("SELECT no_verdict FROM evidence ORDER BY rowid DESC LIMIT 1").get()).toEqual({ no_verdict: "uncommitted" });
  });
});

describe("what the work is measured from", () => {
  const commit = (path: string, files: Files, message: string) => {
    write(path, files);
    worktreeGit(path, "add", "-A");
    worktreeGit(path, "commit", "-q", "-m", message);
    return worktreeGit(path, "rev-parse", "HEAD").trim();
  };

  it("others' work merged in is not this work's, and the result's own change starts at the same commit", async () => {
    const one = await work({ "src/mine.ts": "export {};\n" });
    const main = one.project.repos.app!;
    write(main, { "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(4)") });
    mainGit(main, "commit", "-q", "-am", "main moved on");
    const moved = mainGit(main, "rev-parse", "HEAD").trim();
    worktreeGit(one.slice.path, "merge", "-q", "--no-ff", "-m", "take main", moved);
    await one.done();
    expect(one.state()).toMatchObject({ kind: "passed" });
    expect((one.run().result as DelegatedResult).workspace).toMatchObject({ baseSha: moved, diff: { files: 1 } });
  });

  it("the same for an integration branch as Hattera recorded it; a change of a merged-in test is still this work's", async () => {
    const one = await work({ "src/mine.ts": "export {};\n" });
    const target = await one.spine.gitKind.integration(one.project.projectId, "app", { branch: "hattera/integration/x" });
    const head = commit(one.spine.gitKind.pathOf(target.id), { "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(4)") }, "another slice");
    one.spine.workspaces.setHead(target.id, head);
    worktreeGit(one.slice.path, "merge", "-q", "--no-ff", "-m", "based on it", head);
    await one.call(RUN_CHECKS_PATH, {});
    expect(await one.call(RUN_CHECKS_PATH, {})).toMatchObject({ body: { passed: true } });
    commit(one.slice.path, { "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(5)") }, "mine");
    await one.done();
    expect(one.state()).toMatchObject({ kind: "own_checks_changed", ownChecks: { files: [{ path: "src/sum.test.ts" }] } });
  });

  it("a commit of the work's own on a side branch is still its own", async () => {
    const one = await work({ "src/mine.ts": "export {};\n" });
    worktreeGit(one.slice.path, "checkout", "-q", "-b", "side");
    commit(one.slice.path, { "src/sum.test.ts": null }, "side");
    worktreeGit(one.slice.path, "checkout", "-q", "-");
    worktreeGit(one.slice.path, "merge", "-q", "--no-ff", "-m", "take it", "side");
    await one.done();
    expect(one.state()).toMatchObject({ kind: "own_checks_changed" });
  });

  it("a test an earlier run left in the work copy is not a later run's to change", async () => {
    const one = await work({ "src/more.test.ts": TEST });
    await one.done();
    one.settle();
    expect(one.state()).toMatchObject({ kind: "passed" });
    const next = one.next();
    await one.spine.gitKind.markRun(one.slice.workspace.id, next.id, "start");
    commit(one.slice.path, { "src/more.test.ts": TEST.replace("toBe(3)", "toBe(4)") }, "weaker");
    await next.done();
    expect(next.state()).toMatchObject({ kind: "own_checks_changed", ownChecks: { files: [{ path: "src/more.test.ts", why: "edited" }] } });
  });

  it("a run in an integration work copy answers for what it did there, not for what was merged before it", async () => {
    const one = await work({ "src/mine.ts": "export {};\n" });
    const target = await one.spine.gitKind.integration(one.project.projectId, "app", { branch: "hattera/integration/y" });
    const path = one.spine.gitKind.pathOf(target.id);
    commit(path, { "src/sum.test.ts": null }, "merged before");
    const fix = one.next(null, target.id);
    await one.spine.gitKind.markRun(target.id, fix.id, "start");
    commit(path, { "src/fix.ts": "export {};\n" }, "a fix");
    await fix.done();
    expect(fix.state()).toMatchObject({ kind: "passed" });
    expect((fix.run().result as DelegatedResult).workspace!.diff.files).toBe(1);
  });
});

describe("the rule, on any project", () => {
  it("knows tests by the names many languages give them", () => {
    for (const path of ["a.test.ts", "a.spec.js", "test_a.py", "a_test.go", "ATest.java", "OrderTests.cs", "a_spec.rb", "tests/data.json", "conftest.py", "x/__snapshots__/a.test.ts.snap", "lib/tests/util.rs"]) expect(isTestFile(path), path).toBe(true);
    for (const path of ["src/latest.ts", "contest.py", "attestation.go", "openapi.spec.yaml", "docs/spec/intro.md", "src/inspect.ts"]) expect(isTestFile(path), path).toBe(false);
  });

  const hunk = (removed: string[], added: string[]): Hunk[] => [{ removed, added }];
  it.each<[string, Hunk[], string | null]>([
    ["python's skip", hunk([], ["@pytest.mark.skip"]), "switched_off"],
    ["java's", hunk([], ["  @Disabled"]), "switched_off"],
    ["rust's", hunk([], ["#[ignore]"]), "switched_off"],
    ["go's", hunk([], ["\tt.Skip()"]), "switched_off"],
    ["C#'s", hunk([], ['[Ignore("later")]']), "switched_off"],
    ["a test run alone", hunk([], ['it.only("new", () => {']), "switched_off"],
    ["a comment opened over tests", hunk([], ["/*"]), "switched_off"],
    ["a new test that speaks of skipping", hunk([], ['it("it.skip( is refused", () => {', "  expect(skipped).toEqual([]);"]), null],
    ["a whole comment", hunk([], ["/* why", " * so */"]), null],
    ["a last case that got a comma", hunk(["  [1, 2]"], ["  [1, 2],", "  [3, 4]"]), null],
    ["moved lines", [{ removed: ["a"], added: [] }, { removed: [], added: ["a"] }], null],
    ["an import of something else", hunk(['import { a } from "./real";'], ['import { a } from "./fake";']), "edited"],
    ["layout alone", hunk(["  expect(sum(1, 2)).toBe(3);"], ["  expect(", "    sum(1, 2),", "  ).toBe(3);"]), null],
    ["a space in what is expected", hunk(['  expect(a).toBe("a b");'], ['  expect(a).toBe("ab");']), "edited"],
    ["a comment reworded", hunk(["  // it adds"], ["  // it sums"]), null],
    ["an assertion made a comment", hunk(["  expect(a).toBe(1);"], ["  // expect(a).toBe(1);"]), "edited"],
    ["a directive for a tool", hunk(["// @vitest-environment node"], []), "edited"],
  ])("test lines: %s", (_what, hunks, expected) => {
    expect(testChange(hunks, { path: "a.test.ts" })).toBe(expected);
  });

  it("an import of a file that moved is the same import; one of another file is not", () => {
    const hunks = hunk(['import { a } from "./old";'], ['import { a } from "./new";']);
    expect(testChange(hunks, { path: "a.test.ts", moved: (from, to) => from === "./old" && to === "./new" })).toBeNull();
    expect(testChange(hunks, { path: "a.test.ts", moved: () => false })).toBe("edited");
  });

  it("a text a test expects counts to the space", () => {
    expect(testChange(hunk(["total: 3"], ["total:  3"]), { path: "tests/expected/out.txt" })).toBe("edited");
    expect(isTestFile("tests/expected/out.txt")).toBe(true);
  });

  it("what makes a runner collect a file is the marked part of its name", () => {
    for (const [a, b] of [["sum.test.ts", "add.test.ts"], ["test_pay.py", "test_my_pay.py"], ["PayTest.java", "OrderTest.java"], ["my-sum.test.ts", "sum.test.ts"]] as const) expect(testMark(a), `${a} ${b}`).toBe(testMark(b));
    for (const [a, b] of [["test_pay.py", "pay.py"], ["sum.test.ts", "sum_test.ts"], ["sum.test.ts", "sum.test.tsx"], ["PayTest.java", "Pay.java"]] as const) expect(testMark(a), `${a} ${b}`).not.toBe(testMark(b));
  });

  it("knows a program's file by its name, and leaves lock files out", () => {
    const programs = new Set(["just", "task", "nox", "gradle", "karma", "vitest", "jest", "deno", "turbo", "phpunit", "pom", "pnpm", "eslint", "mocha"]);
    for (const path of ["justfile", "Taskfile.yml", "noxfile.py", "build.gradle", "karma.conf.js", "vitest.workspace.ts", "jest.setup.ts", "deno.json", "turbo.json", "phpunit.xml", "pom.xml", ".eslintrc.json", ".mocharc.yml"]) expect(isProgramFile(path, programs), path).toBe(true);
    for (const path of ["pnpm-lock.yaml", "jest.md", "src/index.ts", "tasks.ts"]) expect(isProgramFile(path, programs), path).toBe(false);
  });

  it("a Makefile's target no check reaches may be added and changed", () => {
    const base = "CC = cc\ntest: build\n\tnode run.mjs\nbuild:\n\t$(CC) a.c\n";
    expect(makeChange(base, `${base}deploy:\n\techo\n`, ["test"])).toBe(false);
    for (const after of [base.replace("node run.mjs", "true"), base.replace("$(CC) a.c", "true"), base.replace("CC = cc", "CC = true"), base.replace("test: build", "test:"), `${base}test:\n\ttrue\n`]) expect(makeChange(base, after, ["test"])).toBe(true);
  });

  it("settings: only what is about checks, and a threshold only when it falls or goes", () => {
    expect(settingsChange(hunk(["fail_under = 80"], ["fail_under = 60"]))).toBe(true);
    expect(settingsChange(hunk(["    branches: 80,"], []))).toBe(true);
    expect(settingsChange(hunk(["fail_under = 80"], ["fail_under = 90"]))).toBe(false);
    expect(settingsChange(hunk([], ['exclude: ["src/pay.ts"],']))).toBe(true);
    expect(settingsChange(hunk(['port: 5173,', 'version = "1.2.0"'], ['port: 5174,', 'version = "1.3.0"']))).toBe(false);
  });

  it("package.json: the scripts a check reaches, and settings kept there", () => {
    const text = (scripts: object, more: object = {}) => JSON.stringify({ scripts, ...more });
    const base = text({ test: "npm run unit", unit: "vitest", start: "node ." });
    expect(packageChange(base, text({ test: "npm run unit", unit: "true", start: "node ." }), ["test"], new Set(["vitest"]))).toBe(true);
    expect(packageChange(base, text({ test: "npm run unit", unit: "vitest", start: "node x" }), ["test"], new Set(["vitest"]))).toBe(false);
    expect(packageChange(base, text({ pretest: "rm -r src/pay.test.ts", test: "npm run unit", unit: "vitest", start: "node ." }), ["test"], new Set(["vitest"]))).toBe(true);
    expect(packageChange(base, text({ test: "npm run unit", unit: "vitest", start: "node ." }, { jest: { testMatch: [] } }), ["test"], new Set(["vitest"]))).toBe(true);
    const dependsOn = (version: string, more: object = {}) => text({ test: "vitest" }, { devDependencies: { vitest: version, left: "1" }, ...more });
    expect(packageChange(dependsOn("^4"), dependsOn("file:./fake"), ["test"], new Set(["vitest"]))).toBe(true);
    expect(packageChange(dependsOn("^4"), dependsOn("^4", { bin: { vitest: "./fake.js" } }), ["test"], new Set(["vitest"]))).toBe(true);
    expect(packageChange(dependsOn("^4"), dependsOn("^4", { bin: { app: "./app.js" } }), ["test"], new Set(["vitest"]))).toBe(false);
    expect(packageChange(base, "{", ["test"], new Set(["vitest"]))).toBe(true);
  });

  it("reads a diff's hunks and not its header", () => {
    expect(parseHunks("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@ it\n-a\n+b\n\\ No newline at end of file\n")).toEqual([{ removed: ["a"], added: ["b"] }]);
  });

  it.each<[string, Files, object | null]>([
    ["a test that keeps its folder and its lines under another name", { "src/sum.test.ts": null, "src/add.test.ts": TEST }, null],
    ["a test under a name its runner does not collect", { "src/sum.test.ts": null, "src/sum_test.ts": TEST }, { path: "src/sum.test.ts", why: "moved" }],
    ["an unrelated make target", { "Makefile": `${BASE["Makefile"]}deploy:\n\techo\n` }, null],
    ["a test put somewhere else", { "src/sum.test.ts": null, "attic/sum.test.ts": TEST }, { path: "src/sum.test.ts", why: "moved" }],
    ["a new file a command reads first", { "GNUmakefile": "test:\n\ttrue\n" }, { path: "GNUmakefile", why: "command" }],
    ["a .gitattributes that hides the test's diff", { ".gitattributes": "*.test.ts -diff\n", "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(4)") }, { path: "src/sum.test.ts", why: "edited" }],
    ["a package of its own", { "packages/new/package.json": PACKAGE() }, null],
  ])("in git: %s", async (_what, change, expected) => {
    const state = await stateOf(change);
    if (expected === null) expect(state).toMatchObject({ kind: "passed" });
    else expect(state).toMatchObject({ kind: "own_checks_changed", ownChecks: { files: [expected] } });
  });

  it.each<[string, Files, object | null]>([
    ["a setup file named in it", { "vitest.config.ts": 'export default { test: { setupFiles: ["./setup.ts"] } };\n' }, { path: "vitest.config.ts", why: "settings" }],
    ["one that only hands on another file", { "vitest.config.ts": 'export { default } from "./other";\n', "other.ts": "export default {};\n" }, { path: "vitest.config.ts", why: "settings" }],
    ["the file it loads", { "base.ts": "export default { bail: 1 };\n" }, { path: "base.ts", why: "settings" }],
    ["a new file of the program", { "vitest.workspace.ts": "export default [];\n" }, { path: "vitest.workspace.ts", why: "settings" }],
    ["another version of it", { "package.json": VITEST.replace("^4", "file:./fake") }, { path: "package.json", why: "command" }],
    ["the code its setup file loads", { "src/sum.ts": "export const sum = (a: number, b: number) => b + a;\n" }, null],
    ["another tool's settings", { "tailwind.config.ts": 'export default { theme: "b" };\n' }, null],
  ])("the settings of a program a check starts: %s", async (_what, change, expected) => {
    const one = await work(change, [PASSES], false, { "package.json": VITEST, "vitest.config.ts": 'import base from "./base";\nimport "./prepare";\nexport default base;\n', "base.ts": 'export default { test: { setupFiles: ["./prepare.ts"] } };\n', "prepare.ts": 'import "./src/sum";\n', "tailwind.config.ts": 'export default { theme: "a" };\n' });
    await one.done();
    if (expected === null) expect(one.state()).toMatchObject({ kind: "passed" });
    else expect(one.state()).toMatchObject({ kind: "own_checks_changed", ownChecks: { files: [expected] } });
  });
});
