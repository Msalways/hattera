// "Try it": a component's commands run in a fresh work copy of its default
// branch, over fixture repositories in temporary folders. The ones that pass
// become gates, and nothing is left behind. No server is started.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { mainGit, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { TRY_COMMIT_LIMIT, type ComponentTry, type ProjectCommand } from "../../shared/projects.ts";
import { createBlobStore } from "./blobs.ts";
import { createChecks, directLaunch } from "./checks.ts";
import { TRY_KEY } from "./git-kind.ts";
import { tryOfSaved } from "./shown-try.ts";
import { createCommandTries } from "./try-commands.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

const node = (script: string, ...args: string[]) => [process.execPath, "-e", script, ...(args.length ? ["--", ...args] : [])];
const command = (kind: ProjectCommand["kind"], cmd: string[]): ProjectCommand => ({ kind, cmd, cwdRel: "" });

async function setUp(commands: ProjectCommand[], options: Parameters<typeof workspaceFixture>[1] = { setup: null }) {
  const fixture = await workspaceFixture(opened, options);
  const { projects, projectId, workspaces, gitKind, hdb, repo, root } = fixture;
  await projects.editComponent(projectId, "app", { commands });
  const checks = createChecks({ db: hdb.db, workspaces, projects, blobs: createBlobStore(hdb, join(temp("omb-blobs-"), "blobs")), pathOf: (id) => gitKind.pathOf(id), gitKind,
    env: () => ({ PATH: [dirname(process.execPath), process.env.PATH].join(delimiter), NO_COLOR: "1" }), launch: directLaunch });
  let recorded = 0;
  const tries = createCommandTries({ projects, workspaces, gitKind, checks, recorded: () => { recorded += 1; } });
  async function ended(): Promise<ComponentTry> {
    await expect.poll(() => tries.latest(projectId, "app")?.state, { timeout: 20_000 }).not.toBe("running");
    return tries.latest(projectId, "app")!;
  }
  const run = () => {
    expect(tries.start(projectId, "app").state).toBe("running");
    return ended();
  };
  const marks = () => projects.get(projectId)!.components[0]!.commands.map((found) => [found.gate, found.lastTry?.outcome ?? null]);
  /** No folder, worktree or branch of a try is left. */
  const nothingLeft = () => {
    expect(existsSync(join(root, projectId)) ? readdirSync(join(root, projectId)) : []).toEqual([]);
    expect(mainGit(repo, "for-each-ref", "refs/heads/hattera")).toBe("");
    expect(mainGit(repo, "worktree", "list", "--porcelain")).not.toContain(root);
  };
  return { ...fixture, checks, tries, run, ended, marks, nothingLeft, recorded: () => recorded };
}

describe("trying a component's commands", () => {
  it("names each result's command exactly, so one of two that read alike can be removed without taking or lending a result", async () => {
    const { run, repo, projects, projectId } = await setUp([]);
    for (const folder of ["a", "b"]) {
      mkdirSync(join(repo, folder));
      writeFileSync(join(repo, folder, "name.txt"), folder);
    }
    mainGit(repo, "add", "-A");
    mainGit(repo, "commit", "-q", "-m", "two folders");
    const [a, b] = ["a", "b"].map((cwdRel) => ({ ...command("test", node("console.log(require('fs').readFileSync('name.txt', 'utf8'))")), cwdRel }));
    await projects.editComponent(projectId, "app", { commands: [a!, b!] });
    const latest = await run();
    expect(latest).toMatchObject({ commands: [{ ...a, outcome: "passed", output: ["a"] }, { ...b, outcome: "passed", output: ["b"] }] });
    await projects.editComponent(projectId, "app", { commands: [b!] });
    expect(tryOfSaved(latest, projects.get(projectId)!.components[0]!.commands)).toMatchObject({ commands: [{ cwdRel: "b", output: ["b"] }] });
  });

  it("says once per finished try that how the commands ended was kept, also when the setup fails first, and not when nothing was kept", async () => {
    const two = [command("test", node("")), command("lint", node("process.exit(2)"))];
    const fine = await setUp(two);
    await fine.run();
    expect(fine.recorded()).toBe(1);
    await fine.run();
    expect(fine.recorded()).toBe(2);
    const noSetup = await setUp(two, { setup: node("process.exit(1)") });
    expect(await noSetup.run()).toMatchObject({ state: "finished", commands: [{ outcome: "setup-failed" }, { outcome: "setup-failed" }] });
    expect(noSetup.recorded()).toBe(1);
    const noIdentity = await setUp(two, { identity: null, setup: null });
    expect(await noIdentity.run()).toMatchObject({ state: "error" });
    expect(noIdentity.recorded()).toBe(0);
  });

  it("makes the ones that pass gates and not the ones that fail, shows their output, and leaves nothing behind though a command wrote ignored files", async () => {
    const { run, marks, nothingLeft, repo } = await setUp([
      command("test", node("require('fs').writeFileSync('setup-ran', 'x'); console.log('all fine')")),
      command("lint", node("console.log('2 problems'); process.exit(2)")),
    ]);
    const result = await run();
    expect(result).toMatchObject({ state: "finished", branch: "main", sha: mainGit(repo, "rev-parse", "main").trim(), setupFailure: null, leftFiles: [], kept: null, commands: [
      { kind: "test", outcome: "passed", files: null, output: ["all fine"] }, { kind: "lint", outcome: "failed", exitCode: 2, output: ["2 problems"] },
    ] });
    expect(marks()).toEqual([[true, "passed"], [false, "failed"]]);
    nothingLeft();
  });

  it("gives a command that takes the changed files those of the default branch's latest commit that has one for it, a merge as all it brought in", async () => {
    const { run, repo } = await setUp([command("test", node("console.log(process.argv.slice(1).join(' '))", "{changed}"))]);
    // The first commit has no parent: everything in it.
    expect(await run()).toMatchObject({ commands: [{ outcome: "passed", files: ["./.gitignore", "./.worktreeinclude", "./README.md"] }] });
    mainGit(repo, "checkout", "-q", "-b", "side");
    for (const name of ["one.txt", "two.txt"]) {
      writeFileSync(join(repo, name), "x\n");
      mainGit(repo, "add", name);
      mainGit(repo, "commit", "-q", "-m", name);
    }
    mainGit(repo, "checkout", "-q", "main");
    mainGit(repo, "merge", "-q", "--no-ff", "--no-edit", "side");
    expect(await run()).toMatchObject({ commands: [{ files: ["./one.txt", "./two.txt"], output: ["./one.txt ./two.txt"] }] });
    const merge = mainGit(repo, "rev-parse", "main").trim();
    // The last commit only deletes, and one of the merge's files is gone by now.
    mainGit(repo, "rm", "-q", "one.txt");
    mainGit(repo, "commit", "-q", "-m", "drop");
    expect(await run()).toMatchObject({ commands: [{ outcome: "passed", filesFrom: merge, files: ["./two.txt"], skippedFiles: [{ path: "one.txt", why: "deleted" }] }] });
  });

  it("looks back only so far, and then leaves the mark as it was", async () => {
    const { run, repo, marks, projects, projectId } = await setUp([]);
    writeFileSync(join(repo, "a.txt"), "x\n");
    mainGit(repo, "add", "a.txt");
    mainGit(repo, "commit", "-q", "-m", "a");
    const at = mainGit(repo, "rev-parse", "main").trim();
    await projects.editComponent(projectId, "app", { commands: [command("test", node("", "{changed}"))] });
    const empty = (count: number) => { for (let index = 0; index < count; index += 1) mainGit(repo, "commit", "-q", "--allow-empty", "-m", "empty"); };
    empty(TRY_COMMIT_LIMIT - 1);
    expect(await run()).toMatchObject({ commands: [{ outcome: "passed", filesFrom: at, files: ["./a.txt"] }] });
    empty(1);
    expect(await run()).toMatchObject({ commands: [{ outcome: "no-files", filesFrom: null, files: [] }] });
    expect(marks()).toEqual([[true, "no-files"]]);
  });

  it("a command that passes but leaves changes or moves the head is no gate, and the next command does not see what it left", async () => {
    const write = (name: string, text: string) => `require('fs').writeFileSync('${name}', '${text}');`;
    // git may check README.md out with the system's own line ending.
    const { run, marks, repo } = await setUp([
      command("build", node(write("setup-ran", "ignored"))),
      command("test", node(`${write("report.xml", "1")}${write("README.md", "changed")}`)),
      command("lint", node("process.exit(['setup-ran', 'report.xml'].some((file) => require('fs').existsSync(file)) || require('fs').readFileSync('README.md', 'utf8').replace('\\r\\n', '\\n') !== 'fixture\\n' ? 1 : 0)")),
      command("typecheck", node(write("report.xml", "2"))),
      command("check", node("require('child_process').execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'made by a command'])")),
    ], { setup: node("require('fs').writeFileSync('left-by-setup.txt', 'x')") });
    const result = await run();
    expect(result).toMatchObject({ leftFiles: ["left-by-setup.txt"], kept: expect.stringContaining("branch hattera/try/app was left"), commands: [
      { outcome: "passed", leftFiles: [] }, { outcome: "not-clean", leftFiles: ["README.md", "report.xml"], movedTo: null }, { outcome: "passed", leftFiles: [] },
      { outcome: "not-clean", leftFiles: ["report.xml"] }, { outcome: "not-clean", leftFiles: [], movedTo: mainGit(repo, "rev-parse", "hattera/try/app").trim() },
    ] });
    expect(marks().map(([gate]) => gate)).toEqual([true, false, true, false, false]);
  });

  it("runs after the project's setup, and says which files the setup left that are neither committed nor ignored", async () => {
    const { run, marks, nothingLeft } = await setUp([command("test", node("process.exit(require('fs').existsSync('left.txt') ? 0 : 1)"))],
      { setup: node("require('fs').writeFileSync('left.txt', 'x'); require('fs').writeFileSync('setup-ran', 'x')") });
    expect(await run()).toMatchObject({ leftFiles: ["left.txt"], commands: [{ outcome: "passed" }] });
    expect(marks()).toEqual([[true, "passed"]]);
    nothingLeft();
  });

  it("sees what the done gate sees: a tracked file changed under an index flag", async () => {
    const git = (...args: string[]) => `require('child_process').execFileSync('git', ${JSON.stringify(args).replaceAll('"', "'")});`;
    const { run, marks } = await setUp([command("test", node(`${git("update-index", "--skip-worktree", "README.md")}require('fs').writeFileSync('README.md', 'x')`))]);
    expect(await run()).toMatchObject({ commands: [{ outcome: "not-clean", leftFiles: ["README.md"] }] });
    expect(marks()).toEqual([[false, "not-clean"]]);
  });

  it("runs nothing when the setup fails, says why, and changes no gate", async () => {
    const { run, marks, nothingLeft, projects, projectId, hdb } = await setUp([command("test", node(""))], { setup: node("console.error('no network'); process.exit(1)") });
    hdb.db.prepare("UPDATE project_components SET commands_json = ?").run(JSON.stringify([command("test", node(""))]));
    expect(await run()).toMatchObject({ setupFailure: expect.stringContaining("no network"), commands: [{ outcome: "setup-failed" }] });
    expect(marks()).toEqual([[true, "setup-failed"]]);
    // The setup's words may name a folder here; the record holds none.
    expect(JSON.stringify(projects.get(projectId)!.components[0]!.commands)).not.toContain("no network");
    nothingLeft();
  });

  it("names a new folder once, and a file added to a folder the setup left by its own name", async () => {
    const setup = node("const fs = require('fs'); fs.mkdirSync('out'); fs.writeFileSync('out/a.txt', 'x')");
    const { run, marks } = await setUp([
      command("build", node("const fs = require('fs'); fs.mkdirSync('fresh/deep', { recursive: true }); fs.writeFileSync('fresh/deep/1', 'x'); fs.writeFileSync('fresh/2', 'x')")),
      command("test", node("require('fs').writeFileSync('out/b.txt', 'x')")),
      command("lint", node("require('fs').writeFileSync('out/a.txt', 'changed')")),
      command("check", node("")),
    ], { setup });
    expect(await run()).toMatchObject({ leftFiles: ["out/"], commands: [
      { outcome: "not-clean", leftFiles: ["fresh/"] }, { outcome: "not-clean", leftFiles: ["out/b.txt"] }, { outcome: "not-clean", leftFiles: ["out/a.txt"] }, { outcome: "passed", leftFiles: [] },
    ] });
    expect(marks().map(([gate]) => gate)).toEqual([false, false, false, true]);
  });

  it("runs every command on the commit the first one got, also when the branch moves on meanwhile", async () => {
    const { tries, ended, repo, projectId } = await setUp([command("test", node("setTimeout(() => {}, 1500)")), command("lint", node("process.exit(require('fs').existsSync('late.txt') ? 1 : 0)"))]);
    const sha = mainGit(repo, "rev-parse", "main").trim();
    tries.start(projectId, "app");
    await new Promise((done) => setTimeout(done, 700));
    writeFileSync(join(repo, "late.txt"), "x\n");
    mainGit(repo, "add", "late.txt");
    mainGit(repo, "commit", "-q", "-m", "late");
    expect(await ended()).toMatchObject({ sha, commands: [{ outcome: "passed" }, { outcome: "passed" }] });
  });

  it("does not run on a commit the setup moved the work copy to", async () => {
    const { run, marks } = await setUp([command("test", node(""))],
      { setup: node("require('child_process').execFileSync('git', ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'by the setup'])") });
    expect(await run()).toMatchObject({ setupFailure: expect.stringContaining("the setup moved the work copy from commit"), commands: [{ outcome: "setup-failed" }] });
    expect(marks()).toEqual([[false, "setup-failed"]]);
  });

  it("leaves a slice a lead named like a try alone, and still tries and sweeps", async () => {
    const { tries, run, gitKind, projectId, workspaces } = await setUp([command("test", node(""))]);
    const slice = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: `hattera/${TRY_KEY}`, sliceKey: TRY_KEY });
    expect(await run()).toMatchObject({ state: "finished", commands: [{ outcome: "passed" }] });
    expect(existsSync(gitKind.pathOf(slice.id))).toBe(true);
    const left = await gitKind.create({ projectId, componentId: "app", purpose: "scratch", branch: "hattera/try/app", sliceKey: TRY_KEY });
    expect(await tries.sweep()).toEqual([left.id]);
    expect(workspaces.get(slice.id)!.state).toBe("ready");
  });

  it("one copy that cannot be discarded does not stop the sweep of the rest", async () => {
    const { gitKind, projectId, workspaces, projects, checks } = await setUp([]);
    const made = async () => (await gitKind.create({ projectId, componentId: "app", purpose: "scratch", branch: "hattera/try/app", freeBranch: true, sliceKey: TRY_KEY })).id;
    const [bad, good] = [await made(), await made()];
    const tries = createCommandTries({ projects, workspaces, checks, gitKind: { ...gitKind, discardTry: async (id) => { if (id === bad) throw new Error("busy"); return gitKind.discardTry(id); } } });
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await tries.sweep()).toEqual([good]);
    expect(said).toHaveBeenCalledWith(expect.stringContaining("busy"));
    said.mockRestore();
  });

  it("runs one at a time, and clears a work copy an earlier Hattera left", async () => {
    const { tries, ended, gitKind, projectId, nothingLeft, hdb } = await setUp([command("test", node(""))]);
    await gitKind.create({ projectId, componentId: "app", purpose: "scratch", branch: "hattera/try/app", sliceKey: TRY_KEY });
    const first = tries.start(projectId, "app");
    expect(tries.start(projectId, "app")).toBe(first);
    expect(await ended()).toMatchObject({ state: "finished", kept: null });
    expect(hdb.db.prepare("SELECT count(*) AS n FROM evidence").get()).toEqual({ n: 1 });
    nothingLeft();
  });

  it("says what stopped a try that could not be carried out, and refuses a component that is missing or has no commands", async () => {
    const { tries, run, projects, projectId, marks } = await setUp([command("test", node(""))], { setup: null, identity: null });
    expect(await run()).toMatchObject({ state: "error", error: expect.stringContaining("needs a commit identity") });
    expect(marks()).toEqual([[false, null]]);
    await projects.editComponent(projectId, "app", { commands: [] });
    expect(() => tries.start(projectId, "app")).toThrow(/no check commands to try/);
    expect(() => tries.start(projectId, "web")).toThrow(/no component web/);
  });
});

describe("discarding a try's work copy", () => {
  it("at boot, discards what an unfinished try left and nothing else, and a try started meanwhile waits for it", async () => {
    const { gitKind, projectId, tries, ended, workspaces } = await setUp([command("test", node(""))]);
    const slice = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "hattera/work" });
    const left = await gitKind.create({ projectId, componentId: "app", purpose: "scratch", branch: "hattera/try/app", sliceKey: TRY_KEY });
    const swept = tries.sweep();
    tries.start(projectId, "app");
    expect(await swept).toEqual([left.id]);
    expect(await ended()).toMatchObject({ state: "finished", kept: null, commands: [{ outcome: "passed" }] });
    expect(workspaces.get(left.id)!.state).toBe("removed");
    expect(existsSync(gitKind.pathOf(slice.id))).toBe(true);
  });

  it("refuses any other workspace, and leaves a branch that has a commit of its own", async () => {
    const { gitKind, projectId, repo } = await setUp([]);
    const slice = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "hattera/work" });
    await expect(gitKind.discardTry(slice.id)).rejects.toThrow(/was not made to try commands/);
    expect(existsSync(gitKind.pathOf(slice.id))).toBe(true);
    const made = await gitKind.create({ projectId, componentId: "app", purpose: "scratch", branch: "hattera/try/app", sliceKey: TRY_KEY });
    worktreeGit(gitKind.pathOf(made.id), "commit", "-q", "--allow-empty", "-m", "made by a command");
    expect(await gitKind.discardTry(made.id)).toContain("branch hattera/try/app was left");
    expect(existsSync(gitKind.pathOf(made.id))).toBe(false);
    expect(mainGit(repo, "log", "-1", "--format=%s", "hattera/try/app").trim()).toBe("made by a command");
  });
});
