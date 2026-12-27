// Hattera never runs git with settings a worker can write (H1 of the engine
// sandbox plan). Each route a worker has to those settings is planted with
// marker programs, one per kind git starts by a setting; each does nothing
// but touch a file in the test's own temp folder. Then every operation of
// Hattera's that touches the work copy runs, and no marker may be there. A
// control shows that plain git in the same work copy does start them.
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import type { Run } from "../routing/runs.ts";
import { fixtureRepo, mainGit, rewritePointer, setGates, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { listWorkingFiles } from "../working-files.ts";
import { createBlobStore } from "./blobs.ts";
import { createChecks, directLaunch } from "./checks.ts";
import { createGitKind, newAside } from "./git-kind.ts";
import { integrate } from "./integrate.ts";
import { createJanitor } from "./janitor.ts";
import { createSandboxedSetup } from "./sandboxed-setup.ts";
import { createWorktreeTurns } from "./turn-checkpoints.ts";
import { createCommandTries } from "./try-commands.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

const slashes = (path: string) => path.replaceAll("\\", "/");

/** Marker programs and the settings that name them. */
function programs() {
  const folder = temp("omb-markers-");
  const ran = join(folder, "ran");
  mkdirSync(ran);
  const script = join(folder, "mark.sh");
  // `cat` hands a filter's content through, so git goes on to the next.
  writeFileSync(script, `#!/bin/sh\ntouch '${slashes(ran)}/'"$1"\ncase "$1" in clean|smudge) cat;; textconv) cat "$2";; esac\nexit 0\n`, { mode: 0o755 });
  const program = (name: string) => `sh '${slashes(script)}' ${name}`;
  const hooks = join(folder, "hooks");
  mkdirSync(hooks);
  for (const hook of ["post-checkout", "post-index-change", "reference-transaction", "pre-merge-commit", "commit-msg", "post-merge", "prepare-commit-msg", "post-commit"]) {
    writeFileSync(join(hooks, hook), `#!/bin/sh\n${program(`hook-${hook}`)}\n`, { mode: 0o755 });
  }
  const settings: [string, string][] = [
    ["filter.evil.clean", program("clean")], ["filter.evil.smudge", program("smudge")], ["filter.evilproc.process", program("process")],
    ["core.fsmonitor", program("fsmonitor")], ["diff.external", program("external")], ["diff.evil.textconv", program("textconv")], ["diff.evil.command", program("command")],
    ["merge.evil.driver", program("driver")], ["core.hooksPath", slashes(hooks)], ["core.pager", program("pager")], ["core.editor", program("editor")],
  ];
  return {
    /** Writes the settings in a git folder's own config. */
    plant: (gitDir: string) => { for (const [key, value] of settings) worktreeGit(folder, "config", "--file", join(gitDir, "config"), key, value); },
    ran: () => readdirSync(ran).sort(),
    clear: () => { for (const name of readdirSync(ran)) rmSync(join(ran, name)); },
  };
}
const ATTRIBUTES = "*.txt filter=evil diff=evil merge=evil\n*.md filter=evilproc diff=evil merge=evil\n";

type Fixture = Awaited<ReturnType<typeof setUp>>;
async function setUp() {
  const fixture = await workspaceFixture(opened, { setup: null });
  const { hdb, workspaces, projects, gitKind, repo, projectId } = fixture;
  const checks = createChecks({ db: hdb.db, workspaces, projects, blobs: createBlobStore(hdb, join(temp("omb-blobs-"), "blobs")), pathOf: (id) => gitKind.pathOf(id), gitKind,
    env: () => ({ PATH: [dirname(process.execPath), process.env.PATH].join(delimiter), NO_COLOR: "1" }), launch: directLaunch });
  const janitor = createJanitor({ projects, workspaces, gitKind, runs: fixture.runs, root: fixture.root, outbox: { enqueue: () => ({ id: "x" }) } as never });
  await setGates(projects, projectId, "app", [{ kind: "test", cmd: [process.execPath, "-e", "", "--", "{changed}"], cwdRel: "" }]);
  const slice = async (key: string) => {
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: `hattera/${key}`, sliceKey: key });
    const path = gitKind.pathOf(workspace.id);
    writeFileSync(join(path, ".gitattributes"), ATTRIBUTES);
    writeFileSync(join(path, "a.txt"), "one\n");
    writeFileSync(join(path, "README.md"), "changed\n");
    worktreeGit(path, "add", "-A");
    worktreeGit(path, "commit", "-q", "-m", key);
    return { id: workspace.id, path, head: worktreeGit(path, "rev-parse", "HEAD").trim(), branch: workspace.branch! };
  };
  return { ...fixture, checks, janitor, slice, programs: programs(), adminOf: (path: string) => readFileSync(join(path, ".git"), "utf8").replace("gitdir: ", "").trim(), repoGit: join(repo, ".pgit") };
}

/** A copy of the project's git folder with the worker's settings in it. */
function hostileCopy(fixture: Fixture, path: string): string {
  const evil = join(temp("omb-evil-git-"), "git");
  cpSync(fixture.repoGit, evil, { recursive: true, filter: (from) => !from.includes(join(".pgit", "worktrees")) });
  const admin = fixture.adminOf(path);
  for (const file of ["HEAD", "index"]) cpSync(join(admin, file), join(evil, file));
  fixture.programs.plant(evil);
  return evil;
}

/** The routes a worker has to settings git reads, planted in a work copy. */
const ROUTES: [string, (fixture: Fixture, path: string) => void, RegExp | null][] = [
  ["the pointer file names a git folder of the worker's", (fixture, path) => rewritePointer(path, hostileCopy(fixture, path)), /its \.git file names /],
  ["the work copy's own admin folder names another common folder", (fixture, path) => writeFileSync(join(fixture.adminOf(path), "commondir"), `${hostileCopy(fixture, path)}\n`), /its commondir names another git folder/],
  ["the admin folder has settings of its own", (fixture, path) => {
    // Only the owner may turn these on for a project; once on, each work copy has a file of them.
    mainGit(fixture.repo, "config", "extensions.worktreeConfig", "true");
    fixture.programs.plant(fixture.adminOf(path));
    cpSync(join(fixture.adminOf(path), "config"), join(fixture.adminOf(path), "config.worktree"));
  }, /its config\.worktree sets filter\.evil\.clean/],
  ["a repository of its own inside the work copy, committed as a submodule", (fixture, path) => {
    const inner = join(path, "inner");
    mkdirSync(inner);
    worktreeGit(inner, "init", "-q");
    writeFileSync(join(inner, ".gitattributes"), ATTRIBUTES);
    writeFileSync(join(inner, "a.txt"), "inner\n");
    worktreeGit(inner, "add", "-A");
    worktreeGit(inner, "commit", "-q", "-m", "inner");
    worktreeGit(path, "add", "inner");
    worktreeGit(path, "commit", "-q", "-m", "a submodule");
    fixture.programs.plant(join(inner, ".git"));
    writeFileSync(join(inner, "a.txt"), "inner, changed\n");
  }, null],
];

/** Git as anyone would run it there. The planted filter is no real one, so
 * git may end with an error once it has started it. */
function plainStatus(path: string): void {
  try {
    worktreeGit(path, "status", "--porcelain");
  } catch {
    // What it started is what counts.
  }
}

/** Runs each operation, whatever it answers, and says which programs ran. */
async function started(fixture: Fixture, operations: [string, () => unknown][]): Promise<Record<string, string[]>> {
  const found: Record<string, string[]> = {};
  for (const [name, operation] of operations) {
    fixture.programs.clear();
    await Promise.resolve().then(operation).catch(() => undefined);
    const ran = fixture.programs.ran();
    if (ran.length) found[name] = ran;
  }
  return found;
}

describe("no program a worker's git settings name is started by Hattera", () => {
  it.each(ROUTES)("in a slice: %s", async (_name, plant, refusal) => {
    const fixture = await setUp();
    const { gitKind, checks, janitor } = fixture;
    const { id, path, head } = await fixture.slice("hostile");
    plant(fixture, path);
    writeFileSync(join(path, "a.txt"), "two\n");
    writeFileSync(join(path, "README.md"), "changed again\n");
    writeFileSync(join(path, "new.txt"), "new\n");
    fixture.programs.clear();
    // The control: git in the work copy itself starts them.
    plainStatus(path);
    expect(fixture.programs.ran()).not.toEqual([]);
    // A work copy changed under Hattera is said to be that, not followed.
    if (refusal) {
      const said = new RegExp(`is not as Hattera made it: .*${refusal.source}`.replace(": .*its", ": its"));
      await expect(gitKind.uncommitted(id)).rejects.toThrow(said);
      await expect(gitKind.head(id)).rejects.toThrow(said);
      await expect(gitKind.remove(id)).rejects.toThrow(said);
      expect(existsSync(join(path, "new.txt"))).toBe(true);
    } else expect((await gitKind.uncommitted(id)).tracked).toEqual(["README.md", "a.txt", "inner"]);
    const turns = createWorktreeTurns(gitKind);
    let kept = { before: head, after: head };
    expect(await started(fixture, [
      ["uncommitted", () => gitKind.uncommitted(id)], ["status", () => gitKind.status(id)], ["head", () => gitKind.head(id)], ["offBranch", () => gitKind.offBranch(id)],
      ["diff", () => gitKind.diff(id, { hunks: true })], ["filesInside", () => gitKind.filesInside(id, ["inner/"])], ["contains", () => gitKind.contains(id, head)], ["unseen", () => gitKind.unseen(id, ["a.txt", "inner/a.txt"])],
      ["markRun", () => gitKind.markRun(id, "run-1", "start")], ["snapshot", () => gitKind.snapshot(id, "x")],
      ["turn start", async () => { kept = { ...kept, before: await turns.start(id) }; }], ["turn keep", async () => { writeFileSync(join(path, "a.txt"), "three\n"); kept = await turns.keep(id, kept.before, "t"); }],
      ["turn diff", () => turns.diff(id, kept, "a.txt")], ["turn check", () => turns.check(id, kept, ["a.txt"])], ["turn restore", () => turns.restore(id, kept, "a.txt")], ["turn drop", () => turns.drop(id, "t")],
      ["checks", () => checks.run({ workspaceId: id, runId: null })], ["janitor report", () => janitor.report()], ["janitor apply", () => janitor.apply({ stale: [id] })],
      ["remove", () => gitKind.remove(id, { keepBranch: true })],
    ])).toEqual({});
  });

  it.each(ROUTES)("when a slice is merged, and in the integration copy: %s", async (_name, plant) => {
    const fixture = await setUp();
    const { gitKind, runs, workspaces, leases, projects, checks } = fixture;
    const deps = { runs, workspaces, leases, gitKind, projects, checks };
    const done = async (key: string): Promise<{ run: Run; path: string }> => {
      const made = await fixture.slice(key);
      writeFileSync(join(made.path, `${key}.txt`), "x\n");
      worktreeGit(made.path, "add", "-A");
      worktreeGit(made.path, "commit", "-q", "-m", "more");
      const run = runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", botId: "worker", threadId: `t-${key}`, sessionKey: `s-${key}`,
        workspaceId: made.id, requester: { botId: "lead", threadId: "lead-thread" } });
      runs.transition(run.id, "running");
      runs.transition(run.id, "succeeded", { result: { status: "done", summary: key, artifacts: [], openQuestions: [], proposedSplit: [],
        workspace: { workspaceId: made.id, purpose: "slice", branch: made.branch, headSha: worktreeGit(made.path, "rev-parse", "HEAD").trim(), diff: { files: 1, added: 1, removed: 0 } } } });
      return { run: runs.get(run.id)!, path: made.path };
    };
    const first = await done("first");
    const { workspaceId } = await integrate(deps, { runs: [first.run.id] }, runs.askedBy("lead", {}));
    const slice = await done("second");
    plant(fixture, slice.path);
    const target = gitKind.pathOf(workspaceId);
    expect(await started(fixture, [["a hostile slice", () => integrate(deps, { runs: [slice.run.id], workspaceId }, runs.askedBy("lead", {}))]])).toEqual({});
    const third = await done("third");
    plant(fixture, target);
    const at = worktreeGit(target, "rev-parse", "HEAD").trim();
    expect(leases.mergeTake).toBeTypeOf("function");
    expect(await started(fixture, [
      ["a hostile integration copy", () => integrate(deps, { runs: [third.run.id], workspaceId }, runs.askedBy("lead", {}))],
      ["the merge steps", async () => {
        leases.mergeTake(workspaceId, "job");
        writeFileSync(join(target, "a.txt"), "left\n");
        for (const step of [() => gitKind.setLeftAside(workspaceId, at, newAside()), () => gitKind.merge(workspaceId, third.run.id, "m", newAside()), () => gitKind.merge(workspaceId, "hattera/third", "m", newAside()),
          () => gitKind.moveBack(workspaceId, at, newAside()), () => gitKind.abortMerge(workspaceId, newAside())]) await step().catch(() => undefined);
      }],
    ])).toEqual({});
  });

  it("in a review checkout: the clone's own config, and a submodule's", async () => {
    const fixture = await setUp();
    const { gitKind, checks } = fixture;
    const made = await fixture.slice("reviewed");
    ROUTES[3]![1](fixture, made.path);
    const sha = worktreeGit(made.path, "rev-parse", "HEAD").trim();
    const review = await gitKind.createReview({ projectId: fixture.projectId, componentId: "app", sha });
    const path = gitKind.pathOf(review.id);
    fixture.programs.plant(join(path, ".git"));
    const inner = join(path, "inner");
    cpSync(join(made.path, "inner"), inner, { recursive: true });
    appendFileSync(join(path, "a.txt"), "touched by a tool\n");
    fixture.programs.clear();
    plainStatus(path);
    expect(fixture.programs.ran()).not.toEqual([]);
    expect(await started(fixture, [
      ["reviewCheck", () => gitKind.reviewCheck(review.id)], ["diff", () => gitKind.diff(review.id, { hunks: true })], ["head", () => gitKind.head(review.id)], ["uncommitted", () => gitKind.uncommitted(review.id)],
      ["checks", () => checks.run({ workspaceId: review.id, runId: null })], ["remove", () => gitKind.remove(review.id)],
    ])).toEqual({});
    expect(existsSync(path)).toBe(false);
  });

  it("after a setup in the sandbox that rewrote the pointer", async () => {
    const fixture = await setUp();
    const { projects, projectId, workspaces, root, manifestDir, repo } = fixture;
    const made = await fixture.slice("model");
    const evil = hostileCopy(fixture, made.path);
    const script = `const fs = require('fs'); fs.writeFileSync('.gitattributes', ${JSON.stringify(ATTRIBUTES)}); fs.writeFileSync('README.md', 'x'); fs.rmSync('.git'); fs.writeFileSync('.git', ${JSON.stringify(`gitdir: ${slashes(evil)}\n`)})`;
    writeFileSync(join(repo, "hattera.workspace.json"), JSON.stringify({ setup: { default: [process.execPath, "-e", script] } }));
    mainGit(repo, "add", "-A");
    mainGit(repo, "commit", "-q", "-m", "setup");
    await projects.editComponent(projectId, "app", { sandbox: { on: true, setupNetwork: "none", readable: [] } });
    // A stand-in that confines nothing, so the setup gets as far as it can.
    const sandboxedSetup = createSandboxedSetup({ env: () => ({ PATH: dirname(process.execPath) }), sandbox: { installed: () => undefined,
      open: async ({ env }) => ({ start: (argv) => ({ file: argv[0]!, args: argv.slice(1) }), env, ended: async () => ({ programs: [], planted: [] }), close: async () => undefined }) } });
    const gitKind = createGitKind({ projects, workspaces, root, manifestDir, instanceId: "setup", hooksFolder: temp("omb-hooks-"), ownGitFolder: temp("omb-own-"), sandboxedSetup, ownerSetup: null });
    fixture.programs.clear();
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "hattera/set-up", sliceKey: "set-up" });
    expect(workspace).toMatchObject({ state: "setup-failed", stateReason: expect.stringMatching(/is not as Hattera made it: its \.git file names/) });
    expect(fixture.programs.ran()).toEqual([]);
  });

  it("a repository nested in the work copy: one no commit holds, and one in a submodule's place", async () => {
    const fixture = await setUp();
    const { gitKind } = fixture;
    const { id, path } = await fixture.slice("nested");
    const library = join(fixtureRepo({ setup: null }), ".pgit");
    worktreeGit(path, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib");
    worktreeGit(path, "commit", "-q", "-m", "a submodule");
    expect(await gitKind.uncommitted(id)).toMatchObject({ tracked: [], untracked: [] });
    const nested = (at: string) => {
      mkdirSync(at, { recursive: true });
      worktreeGit(at, "init", "-q");
      writeFileSync(join(at, ".gitattributes"), ATTRIBUTES);
      writeFileSync(join(at, "a.txt"), "nested\n");
      worktreeGit(at, "add", "-A");
      worktreeGit(at, "commit", "-q", "-m", "nested");
      fixture.programs.plant(join(at, ".git"));
      writeFileSync(join(at, "a.txt"), "nested, changed\n");
      return worktreeGit(at, "rev-parse", "HEAD").trim();
    };
    const plain = nested(join(path, "plain"));
    rmSync(join(path, "lib"), { recursive: true });
    const replaced = nested(join(path, "lib"));
    fixture.programs.clear();
    // It is work no commit holds: one entry for the whole repository, and
    // the submodule by its name.
    expect(await gitKind.uncommitted(id)).toMatchObject({ tracked: ["lib"], untracked: ["plain/"] });
    // A snapshot keeps each by its commit, as git does.
    const kept = await gitKind.snapshot(id, "x");
    expect(worktreeGit(path, "ls-tree", kept, "lib", "plain").trim().split("\n")).toEqual([`160000 commit ${replaced}\tlib`, `160000 commit ${plain}\tplain`]);
    expect(await gitKind.remove(id, { keepBranch: true })).toMatchObject({ state: "kept", stateReason: "uncommitted changes" });
    expect(fixture.programs.ran()).toEqual([]);
    // The submodule at its commit again, with an edit inside.
    rmSync(join(path, "plain"), { recursive: true });
    rmSync(join(path, "lib"), { recursive: true });
    worktreeGit(path, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    expect(await gitKind.uncommitted(id)).toMatchObject({ tracked: [], untracked: [] });
    writeFileSync(join(path, "lib", "new.txt"), "x\n");
    expect((await gitKind.uncommitted(id)).tracked).toEqual(["lib"]);
  });

  it("the files of a conversation's folder: a work copy, and any other repository", async () => {
    const fixture = await setUp();
    const { id, path } = await fixture.slice("files");
    ROUTES[1]![1](fixture, path);
    fixture.programs.clear();
    const workCopy = () => fixture.gitKind.listFiles(id).catch(() => null);
    expect(await listWorkingFiles(path, "a.txt", { workCopy })).toMatchObject({ ok: true, files: [{ path: "a.txt" }] });
    const own = temp("omb-own-folder-");
    worktreeGit(own, "init", "-q");
    writeFileSync(join(own, ".gitattributes"), ATTRIBUTES);
    writeFileSync(join(own, "a.txt"), "one\n");
    worktreeGit(own, "add", "-A");
    fixture.programs.plant(join(own, ".git"));
    writeFileSync(join(own, "a.txt"), "two\n");
    expect(await listWorkingFiles(own, "a.txt")).toMatchObject({ ok: true, files: [{ path: "a.txt" }] });
    expect(fixture.programs.ran()).toEqual([]);
    plainStatus(own);
    expect(fixture.programs.ran()).not.toEqual([]);
  });

  it("a filter the owner set for the project still runs on a worker's file: it is the owner's program", async () => {
    const fixture = await setUp();
    const { id, path } = await fixture.slice("owners");
    fixture.programs.plant(fixture.repoGit);
    writeFileSync(join(path, ".gitattributes"), "*.txt filter=evil\n");
    writeFileSync(join(path, "a.txt"), "two\n");
    fixture.programs.clear();
    await fixture.gitKind.snapshot(id, "x");
    expect(fixture.programs.ran()).toContain("clean");
    // Not the ones Hattera turns off for its own calls, wherever the owner set them.
    mainGit(fixture.repo, "config", "extensions.worktreeConfig", "true");
    const hooks = mainGit(fixture.repo, "config", "core.hooksPath").trim();
    mainGit(fixture.repo, "config", "--worktree", "core.hooksPath", hooks);
    const { id: second } = await fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "slice", branch: "hattera/copied", sliceKey: "copied" });
    expect(worktreeGit(fixture.gitKind.pathOf(second), "config", "--worktree", "core.hooksPath").trim()).toBe(hooks);
    fixture.programs.clear();
    await fixture.gitKind.markRun(second, "run-2", "start");
    expect(fixture.programs.ran().filter((name) => name === "fsmonitor" || name.startsWith("hook-"))).toEqual([]);
  });

  it("in a try, whose command rewrites the pointer", async () => {
    const fixture = await setUp();
    const { gitKind, projects, projectId, workspaces, checks } = fixture;
    const made = await fixture.slice("model");
    const evil = hostileCopy(fixture, made.path);
    await projects.editComponent(projectId, "app", { commands: [{ kind: "test", cmd: [process.execPath, "-e", `const fs = require('fs'); fs.writeFileSync('.gitattributes', ${JSON.stringify(ATTRIBUTES)}); fs.writeFileSync('README.md', 'x'); fs.rmSync('.git'); fs.writeFileSync('.git', ${JSON.stringify(`gitdir: ${slashes(evil)}\n`)})`], cwdRel: "" }] });
    const tries = createCommandTries({ projects, workspaces, gitKind, checks });
    fixture.programs.clear();
    tries.start(projectId, "app");
    await expect.poll(() => tries.latest(projectId, "app")?.state, { timeout: 20_000 }).not.toBe("running");
    expect(fixture.programs.ran()).toEqual([]);
    expect(projects.get(projectId)!.components[0]!.commands[0]!.gate).toBe(false);
  });
});
