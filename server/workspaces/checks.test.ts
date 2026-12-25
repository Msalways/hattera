// P2-22 acceptance tests: run_checks runs the project's own commands in a
// workspace, returns reduced output under 4,000 characters with an evidence
// id, keeps the full output as a blob and an append-only evidence row, and
// "done" is refused while the tests fail. Fixture repositories in temporary
// folders; the test command is this checkout's own vitest, run on one file
// of the fixture. No server is started.
import { appendFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { createDelegateInternal, RUN_CHECKS_PATH, DELEGATED_RESULT_PATH } from "../routing/delegate-internal.ts";
import { createOutbox } from "../routing/outbox.ts";
import { createTimerService } from "../routing/timers.ts";
import type { BotRecord } from "../store.ts";
import { mainGit, setGates, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { createBlobStore } from "./blobs.ts";
import { roundState } from "./check-state.ts";
import { blocks, CHECKS_TEXT_LIMIT, checksText, createChecks, directLaunch, doneRefusal, loginShellLaunch, parseRunChecks, passed } from "./checks.ts";
import { argumentBytes } from "./changed-files.ts";
import { newAside } from "./git-kind.ts";
import { reduceOutput } from "./reduce.ts";
import { janitorNotice, scheduleWorkspaceUpkeep } from "./upkeep.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

const VITEST = join(dirname(createRequire(import.meta.url).resolve("vitest/package.json")), "vitest.mjs");
const TEST_COMMAND = [process.execPath, VITEST, "run", "--globals", "--root", ".", "sum.test.js"];

async function setUp(options: { failing?: boolean; maxCommandBytes?: number } = {}) {
  const fixture = await workspaceFixture(opened, { setup: null });
  await setGates(fixture.projects, fixture.projectId, "app", [
    { kind: "test", cmd: TEST_COMMAND, cwdRel: "", timeoutMs: 60_000 },
    { kind: "lint", cmd: [process.execPath, "-e", "console.log('lint clean')"], cwdRel: "" },
  ]);
  // A command in use has passed on the default branch, so what it names is
  // there; the work adds a test to it.
  writeFileSync(join(fixture.repo, "sum.test.js"), 'test("sum keeps zero", () => { expect(0 + 0).toBe(0); });\n');
  mainGit(fixture.repo, "add", "-A");
  mainGit(fixture.repo, "commit", "-q", "-m", "a test");
  const workspace = await fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "slice", branch: "v2/p2-99-checks" });
  const path = fixture.gitKind.pathOf(workspace.id);
  writeFileSync(join(path, "sum.test.js"), [
    `test("sum adds", () => { expect(1 + 2).toBe(${options.failing === false ? 3 : 4}); });`,
    `test("sum keeps zero", () => { expect(0 + 0).toBe(0); });`,
    "",
  ].join("\n"));
  // The test runner keeps its cache there; a done needs it ignored, as a real
  // project has it.
  appendFileSync(join(path, ".gitignore"), "node_modules/\n");
  worktreeGit(path, "add", "-A");
  worktreeGit(path, "commit", "-q", "-m", "add a test");
  const blobs = createBlobStore(fixture.hdb, join(temp("omb-blobs-"), "blobs"));
  const checks = createChecks({ db: fixture.hdb.db, workspaces: fixture.workspaces, projects: fixture.projects, blobs, pathOf: (id) => fixture.gitKind.pathOf(id), gitKind: fixture.gitKind,
    // A fixed environment: no profile, no secrets of this process.
    env: () => ({ PATH: dirname(process.execPath), HOME: path, NO_COLOR: "1" }), launch: directLaunch, ...(options.maxCommandBytes !== undefined ? { maxCommandBytes: options.maxCommandBytes } : {}) });
  return { ...fixture, workspace, path, blobs, checks };
}

describe("run_checks (P2-22)", () => {
  it("a failing vitest test: exit code 1, the test's name and first lines, under 4,000 characters, and evidence whose blob holds the full output", async () => {
    const { checks, workspace, blobs, hdb, path } = await setUp();
    const results = await checks.run({ workspaceId: workspace.id, runId: null, kinds: ["test"] });
    expect(results).toHaveLength(1);
    const [test] = results;
    expect(test).toMatchObject({ kind: "test", exitCode: 1, timedOut: false, sha: worktreeGit(path, "rev-parse", "HEAD").trim() });
    expect(test!.failures).toEqual([{ name: "sum.test.js > sum adds", lines: [expect.stringMatching(/AssertionError: expected 3 to be 4/)] }]);
    const text = checksText(results);
    expect(text.length).toBeLessThan(CHECKS_TEXT_LIMIT);
    expect(text).toMatch(/^test: failed \(exit 1\)/);
    expect(text).toContain("✗ sum.test.js > sum adds");
    const row = hdb.db.prepare("SELECT * FROM evidence WHERE id = ?").get(test!.evidenceId) as { blob_sha: string; exit_code: number; command_kind: string; sha: string };
    expect(row).toMatchObject({ exit_code: 1, command_kind: "test", sha: test!.sha });
    const full = blobs.read(row.blob_sha)!.toString("utf8");
    expect(full).toContain("sum keeps zero");
    expect(full.length).toBeGreaterThan(0);
  });

  it("all of a project's commands when no kind is named; a passing command lists no failures", async () => {
    const { checks, workspace } = await setUp({ failing: false });
    const results = await checks.run({ workspaceId: workspace.id, runId: null });
    expect(results.map((result) => [result.kind, result.exitCode, result.failures.length])).toEqual([["test", 0, 0], ["lint", 0, 0]]);
    expect(doneRefusal(results)).toBeNull();
  });

  it("the model cannot pass a command: the body takes the workspace, the kinds and a filter only, and a filter is never an option", () => {
    expect(parseRunChecks({ command: "rm -rf /" })).toEqual({ ok: false, error: expect.stringMatching(/takes workspace_id, kinds and filter only \(not command\)/) });
    expect(parseRunChecks({ kinds: ["test", "deploy"] })).toMatchObject({ ok: false });
    expect(parseRunChecks({ filter: "--config=/tmp/evil.js" })).toMatchObject({ ok: false, error: expect.stringMatching(/not an option/) });
    expect(parseRunChecks({ filter: "a; rm -rf /" })).toMatchObject({ ok: false });
    expect(parseRunChecks({ kinds: ["test"], filter: "sum adds" })).toEqual({ ok: true, value: { workspaceId: null, kinds: ["test"], filter: "sum adds" } });
  });

  it("the login shell gets a fixed script and the arguments as separate words, never a joined string", () => {
    expect(loginShellLaunch("/bin/zsh")(["pnpm", "test", "a b; rm -rf /"])).toEqual({ file: "/bin/zsh", args: ["-l", "-c", 'PATH="$PATH${1:+:$1}"; shift; exec "$@"', "hattera-check", "", "pnpm", "test", "a b; rm -rf /"] });
  });

  it("a command past its time limit is stopped and recorded as evidence too", async () => {
    const { checks, workspace, projects, projectId, hdb } = await setUp();
    await setGates(projects, projectId, "app", [{ kind: "build", cmd: [process.execPath, "-e", "setTimeout(() => {}, 60000)"], cwdRel: "", timeoutMs: 1_000 }]);
    const [build] = await checks.run({ workspaceId: workspace.id, runId: null });
    expect(build).toMatchObject({ kind: "build", exitCode: null, timedOut: true });
    expect(hdb.db.prepare("SELECT timed_out FROM evidence WHERE id = ?").get(build!.evidenceId)).toEqual({ timed_out: 1 });
    expect(checksText([build!])).toMatch(/^build: could not run \(it reached its time limit\)/);
  });

  it("evidence rows reject updates and deletes, and a blob's name is the hash of its content", async () => {
    const { checks, workspace, hdb, blobs } = await setUp({ failing: false });
    const [result] = await checks.run({ workspaceId: workspace.id, runId: null, kinds: ["lint"] });
    expect(() => hdb.db.prepare("UPDATE evidence SET exit_code = 1 WHERE id = ?").run(result!.evidenceId)).toThrow(/append-only/);
    expect(() => hdb.db.prepare("DELETE FROM evidence WHERE id = ?").run(result!.evidenceId)).toThrow(/append-only/);
    const { blob_sha: sha } = hdb.db.prepare("SELECT blob_sha FROM evidence WHERE id = ?").get(result!.evidenceId) as { blob_sha: string };
    const { createHash } = await import("node:crypto");
    expect(createHash("sha256").update(blobs.read(sha)!).digest("hex")).toBe(sha);
    expect(blobs.put(blobs.read(sha)!).sha256).toBe(sha);
  });

  it("pruning removes an old blob no live run names and keeps one a live run's evidence names", async () => {
    const { hdb, runs, workspace, projectId } = await setUp();
    let clock = Date.UTC(2026, 0, 1);
    const blobs = createBlobStore(hdb, join(temp("omb-blobs-prune-"), "blobs"), () => clock);
    const live = runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", workspaceId: workspace.id });
    const done = runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", workspaceId: workspace.id });
    runs.transition(done.id, "cancelled", { reason: "test" });
    const evidence = (runId: string, sha: string) => hdb.db.prepare(`INSERT INTO evidence (id, run_id, workspace_id, project_id, sha, kind, command_kind, exit_code, duration_ms, blob_sha, created_at)
      VALUES (?, ?, ?, ?, NULL, 'command', 'test', 0, 1, ?, ?)`).run(`ev-${runId}`, runId, workspace.id, projectId, sha, clock);
    const kept = blobs.put("output of the live run");
    const old = blobs.put("output of an ended run");
    evidence(live.id, kept.sha256);
    evidence(done.id, old.sha256);
    clock += 31 * 24 * 60 * 60 * 1000;
    const ended = (runId: string) => {
      const run = runs.get(runId);
      return !run || ["cancelled", "succeeded", "failed", "interrupted"].includes(run.status);
    };
    expect(blobs.prune({ liveRun: (runId) => !ended(runId) })).toEqual([old.sha256]);
    expect(blobs.read(old.sha256)).toBeNull();
    expect(blobs.get(old.sha256)?.prunedAt).toBe(clock);
    expect(blobs.read(kept.sha256)?.toString()).toBe("output of the live run");
    // Per project, oldest first, past the size cap; a live run's blob still stays.
    const big = blobs.put("x".repeat(100));
    evidence(done.id + "-big", big.sha256);
    expect(blobs.prune({ liveRun: (runId) => !ended(runId), maxBytesPerProject: 50 })).toEqual([big.sha256]);
    expect(blobs.read(kept.sha256)).not.toBeNull();
  });
});

describe("a command that takes the changed files", () => {
  /** Prints its arguments; fails when one of them is bad.txt. */
  const PRINT = [process.execPath, "-e", "console.log(JSON.stringify(process.argv.slice(1))); process.exit(process.argv.includes('./bad.txt') ? 3 : 0)", "--", "{changed}", "--last"];

  async function changedSetUp(cwdRel = "", maxCommandBytes?: number) {
    const fixture = await setUp(maxCommandBytes === undefined ? {} : { maxCommandBytes });
    await setGates(fixture.projects, fixture.projectId, "app", [{ kind: "test", cmd: PRINT, cwdRel }]);
    const commit = (files: Record<string, string>) => {
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(fixture.path, name)), { recursive: true });
        writeFileSync(join(fixture.path, name), text);
      }
      worktreeGit(fixture.path, "add", "-A");
      worktreeGit(fixture.path, "commit", "-q", "-m", "more");
    };
    const run = () => fixture.checks.run({ workspaceId: fixture.workspace.id, runId: null, kinds: ["test"] });
    return { ...fixture, commit, run };
  }

  it("gets everything the workspace changed since it started, each file one argument, and names what was left out", async () => {
    const { commit, run, path, repo } = await changedSetUp();
    commit({ "a b; $(x).txt": "1\n", "-n.txt": "1\n" });
    worktreeGit(path, "rm", "-q", "README.md");
    commit({ "deep/c.txt": "1\n" });
    // The default branch moving on is not this workspace's change.
    writeFileSync(join(repo, "elsewhere.txt"), "1\n");
    mainGit(repo, "add", "-A");
    mainGit(repo, "commit", "-q", "-m", "elsewhere");
    const [result] = await run();
    expect(result).toMatchObject({ ran: true, exitCode: 0, skippedFiles: [{ path: "README.md", why: "deleted" }], files: ["./-n.txt", "./.gitignore", "./a b; $(x).txt", "./deep/c.txt", "./sum.test.js"] });
    expect(JSON.parse(result!.tail[0]!)).toEqual([...result!.files!, "--last"]);
    expect(checksText([result!])).toMatch(/^test: passed in .* on 5 changed file\(s\) · .*\{changed\}[\s\S]*changed files left out: README\.md \(deleted\)/);
  });

  it("is given only files in its own folder, relative to it", async () => {
    const { commit, run } = await changedSetUp("web");
    commit({ "web/a.txt": "1\n", "website/b.txt": "1\n" });
    const [result] = await run();
    expect(result).toMatchObject({ files: ["./a.txt"], skippedFiles: [{ path: ".gitignore", why: "outside" }, { path: "sum.test.js", why: "outside" }, { path: "website/b.txt", why: "outside" }] });
  });

  it("is not run when no file is left, which is no failure and is said plainly, with evidence", async () => {
    const { run, hdb } = await changedSetUp("web");
    const [result] = await run();
    expect(result).toMatchObject({ outcome: "not-run", ran: false, exitCode: null, timedOut: false, files: [], skippedFiles: [{ path: ".gitignore", why: "outside" }, { path: "sum.test.js", why: "outside" }] });
    expect(passed(result!)).toBe(false);
    expect(blocks(result!)).toBe(false);
    expect(doneRefusal([result!])).toBeNull();
    expect(checksText([result!])).toMatch(/^test: not run, it was given no changed file/);
    expect(hdb.db.prepare("SELECT exit_code, timed_out, ran FROM evidence WHERE id = ?").get(result!.evidenceId)).toEqual({ exit_code: null, timed_out: 0, ran: 0 });
  });

  it("splits a list too long for one command line over several runs, and one failing run fails the command", async () => {
    // Room for the command and a few files; the names are short, since a long
    // path is refused on some systems.
    const { commit, run, hdb, blobs } = await changedSetUp("", PRINT.reduce((sum, arg) => sum + argumentBytes(arg), 0) + 200);
    commit(Object.fromEntries(Array.from({ length: 40 }, (_unused, index) => [`file-${index}.txt`, "1\n"])));
    const [good] = await run();
    expect(good).toMatchObject({ ran: true, exitCode: 0 });
    expect(good!.files).toHaveLength(42);
    const { blob_sha: sha } = hdb.db.prepare("SELECT blob_sha FROM evidence WHERE id = ?").get(good!.evidenceId) as { blob_sha: string };
    expect(blobs.read(sha)!.toString("utf8")).toMatch(/\[run 2 of \d+\]/);
    // Sorted first, so the failure is in the first run and the last passes.
    commit({ "bad.txt": "1\n" });
    const [bad] = await run();
    expect(bad).toMatchObject({ exitCode: 3, timedOut: false });
    expect(passed(bad!)).toBe(false);
    expect(blocks(bad!)).toBe(true);
  });

  it("is not fooled by a replace ref, which a worker can set to make its change look empty", async () => {
    const { commit, run, path } = await changedSetUp();
    commit({ "b.txt": "1\n" });
    const [head, base] = [worktreeGit(path, "rev-parse", "HEAD").trim(), worktreeGit(path, "rev-parse", "main").trim()];
    worktreeGit(path, "replace", head, base);
    expect(worktreeGit(path, "diff-tree", "-r", "--name-only", base, head)).toBe("");
    expect((await run())[0]).toMatchObject({ outcome: "passed", files: ["./.gitignore", "./b.txt", "./sum.test.js"] });
  });

  it("has one time limit for all its runs", async () => {
    // No room for two files on one line: a run for each of the three.
    const { commit, run, projects, projectId } = await changedSetUp("", 1);
    commit({ "third.txt": "1\n" });
    // Each run fits the limit alone; the three together do not.
    await setGates(projects, projectId, "app", [{ kind: "test", cmd: [process.execPath, "-e", "setTimeout(() => {}, 900)", "--", "{changed}"], cwdRel: "", timeoutMs: 1_500 }]);
    const [result] = await run();
    expect(result).toMatchObject({ outcome: "failed", exitCode: null, timedOut: true });
    expect(result!.durationMs).toBeLessThan(2_600);
  });

  it("is not given a link that leads out of its folder", async () => {
    const { commit, run, path } = await changedSetUp("web");
    commit({ "web/a.txt": "1\n" });
    symlinkSync("a.txt", join(path, "web", "in"));
    symlinkSync("../sum.test.js", join(path, "web", "up"));
    symlinkSync("/etc/hosts", join(path, "web", "out"));
    commit({});
    expect((await run())[0]).toMatchObject({ files: ["./a.txt", "./in"], skippedFiles: [{ path: ".gitignore", why: "outside" }, { path: "sum.test.js", why: "outside" }, { path: "web/out", why: "link" }, { path: "web/up", why: "link" }] });
  });

  describe("in a review checkout", () => {
    it("gets the whole change of the reviewed work, also after its work copy moved on", async () => {
      const { commit, path, checks, gitKind, projectId, runs, workspace } = await changedSetUp();
      commit({ "b.txt": "1\n" });
      const sha = await gitKind.head(workspace.id);
      const run = runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", workspaceId: workspace.id });
      runs.transition(run.id, "running");
      runs.transition(run.id, "succeeded", { result: { status: "done", workspace: { workspaceId: workspace.id, headSha: sha } } });
      writeFileSync(join(path, "later.txt"), "1\n");
      commit({});
      const review = await gitKind.createReview({ projectId, componentId: "app", sha });
      const [result] = await checks.run({ workspaceId: review.id, runId: null, kinds: ["test"] });
      expect(result).toMatchObject({ outcome: "passed", sha, files: ["./.gitignore", "./b.txt", "./sum.test.js"] });
    });

    it("of an integration branch's head gets what the branch brought in", async () => {
      const { checks, gitKind, projectId, workspace, workspaces } = await changedSetUp();
      const target = await gitKind.integration(projectId, "app", { branch: "hattera/integration/x" });
      const merged = await gitKind.merge(target.id, await gitKind.head(workspace.id), "merge", newAside());
      if (!merged.merged) throw new Error("not merged");
      workspaces.setHead(target.id, merged.head);
      const review = await gitKind.createReview({ projectId, componentId: "app", sha: merged.head });
      expect((await checks.run({ workspaceId: review.id, runId: null, kinds: ["test"] }))[0]).toMatchObject({ files: ["./.gitignore", "./sum.test.js"] });
    });

    it("of a commit no work copy made is refused, never called checked", async () => {
      const { checks, gitKind, projectId, workspace } = await changedSetUp();
      const review = await gitKind.createReview({ projectId, componentId: "app", sha: await gitKind.head(workspace.id) });
      await expect(checks.run({ workspaceId: review.id, runId: null, kinds: ["test"] })).rejects.toThrow(/no work copy of Hattera's is known to have made/);
    });
  });

  it("a command limited to a folder does not cover files outside it, and one for the whole project covers every file", async () => {
    const { commit, checks, workspace, projects, projectId } = await changedSetUp();
    commit({ "web/a.txt": "1\n", "far.txt": "1\n" });
    const NOOP = [process.execPath, "-e", ""];
    await setGates(projects, projectId, "app", [{ kind: "test", cmd: NOOP, cwdRel: "web" }, { kind: "lint", cmd: NOOP, cwdRel: "" }]);
    const results = await checks.run({ workspaceId: workspace.id, runId: null });
    expect(results.map((result) => result.uncovered?.map((file) => file.path))).toEqual([[".gitignore", "far.txt", "sum.test.js"], []]);
    expect(results[0]).not.toHaveProperty("skippedFiles");
    expect(roundState("a", results)).toMatchObject({ kind: "passed", notCovered: { count: 3 } });
  });

  it("a refused done says what to do when the failing tests are not the worker's", async () => {
    const { commit, run } = await changedSetUp();
    commit({ "bad.txt": "1\n" });
    expect(doneRefusal(await run())).toContain("If the failing tests are not from your change, submit partial and name them.");
  });
});

describe("only gates judge work", () => {
  it("a command that never passed on the default branch is neither listed nor run, and the refusal says why", async () => {
    const { checks, projects, projectId, workspace } = await setUp();
    await projects.editComponent(projectId, "app", { commands: [{ kind: "test", cmd: ["true"], cwdRel: "" }] });
    expect(checks.commandsFor(workspace.id)).toEqual([]);
    await expect(checks.run({ workspaceId: workspace.id, runId: null, kinds: ["test"] })).rejects.toThrow(/has no test command in use: the project's are not tried yet on the default branch; the owner tries commands in Settings/);
    await expect(checks.run({ workspaceId: workspace.id, runId: null, kinds: ["lint"] })).rejects.toThrow(/has no lint command/);
  });
});

describe("done is refused while the tests fail (P2-22, Q53)", () => {
  async function submitWith(failing: boolean) {
    const fixture = await setUp({ failing });
    const run = fixture.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", botId: "worker",
      threadId: "worker-thread", sessionKey: "worker-thread", workspaceId: fixture.workspace.id });
    fixture.runs.transition(run.id, "running");
    const submitted: unknown[] = [];
    const spine = {
      // Slice 2: submit_result reads the component's risk areas from projects.
      runs: fixture.runs, checks: fixture.checks, workspaces: fixture.workspaces, gitKind: fixture.gitKind, projects: fixture.projects,
      // Slice 3a: submit_result asks whether the run is a review chain's step; none is here.
      chains: { stepOf: () => null },
      delegations: { live: () => fixture.runs.get(run.id), submit: (_thread: string, _bot: string, result: unknown) => { submitted.push(result); return { ok: true, value: fixture.runs.get(run.id) }; } },
    };
    const handle = createDelegateInternal({ spine: () => spine } as never);
    const caller = { threadId: "worker-thread", depth: 9, openedThreads: 0, delegatedRunId: run.id };
    const call = (path: string, body: unknown) => handle("POST", path, async () => body, caller, { id: "worker" } as BotRecord);
    return { ...fixture, run, submitted, call };
  }

  it("a done with a failing test is refused with the failure, and nothing is recorded", async () => {
    const { call, submitted, hdb, run } = await submitWith(true);
    const reply = await call(DELEGATED_RESULT_PATH, { status: "done", summary: "all done" });
    expect(reply).toMatchObject({ status: 409, body: { error: expect.stringMatching(/"done" is refused[\s\S]*✗ sum.test.js > sum adds/) } });
    expect(submitted).toEqual([]);
    expect(hdb.db.prepare("SELECT count(*) AS n FROM evidence WHERE run_id = ?").get(run.id)).toEqual({ n: 1 });
    // partial is the worker's honest answer, and is taken as it is.
    expect(await call(DELEGATED_RESULT_PATH, { status: "partial", summary: "tests still fail" })).toMatchObject({ status: 200 });
  });

  it("a done with passing tests is taken, stamped with the checks Hattera ran", async () => {
    const { call, submitted } = await submitWith(false);
    expect(await call(DELEGATED_RESULT_PATH, { status: "done", summary: "all done" })).toMatchObject({ status: 200, body: { checked: 1 } });
    expect(submitted).toEqual([expect.objectContaining({ status: "done", checks: [expect.objectContaining({ kind: "test", passed: true, evidenceId: expect.any(String) })] })]);
  });

  it("a worker's run_checks runs in its own workspace only", async () => {
    const { call } = await submitWith(true);
    const own = await call(RUN_CHECKS_PATH, { kinds: ["lint"] });
    expect(own).toMatchObject({ status: 200, body: { passed: true, text: expect.stringMatching(/^lint: passed/) } });
    expect(await call(RUN_CHECKS_PATH, { workspaceId: "01OTHERWORKSPACE0000000000" })).toMatchObject({ status: 403 });
    expect(await call(RUN_CHECKS_PATH, { command: ["rm", "-rf", "/"] })).toMatchObject({ status: 400 });
  });
});

describe("daily upkeep (P2-21, P2-22)", () => {
  it("the janitor's daily notice counts what can go, once a day, through the outbox; nothing is removed", async () => {
    const { hdb } = await setUp();
    const timers = createTimerService(hdb, { alarm: { set: () => null, clear: () => {} } });
    const outbox = createOutbox(hdb, timers);
    const now = () => Date.UTC(2026, 11, 17, 9);
    const janitor = { report: async () => ({ staleDays: 7, entries: [
      { class: "remove" }, { class: "remove" }, { class: "stale" }, { class: "keep" },
    ] as never }) };
    expect(await janitorNotice({ janitor, outbox, now })).toEqual({ remove: 2, stale: 1 });
    await janitorNotice({ janitor, outbox, now });
    const rows = hdb.db.prepare("SELECT key, payload_json FROM outbox WHERE kind = 'notify_owner'").all() as { key: string; payload_json: string }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.payload_json)).toMatchObject({ topic: "janitor", message: "2 merged own folders can be removed; 1 unmerged own folder is stale. Open Folder cleanup to review them." });
    expect(await janitorNotice({ janitor: { report: async () => ({ staleDays: 7, entries: [] }) }, outbox, now })).toEqual({ remove: 0, stale: 0 });
  });

  it("one durable timer of each kind is pending, and each sets the next when it fires", async () => {
    const { hdb } = await setUp();
    let clock = Date.UTC(2026, 11, 17, 9);
    const timers = createTimerService(hdb, { now: () => clock, alarm: { set: () => null, clear: () => {} } });
    const outbox = createOutbox(hdb, timers, { now: () => clock });
    let pruned = 0;
    const deps = { timers, outbox, janitor: { report: async () => ({ staleDays: 7, entries: [] }) }, blobs: { prune: () => { pruned += 1; return []; } }, liveRun: () => false, now: () => clock };
    // A restart registers the handlers again over the same timers: still one of each.
    scheduleWorkspaceUpkeep({ ...deps, timers: createTimerService(hdb, { now: () => clock, alarm: { set: () => null, clear: () => {} } }) });
    scheduleWorkspaceUpkeep(deps);
    expect(timers.pending().map((timer) => timer.kind).sort()).toEqual(["evidence_prune", "workspace_janitor"]);
    clock += 24 * 60 * 60 * 1000;
    await timers.fireDue();
    expect(pruned).toBe(1);
    expect(timers.pending().map((timer) => [timer.kind, timer.dueAt])).toEqual(expect.arrayContaining([["evidence_prune", clock + 24 * 60 * 60 * 1000], ["workspace_janitor", clock + 24 * 60 * 60 * 1000]]));
  });
});

describe("reducers", () => {
  it("tsc and eslint-style output name each failure", () => {
    expect(reduceOutput("typecheck", "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.\n", 2).failures)
      .toEqual([{ name: "src/a.ts:3:7 TS2322", lines: ["Type 'string' is not assignable to type 'number'."] }]);
    expect(reduceOutput("lint", "/repo/src/b.ts\n  4:1  error  Unexpected var  no-var\n\n1 problem\n", 1).failures)
      .toEqual([{ name: "/repo/src/b.ts:4:1 no-var", lines: ["Unexpected var"] }]);
    expect(reduceOutput("build", "compiling\nfatal: something broke\n", 1).failures).toEqual([{ name: "fatal: something broke", lines: [] }]);
  });
});

describe("migration 0070", () => {
  it("keeps every timer through the timers rebuild and takes the two new kinds", async () => {
    const { openHdb } = await import("../hdb/open.ts");
    const { HDB_MIGRATIONS } = await import("../hdb/migrations/index.ts");
    const dataDir = temp("omb-0070-");
    const before = openHdb({ dataDir, appVersion: "9.9.9", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 70) });
    before.db.prepare("INSERT INTO timers (id, kind, ref, due_at, state, created_at, payload_json) VALUES ('t1', 'backup', 'daily', 5, 'pending', 1, NULL)").run();
    before.db.prepare("INSERT INTO timers (id, kind, ref, due_at, state, fired_at, created_at, payload_json) VALUES ('t2', 'run_resume', 'r1', 5, 'fired', 6, 1, '{\"rerun\":true}')").run();
    expect(() => before.db.prepare("INSERT INTO timers (id, kind, ref, due_at, state, created_at) VALUES ('t3', 'workspace_janitor', 'daily', 5, 'pending', 1)").run()).toThrow(/CHECK/);
    before.close();
    const after = openHdb({ dataDir, appVersion: "9.9.9" });
    opened.push(after);
    expect(after.db.prepare("SELECT id, kind, state, payload_json FROM timers ORDER BY id").all()).toEqual([
      { id: "t1", kind: "backup", state: "pending", payload_json: null },
      { id: "t2", kind: "run_resume", state: "fired", payload_json: "{\"rerun\":true}" },
    ]);
    after.db.prepare("INSERT INTO timers (id, kind, ref, due_at, state, created_at) VALUES ('t3', 'workspace_janitor', 'daily', 5, 'pending', 1)").run();
    expect(() => after.db.prepare("INSERT INTO timers (id, kind, ref, due_at, state, created_at) VALUES ('t4', 'backup', 'daily', 9, 'pending', 1)").run()).toThrow(/UNIQUE/);
  });
});
