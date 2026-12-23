// "Try it": a component's commands run in a fresh work copy of its default
// branch, over fixture repositories in temporary folders. The ones that pass
// become gates, and nothing is left behind. No server is started.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { mainGit, temp, workspaceFixture } from "../testing/workspace-fixture.ts";
import type { ComponentTry, ProjectCommand } from "../../shared/projects.ts";
import { createBlobStore } from "./blobs.ts";
import { createChecks, directLaunch } from "./checks.ts";
import { TRY_KEY } from "./git-kind.ts";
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
  const checks = createChecks({ db: hdb.db, workspaces, projects, blobs: createBlobStore(hdb, join(temp("omb-blobs-"), "blobs")), pathOf: (id) => gitKind.pathOf(id),
    env: () => ({ PATH: dirname(process.execPath), NO_COLOR: "1" }), launch: directLaunch });
  const tries = createCommandTries({ projects, workspaces, gitKind, checks });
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
  return { ...fixture, tries, run, ended, marks, nothingLeft };
}

describe("trying a component's commands", () => {
  it("makes the ones that pass gates and not the ones that fail, shows their output, and leaves nothing behind though a command wrote files", async () => {
    const { run, marks, nothingLeft, repo } = await setUp([
      command("test", node("require('fs').writeFileSync('report.txt', 'x'); console.log('all fine')")),
      command("lint", node("console.log('2 problems'); process.exit(2)")),
    ]);
    const result = await run();
    expect(result).toMatchObject({ state: "finished", branch: "main", sha: mainGit(repo, "rev-parse", "main").trim(), setupFailure: null, leftFiles: [], kept: null, commands: [
      { kind: "test", outcome: "passed", files: null, output: ["all fine"] }, { kind: "lint", outcome: "failed", exitCode: 2, output: ["2 problems"] },
    ] });
    expect(marks()).toEqual([[true, "passed"], [false, "failed"]]);
    nothingLeft();
  });

  it("gives a command that takes the changed files those of the default branch's last commit, a merge as all it brought in", async () => {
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
    mainGit(repo, "rm", "-q", "one.txt");
    mainGit(repo, "commit", "-q", "-m", "drop");
    expect(await run()).toMatchObject({ commands: [{ outcome: "no-files", files: [], skippedFiles: ["one.txt"] }] });
  });

  it("runs after the project's setup, and says which files the setup left that are neither committed nor ignored", async () => {
    const { run, marks, nothingLeft } = await setUp([command("test", node("process.exit(require('fs').existsSync('left.txt') ? 0 : 1)"))],
      { setup: node("require('fs').writeFileSync('left.txt', 'x'); require('fs').writeFileSync('setup-ran', 'x')") });
    expect(await run()).toMatchObject({ leftFiles: ["left.txt"], commands: [{ outcome: "passed" }] });
    expect(marks()).toEqual([[true, "passed"]]);
    nothingLeft();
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
  it("refuses any other workspace, and leaves a branch that has a commit of its own", async () => {
    const { gitKind, projectId, repo } = await setUp([]);
    const slice = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "hattera/work" });
    await expect(gitKind.discardTry(slice.id)).rejects.toThrow(/was not made to try commands/);
    expect(existsSync(gitKind.pathOf(slice.id))).toBe(true);
    const made = await gitKind.create({ projectId, componentId: "app", purpose: "scratch", branch: "hattera/try/app", sliceKey: TRY_KEY });
    const { worktreeGit } = await import("../testing/workspace-fixture.ts");
    worktreeGit(gitKind.pathOf(made.id), "commit", "-q", "--allow-empty", "-m", "made by a command");
    expect(await gitKind.discardTry(made.id)).toMatchObject({ state: "removed", stateReason: expect.stringContaining("branch hattera/try/app was left") });
    expect(existsSync(gitKind.pathOf(made.id))).toBe(false);
    expect(mainGit(repo, "log", "-1", "--format=%s", "hattera/try/app").trim()).toBe("made by a command");
  });
});
