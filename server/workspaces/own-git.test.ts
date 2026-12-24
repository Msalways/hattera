// Hattera's own git folder for a work copy (own-git.ts): what it takes over
// from the work copy's, what it gives back, and what an honest work copy may
// hold without being refused.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { fixtureRepo, mainGit, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { runGit } from "./git.ts";
import { createOwnGit, worktreeAdmin } from "./own-git.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

async function worktree() {
  const repo = fixtureRepo({ setup: null });
  const project = join(repo, ".pgit");
  const path = join(temp("omb-own-git-tree-"), "w");
  mainGit(repo, "worktree", "add", "-q", "-b", "side", path);
  const { dir } = await worktreeAdmin(project, path);
  return { repo, project, path, dir, source: { project, data: dir, clone: false } };
}

it("a step's index comes back to the work copy, its folder goes, and a read meanwhile waits", async () => {
  const { path, source } = await worktree();
  const folder = temp("omb-own-git-");
  const own = createOwnGit(folder);
  writeFileSync(join(path, "new.txt"), "x\n");
  const order: string[] = [];
  const step = own.write("w1", path, source, {}, async (git) => {
    await runGit(git.gitDir, ["add", "new.txt"], git.options());
    expect(worktreeGit(path, "status", "--porcelain")).toBe("?? new.txt\n");
    order.push("step");
  });
  const read = own.read("w1", path, source, {}, async (git) => {
    order.push("read");
    return runGit(git.gitDir, ["status", "--porcelain"], git.options());
  });
  await step;
  expect(await read).toBe("A  new.txt\n");
  expect(order).toEqual(["step", "read"]);
  expect(worktreeGit(path, "status", "--porcelain")).toBe("A  new.txt\n");
  expect(readdirSync(folder)).toEqual([]);
});

it("a step in a work copy on no branch moves its HEAD", async () => {
  const { path, source } = await worktree();
  const start = worktreeGit(path, "rev-parse", "HEAD").trim();
  worktreeGit(path, "commit", "-q", "--allow-empty", "-m", "next");
  worktreeGit(path, "checkout", "-q", "--detach");
  await createOwnGit(temp("omb-own-git-")).write("w1", path, source, {}, (git) => runGit(git.gitDir, ["reset", "--keep", start], git.options()));
  expect(worktreeGit(path, "rev-parse", "HEAD").trim()).toBe(start);
});

it("what a stopped Hattera left of a step is given back before anything is read", async () => {
  const { path, source } = await worktree();
  const folder = temp("omb-own-git-");
  writeFileSync(join(path, "new.txt"), "x\n");
  // Stopped inside the step: the folder as it was then, put where it was.
  const aside = join(temp("omb-own-git-aside-"), "held");
  await createOwnGit(folder).write("w1", path, source, {}, async (git) => {
    await runGit(git.gitDir, ["add", "new.txt"], git.options());
    renameSync(git.gitDir, aside);
  }).catch(() => undefined);
  worktreeGit(path, "reset", "-q");
  expect(worktreeGit(path, "status", "--porcelain")).toBe("?? new.txt\n");
  renameSync(aside, join(folder, "held-w1"));
  mkdirSync(join(folder, "call-unfinished"));
  const own = createOwnGit(folder);
  expect(readdirSync(folder)).toEqual(["held-w1"]);
  expect(await own.read("w1", path, source, {}, (git) => runGit(git.gitDir, ["status", "--porcelain"], git.options()))).toBe("A  new.txt\n");
  expect(worktreeGit(path, "status", "--porcelain")).toBe("A  new.txt\n");
  expect(readdirSync(folder)).toEqual([]);
});

it("settings git itself puts in a worktree are no reason to refuse it", async () => {
  const { repo, project, path } = await worktree();
  // Sparse checkouts keep theirs per worktree, and turn that on.
  worktreeGit(path, "sparse-checkout", "set", "nowhere");
  expect((await worktreeAdmin(project, path)).settings).toMatchObject({ "core.sparsecheckout": "true" });
  // The owner's own per-worktree settings are copied into a new worktree.
  mainGit(repo, "config", "--worktree", "hattera.example", "yes");
  const second = join(temp("omb-own-git-tree-"), "second");
  mainGit(repo, "worktree", "add", "-q", "-b", "second", second);
  expect((await worktreeAdmin(project, second)).settings).toMatchObject({ "hattera.example": "yes" });
  worktreeGit(second, "config", "--worktree", "hattera.example", "no");
  await expect(worktreeAdmin(project, second)).rejects.toThrow(/is not as Hattera made it: its config\.worktree sets hattera\.example/);
});

it("a merge in an integration copy that is a sparse checkout leaves out what it left out", async () => {
  const fixture = await workspaceFixture(opened, { setup: null });
  const { gitKind, projectId, workspaces } = fixture;
  const slice = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "hattera/one", sliceKey: "one" });
  const at = gitKind.pathOf(slice.id);
  for (const folder of ["in", "out"]) {
    mkdirSync(join(at, folder));
    writeFileSync(join(at, folder, "a.txt"), "one\n");
  }
  worktreeGit(at, "add", "-A");
  worktreeGit(at, "commit", "-q", "-m", "one");
  const target = await gitKind.integration(projectId, "app", { branch: "hattera/integration/x" });
  const path = gitKind.pathOf(target.id);
  worktreeGit(path, "sparse-checkout", "set", "in");
  expect(workspaces.get(target.id)?.state).toBe("ready");
  expect(await gitKind.merge(target.id, "hattera/one", "merge one", { folder: null, files: [], refs: [], rest: [] })).toMatchObject({ merged: true });
  expect(readFileSync(join(path, "in", "a.txt"), "utf8")).toBe("one\n");
  expect(existsSync(join(path, "out"))).toBe(false);
  expect(await gitKind.uncommitted(target.id)).toMatchObject({ tracked: [], untracked: [] });
});

it("a project that keeps its refs in tables", async () => {
  const repo = temp("omb-own-git-tables-");
  worktreeGit(repo, "init", "-q", "-b", "main", "--ref-format=reftable");
  writeFileSync(join(repo, "a.txt"), "one\n");
  worktreeGit(repo, "add", "-A");
  worktreeGit(repo, "commit", "-q", "-m", "one");
  const path = join(temp("omb-own-git-tree-"), "w");
  worktreeGit(repo, "worktree", "add", "-q", "-b", "side", path);
  const project = join(repo, ".git");
  const { dir } = await worktreeAdmin(project, path);
  const read = (args: string[]) => createOwnGit(temp("omb-own-git-")).read(null, path, { project, data: dir, clone: false }, {}, (git) => runGit(git.gitDir, args, git.options()));
  expect(await read(["rev-parse", "HEAD"])).toBe(worktreeGit(path, "rev-parse", "HEAD"));
  expect((await read(["symbolic-ref", "HEAD"])).trim()).toBe("refs/heads/side");
});
