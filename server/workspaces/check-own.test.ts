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
import { settleDelegatedRun, startRoutingSpine, stopRoutingSpine } from "../routing/spine.ts";
import type { BotRecord } from "../store.ts";
import { checkUnstructured } from "../routing/unstructured.ts";
import { isTestFile, packageChange, parseHunks, settingsChange, testChange, type Hunk } from "./check-own.ts";
import { deliveredNotices } from "./notices.ts";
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

let threads = 0;
/** A delegated run on a work copy that starts at BASE and commits `change`. */
async function work(change: Files, commands: ProjectCommand[] = [PASSES], low = false) {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-own-")), appVersion: "9.9.9" });
  const project = await spineProject(spine, { commands });
  const main = project.repos.app!;
  write(main, BASE);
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
  spine.outbox.handle("notify_owner", () => undefined);
  spine.delegations.starting(threadId);
  const handle = createDelegateInternal({ spine: () => ({ ...spine, checks: project.checks }) } as never);
  const call = async (path: string, body: unknown) => (await handle("POST", path, async () => body, { threadId, depth: 9, openedThreads: 0, delegatedRunId: id }, { id: "builder-bot" } as BotRecord))!;
  return {
    spine, project, slice, id, threadId, call,
    done: () => call(DELEGATED_RESULT_PATH, { status: "done", summary: "s" }),
    settle: () => settleDelegatedRun(threadId, { ok: true, reply: "last words", failure: "" })!,
    run: () => spine.runs.get(id)!,
    notices: () => deliveredNotices(spine.hdb.db, 0).map(({ notice }) => notice),
    state: () => (spine.runs.get(id)!.result as DelegatedResult | null)?.checkState,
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
  it("the lead's report names the files, the owner gets one notice, and a low risk is raised so the review step takes it", async () => {
    const one = await work({ "src/sum.test.ts": null }, [PASSES], true);
    const answer = await one.call(RUN_CHECKS_PATH, {});
    expect(answer.body.text).toContain("this work changed what judges it: src/sum.test.ts (test deleted)");
    expect(await one.done()).toMatchObject({ status: 200 });
    expect(one.run().risk).toMatchObject({ level: "normal", source: "area", raisedAt: "done", area: "src/sum.test.ts" });
    const { reply } = one.settle();
    expect(reply).toContain("check state: no verdict: the work changed its own checks (1).");
    expect(reply).toContain("src/sum.test.ts (test deleted)");
    expect(reply).not.toContain("check state: passed");
    expect(one.notices()).toEqual([expect.objectContaining({ topic: "own_checks", message: expect.stringContaining("src/sum.test.ts (test deleted)") })]);
    expect(one.spine.hdb.db.prepare("SELECT DISTINCT own_checks FROM evidence").all()).toEqual([{ own_checks: 1 }]);
  });

  it("a change that leaves its checks alone tells the owner nothing and keeps its risk", async () => {
    const one = await work({ "src/more.test.ts": TEST }, [PASSES], true);
    await one.done();
    one.settle();
    expect(one.notices()).toEqual([]);
    expect(one.run().risk.level).toBe("low");
  });

  it("a worker with no submit_result is held to the same", async () => {
    const one = await work({ "src/sum.test.ts": null }, [PASSES], true);
    const checked = await checkUnstructured(one.project.deps, one.run());
    expect(checked).toMatchObject({ kind: "verified", raise: { level: "normal" } });
    settleDelegatedRun(one.threadId, { ok: true, reply: "finished", failure: "" }, undefined, checked!);
    expect(one.state()).toMatchObject({ kind: "own_checks_changed" });
    expect(one.notices()).toHaveLength(1);
  });

  it("a merge of it is not counted as checked, stands, and tells the owner no second time", async () => {
    const one = await work({ "src/sum.test.ts": null });
    await one.done();
    one.settle();
    const { spine, project } = one;
    const notify = (key: string, notice: object) => spine.outbox.enqueue({ key: `workspaces:${key}`, kind: "notify_owner", target: "owner", payload: { source: "workspaces", ...notice } }).id;
    const result = await integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind, projects: spine.projects, checks: project.checks, notices: notify }, { runs: [one.id] }, [one.run()]);
    expect(result.entries).toMatchObject([{ outcome: "merged", checked: false, check: { brief: "no verdict: the work changed its own checks (1)" } }]);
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
    const { withGit } = one.spine.gitKind;
    one.spine.gitKind.withGit = async () => { throw new Error("git is away"); };
    expect(await one.done()).toMatchObject({ status: 200 });
    one.spine.gitKind.withGit = withGit;
    expect(one.state()).toMatchObject({ kind: "own_checks_changed", ownChecks: { count: 0, unread: "git is away" } });
    one.settle();
    expect(one.notices()[0]!.message).toContain("it is not known whether");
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
  ])("test lines: %s", (_what, hunks, expected) => {
    expect(testChange(hunks)).toBe(expected);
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
    expect(packageChange(base, text({ test: "npm run unit", unit: "true", start: "node ." }), ["test"])).toBe(true);
    expect(packageChange(base, text({ test: "npm run unit", unit: "vitest", start: "node x" }), ["test"])).toBe(false);
    expect(packageChange(base, text({ pretest: "rm -r src/pay.test.ts", test: "npm run unit", unit: "vitest", start: "node ." }), ["test"])).toBe(true);
    expect(packageChange(base, text({ test: "npm run unit", unit: "vitest", start: "node ." }, { jest: { testMatch: [] } }), ["test"])).toBe(true);
    expect(packageChange(base, "{", ["test"])).toBe(true);
  });

  it("reads a diff's hunks and not its header", () => {
    expect(parseHunks("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@ it\n-a\n+b\n\\ No newline at end of file\n")).toEqual([{ removed: ["a"], added: ["b"] }]);
  });

  it.each<[string, Files, object | null]>([
    ["a test that keeps its folder and its lines under another name", { "src/sum.test.ts": null, "src/add.test.ts": TEST }, null],
    ["a test put somewhere else", { "src/sum.test.ts": null, "attic/sum.test.ts": TEST }, { path: "src/sum.test.ts", why: "moved" }],
    ["a new file a command reads first", { "GNUmakefile": "test:\n\ttrue\n" }, { path: "GNUmakefile", why: "command" }],
    ["a .gitattributes that hides the test's diff", { ".gitattributes": "*.test.ts -diff\n", "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(4)") }, { path: "src/sum.test.ts", why: "edited" }],
    ["a package of its own", { "packages/new/package.json": PACKAGE() }, null],
  ])("in git: %s", async (_what, change, expected) => {
    const state = await stateOf(change);
    if (expected === null) expect(state).toMatchObject({ kind: "passed" });
    else expect(state).toMatchObject({ kind: "own_checks_changed", ownChecks: { files: [expected] } });
  });
});
