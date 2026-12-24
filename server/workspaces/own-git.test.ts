// Hattera's own git folder for a work copy (own-git.ts): what it takes over
// from the work copy's, what it gives back, and what an honest work copy may
// hold without being refused.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { checkedOutText, fixtureRepo, mainGit, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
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
  const { dir } = await worktreeAdmin(project, path, true);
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
    return runGit(git.gitDir, ["status", "--porcelain"], await git.theirs());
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

const stagedNow = (path: string) => worktreeGit(path, "status", "--porcelain");

/** A step that stages new.txt and is cut off before its end: Hattera's folder
 * and git's lock stay as they were then. */
async function cutOff(at: Awaited<ReturnType<typeof worktree>>, folder: string) {
  writeFileSync(join(at.path, "new.txt"), "x\n");
  let inside: () => void = () => undefined;
  const reached = new Promise<void>((done) => { inside = done; });
  void createOwnGit(folder).write("w1", at.path, at.source, {}, async (git) => {
    await runGit(git.gitDir, ["add", "new.txt"], git.options());
    inside();
    await new Promise(() => undefined);
  });
  await reached;
}

it("a step a stopped Hattera left is finished before the next one, and never by a reading", async () => {
  const at = await worktree();
  const folder = temp("omb-own-git-");
  await cutOff(at, folder);
  mkdirSync(join(folder, "call-unfinished"));
  const own = createOwnGit(folder);
  expect(readdirSync(folder)).toEqual(["held-w1"]);
  await own.read("w1", at.path, at.source, {}, async () => undefined);
  expect(stagedNow(at.path)).toBe("?? new.txt\n");
  await own.recover("w1", at.dir);
  expect(stagedNow(at.path)).toBe("A  new.txt\n");
  expect(readdirSync(folder)).toEqual([]);
  expect(existsSync(join(at.dir, "index.lock"))).toBe(false);
});

it("an index changed since a step was cut off stays, and Hattera's is kept beside it", async () => {
  const at = await worktree();
  const folder = temp("omb-own-git-");
  await cutOff(at, folder);
  // Git refuses to work there until the lock is gone; whoever removes it does.
  writeFileSync(join(at.path, "later.txt"), "x\n");
  expect(() => worktreeGit(at.path, "add", "later.txt")).toThrow(/index\.lock/);
  rmSync(join(at.dir, "index.lock"));
  worktreeGit(at.path, "add", "later.txt");
  worktreeGit(at.path, "commit", "-q", "-m", "later");
  const said = vi.spyOn(console, "error").mockImplementation(() => undefined);
  await createOwnGit(folder).recover("w1", at.dir);
  expect(stagedNow(at.path)).toBe("?? new.txt\n");
  const kept = readdirSync(folder);
  expect(kept).toEqual([expect.stringMatching(/^kept-w1-/)]);
  expect(said.mock.calls.join()).toContain(kept[0]);
  said.mockRestore();
});

it("what is kept of a workspace goes with it, and at the start what is left of one that is gone", async () => {
  const folder = temp("omb-own-git-");
  const names = ["w1", "held-w1", "kept-w1-01ABC", "w2", "kept-w2-01ABC", "kept-w3-01ABC", "held-w3"];
  for (const name of names) mkdirSync(join(folder, name));
  const own = createOwnGit(folder, (id) => id === "w3");
  expect(readdirSync(folder).sort()).toEqual(["held-w1", "kept-w1-01ABC", "kept-w2-01ABC", "w1", "w2"]);
  await own.forget("w1");
  expect(readdirSync(folder).sort()).toEqual(["kept-w2-01ABC", "w2"]);
});

it("no other git changes the index during a step, and one at work keeps Hattera out", async () => {
  const { path, dir, source } = await worktree();
  const folder = temp("omb-own-git-");
  const own = createOwnGit(folder);
  writeFileSync(join(path, "mine.txt"), "x\n");
  await own.write("w1", path, source, {}, async () => { expect(() => worktreeGit(path, "add", "mine.txt")).toThrow(/index\.lock/); });
  worktreeGit(path, "add", "mine.txt");
  writeFileSync(join(dir, "index.lock"), "");
  await expect(own.write("w1", path, source, {}, async () => undefined)).rejects.toThrow(/another git command is at work/);
  expect(existsSync(join(dir, "index.lock"))).toBe(true);
  rmSync(join(dir, "index.lock"));
  // One that does not ask for the lock: its index stays.
  await expect(own.write("w1", path, source, {}, async (git) => {
    await runGit(git.gitDir, ["rm", "-q", "--cached", "mine.txt"], git.options());
    writeFileSync(join(dir, "index"), readFileSync(join(dir, "index")).subarray(0, 40));
  })).rejects.toThrow(/changed while Hattera was at work there: it is left as it is/);
  expect(readFileSync(join(dir, "index"))).toHaveLength(40);
});

it("settings git itself puts in a worktree are no reason to refuse it", async () => {
  const { repo, project, path } = await worktree();
  // Sparse checkouts keep theirs per worktree, and turn that on.
  worktreeGit(path, "sparse-checkout", "set", "nowhere");
  expect((await worktreeAdmin(project, path, true)).settings).toMatchObject({ "core.sparsecheckout": "true" });
  // The owner's own per-worktree settings are copied into a new worktree.
  mainGit(repo, "config", "--worktree", "hattera.example", "yes");
  const second = join(temp("omb-own-git-tree-"), "second");
  mainGit(repo, "worktree", "add", "-q", "-b", "second", second);
  expect((await worktreeAdmin(project, second, true)).settings).toMatchObject({ "hattera.example": "yes" });
  worktreeGit(second, "config", "--worktree", "hattera.example", "no");
  await expect(worktreeAdmin(project, second, true)).rejects.toThrow(/is not as Hattera made it: its config\.worktree sets hattera\.example/);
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
  expect(checkedOutText(join(path, "in", "a.txt"))).toBe("one\n");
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
  const { dir } = await worktreeAdmin(project, path, true);
  const read = (args: string[]) => createOwnGit(temp("omb-own-git-")).read(null, path, { project, data: dir, clone: false }, {}, (git) => runGit(git.gitDir, args, git.options()));
  expect(await read(["rev-parse", "HEAD"])).toBe(worktreeGit(path, "rev-parse", "HEAD"));
  expect((await read(["symbolic-ref", "HEAD"])).trim()).toBe("refs/heads/side");
});
