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
import { mainGit, setGates, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { createBlobStore } from "./blobs.ts";
import { createChecks, directLaunch } from "./checks.ts";
import { newAside } from "./git-kind.ts";
import { integrate } from "./integrate.ts";
import { createJanitor } from "./janitor.ts";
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
  const checks = createChecks({ db: hdb.db, workspaces, projects, blobs: createBlobStore(hdb, join(temp("omb-blobs-"), "blobs")), pathOf: (id) => gitKind.pathOf(id),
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
const ROUTES: [string, (fixture: Fixture, path: string) => void][] = [
  ["the pointer file names a git folder of the worker's", (fixture, path) => writeFileSync(join(path, ".git"), `gitdir: ${hostileCopy(fixture, path)}\n`)],
  ["the work copy's own admin folder names another common folder", (fixture, path) => writeFileSync(join(fixture.adminOf(path), "commondir"), `${hostileCopy(fixture, path)}\n`)],
  ["the admin folder has settings of its own", (fixture, path) => {
    // Only the owner may turn these on for a project; once on, each work copy has a file of them.
    mainGit(fixture.repo, "config", "extensions.worktreeConfig", "true");
    fixture.programs.plant(fixture.adminOf(path));
    cpSync(join(fixture.adminOf(path), "config"), join(fixture.adminOf(path), "config.worktree"));
  }],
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
  }],
];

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
  it.each(ROUTES)("in a slice: %s", async (_name, plant) => {
    const fixture = await setUp();
    const { gitKind, checks, janitor } = fixture;
    const { id, path, head } = await fixture.slice("hostile");
    plant(fixture, path);
    writeFileSync(join(path, "a.txt"), "two\n");
    writeFileSync(join(path, "README.md"), "changed again\n");
    writeFileSync(join(path, "new.txt"), "new\n");
    fixture.programs.clear();
    // The control: git in the work copy itself starts them.
    worktreeGit(path, "status", "--porcelain");
    expect(fixture.programs.ran()).not.toEqual([]);
    const turns = createWorktreeTurns(gitKind);
    let kept = { before: head, after: head };
    expect(await started(fixture, [
      ["uncommitted", () => gitKind.uncommitted(id)], ["status", () => gitKind.status(id)], ["head", () => gitKind.head(id)], ["offBranch", () => gitKind.offBranch(id)],
      ["diff", () => gitKind.diff(id, { hunks: true })], ["filesInside", () => gitKind.filesInside(id, ["inner/"])], ["contains", () => gitKind.contains(id, head)],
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
    worktreeGit(path, "status", "--porcelain");
    expect(fixture.programs.ran()).not.toEqual([]);
    expect(await started(fixture, [
      ["reviewCheck", () => gitKind.reviewCheck(review.id)], ["diff", () => gitKind.diff(review.id, { hunks: true })], ["head", () => gitKind.head(review.id)], ["uncommitted", () => gitKind.uncommitted(review.id)],
      ["checks", () => checks.run({ workspaceId: review.id, runId: null })], ["remove", () => gitKind.remove(review.id)],
    ])).toEqual({});
    expect(existsSync(path)).toBe(false);
  });

  it("in a try, whose command rewrites the pointer", async () => {
    const fixture = await setUp();
    const { gitKind, projects, projectId, workspaces, checks } = fixture;
    const made = await fixture.slice("model");
    const evil = hostileCopy(fixture, made.path);
    await projects.editComponent(projectId, "app", { commands: [{ kind: "test", cmd: [process.execPath, "-e", `const fs = require('fs'); fs.writeFileSync('.gitattributes', ${JSON.stringify(ATTRIBUTES)}); fs.writeFileSync('README.md', 'x'); fs.writeFileSync('.git', ${JSON.stringify(`gitdir: ${slashes(evil)}\n`)})`], cwdRel: "" }] });
    const tries = createCommandTries({ projects, workspaces, gitKind, checks });
    fixture.programs.clear();
    tries.start(projectId, "app");
    await expect.poll(() => tries.latest(projectId, "app")?.state, { timeout: 20_000 }).not.toBe("running");
    expect(fixture.programs.ran()).toEqual([]);
    expect(projects.get(projectId)!.components[0]!.commands[0]!.gate).toBe(false);
  });
});
