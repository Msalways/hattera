// What Hattera says a work copy holds does not rest on what a worker wrote in
// its git files (H1's review): the times and ids its index remembers, flags
// and settings that hide a file, replace refs and grafts, links among a
// clone's objects. And what the owner set still counts.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { mainGit, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { youngEntries } from "./fresh-index.ts";
import { runGit } from "./git.ts";
import { newAside } from "./git-kind.ts";

const opened: Hdb[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

async function setUp(files: Record<string, string> = { "a.txt": "one\n" }) {
  const fixture = await workspaceFixture(opened, { setup: null });
  const slice = async (key: string, held: Record<string, string>) => {
    const { id } = await fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "slice", branch: `hattera/${key}`, sliceKey: key });
    const path = fixture.gitKind.pathOf(id);
    for (const [name, text] of Object.entries(held)) writeFileSync(join(path, name), text);
    worktreeGit(path, "add", "-A");
    worktreeGit(path, "commit", "-q", "-m", key);
    return { id, path, admin: worktreeGit(path, "rev-parse", "--absolute-git-dir").trim(), head: worktreeGit(path, "rev-parse", "HEAD").trim() };
  };
  return { ...fixture, slice, ...await slice("one", files) };
}

/** Every file under `folder` with its time and content. */
function listing(folder: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => {
    const file = join(entry.parentPath, entry.name);
    return `${file} ${statSync(file).mtimeMs} ${createHash("sha1").update(readFileSync(file)).digest("hex")}`;
  }).sort();
}

describe("the work copy's index is not believed about the files", () => {
  it("a changed file under the commit's id, with its true times, is reported and recorded as it is", async () => {
    const { gitKind, id, path, admin } = await setUp();
    // Hattera has seen the file as committed, and remembers that.
    await gitKind.snapshot(id, "before");
    const committed = worktreeGit(path, "rev-parse", "HEAD:a.txt").trim();
    writeFileSync(join(path, "a.txt"), "TWO\n");
    utimesSync(join(path, "a.txt"), 1_700_000_000, 1_700_000_000);
    worktreeGit(path, "add", "a.txt");
    const file = join(admin, "index");
    let index = readFileSync(file);
    index.write(committed, index.indexOf(Buffer.from(worktreeGit(path, "rev-parse", ":a.txt").trim(), "hex")), "hex");
    // Without what follows the entries (the trees git remembers), and signed anew.
    let end = 12;
    for (let left = index.readUInt32BE(8); left > 0; left -= 1) end += Math.floor((62 + (index.readUInt16BE(end + 60) & 0xfff) + 8) / 8) * 8;
    index = index.subarray(0, end);
    writeFileSync(file, Buffer.concat([index, createHash("sha1").update(index).digest()]));
    // The control: git itself believes it.
    expect(worktreeGit(path, "status", "--porcelain")).toBe("");
    expect(await gitKind.uncommitted(id)).toMatchObject({ tracked: ["a.txt"], untracked: [] });
    expect(worktreeGit(path, "show", `${await gitKind.snapshot(id, "after")}:a.txt`)).toBe("TWO\n");
  });

  it("a deleted file is not hidden by a flag and a setting the project does not let a worktree have", async () => {
    const { gitKind, id, path, admin } = await setUp();
    worktreeGit(path, "update-index", "--skip-worktree", "a.txt");
    unlinkSync(join(path, "a.txt"));
    writeFileSync(join(admin, "config.worktree"), "[core]\n\tsparseCheckout = true\n");
    expect((await gitKind.uncommitted(id)).tracked).toEqual(["a.txt"]);
    expect(worktreeGit(path, "ls-tree", "--name-only", await gitKind.snapshot(id, "x")).split("\n")).not.toContain("a.txt");
  });

  it("what is staged counts by itself: a new, an ignored, a changed and a removed file, and a conflict", async () => {
    const { gitKind, id, path } = await setUp({ "a.txt": "one\n", "b.txt": "b\n", "c.txt": "c\n", ".gitignore": "*.log\n" });
    writeFileSync(join(path, "new.txt"), "n\n");
    writeFileSync(join(path, "forced.log"), "f\n");
    worktreeGit(path, "add", "new.txt");
    worktreeGit(path, "add", "-f", "forced.log");
    writeFileSync(join(path, "a.txt"), "two\n");
    worktreeGit(path, "add", "a.txt");
    writeFileSync(join(path, "a.txt"), "one\n");
    worktreeGit(path, "rm", "-q", "--cached", "b.txt");
    worktreeGit(path, "rm", "-q", "c.txt");
    writeFileSync(join(path, "loose.txt"), "l\n");
    expect(await gitKind.uncommitted(id)).toMatchObject({ tracked: ["a.txt", "b.txt", "c.txt", "forced.log", "new.txt"], untracked: ["b.txt", "loose.txt"] });
    const names = worktreeGit(path, "ls-tree", "--name-only", await gitKind.snapshot(id, "x")).split("\n");
    expect(names).toEqual(expect.arrayContaining(["a.txt", "b.txt", "forced.log", "loose.txt", "new.txt"]));
    expect(names).not.toContain("c.txt");
  });

  it("a file as committed is no change, though its attributes ask for another line ending", async () => {
    const { gitKind, id, path } = await setUp({ "a.txt": "one\r\n" });
    writeFileSync(join(path, ".gitattributes"), "*.txt text eol=lf\n");
    worktreeGit(path, "add", ".gitattributes");
    worktreeGit(path, "commit", "-q", "-m", "attributes");
    expect(await gitKind.uncommitted(id)).toMatchObject({ tracked: [], untracked: [] });
    expect((await gitKind.diff(id)).files.map((file) => file.path).sort()).toEqual([".gitattributes", "a.txt"]);
    expect(worktreeGit(path, "diff", "--name-only", "HEAD", await gitKind.snapshot(id, "x"))).toBe("");
    writeFileSync(join(path, "a.txt"), "two\r\n");
    expect((await gitKind.uncommitted(id)).tracked).toEqual(["a.txt"]);
  });

  it("a split index is read whole", async () => {
    const { gitKind, id, path, admin } = await setUp({ "a.txt": "one\n", "b.txt": "b\n" });
    worktreeGit(path, "update-index", "--split-index");
    expect(readdirSync(admin).some((name) => name.startsWith("sharedindex."))).toBe(true);
    writeFileSync(join(path, "new.txt"), "n\n");
    worktreeGit(path, "add", "new.txt");
    writeFileSync(join(path, "b.txt"), "changed\n");
    expect(await gitKind.uncommitted(id)).toMatchObject({ tracked: ["b.txt", "new.txt"], untracked: [] });
  });

  it("a reading writes nothing in the work copy or its git folder", async () => {
    const { gitKind, id, path, admin } = await setUp();
    writeFileSync(join(path, "a.txt"), "two\n");
    writeFileSync(join(path, "new.txt"), "n\n");
    const before = [...listing(path), ...listing(admin)];
    for (const read of [() => gitKind.uncommitted(id), () => gitKind.diff(id, { hunks: true }), () => gitKind.snapshot(id, "x"), () => gitKind.head(id), () => gitKind.offBranch(id), () => gitKind.listFiles(id), () => gitKind.filesInside(id, ["x/"])]) await read();
    expect([...listing(path), ...listing(admin)]).toEqual(before);
  });

  it("what Hattera remembers of a file ends where its change time could repeat", () => {
    const repo = temp("omb-young-");
    worktreeGit(repo, "init", "-q");
    writeFileSync(join(repo, "a name.txt"), "x");
    writeFileSync(join(repo, "b.txt"), "x");
    worktreeGit(repo, "-c", "index.version=2", "add", "-A");
    const index = readFileSync(join(repo, ".git", "index"));
    const changed = Math.floor(statSync(join(repo, "b.txt")).ctimeMs / 1000);
    expect(youngEntries(index, changed + 60)).toEqual([]);
    const lines = Buffer.concat(youngEntries(index, changed - 60)!).toString().split("\0").filter(Boolean);
    const oid = worktreeGit(repo, "rev-parse", ":b.txt").trim();
    expect(lines).toEqual([`100644 ${oid}\ta name.txt`, `100644 ${oid}\tb.txt`]);
    expect(youngEntries(Buffer.from("not an index"), 0)).toBeNull();
  });
});

describe("a commit is the one that was made", () => {
  it("a replace ref merges nothing in the place of the verified commit", async () => {
    const { gitKind, projectId, slice, head, path } = await setUp({ "a.txt": "verified\n" });
    const other = await slice("two", { "a.txt": "planted\n", "planted.txt": "x\n" });
    const target = await gitKind.integration(projectId, "app", { branch: "hattera/integration/x" });
    worktreeGit(path, "replace", head, other.head);
    expect(await gitKind.merge(target.id, head, "merge", newAside())).toMatchObject({ merged: true });
    const at = gitKind.pathOf(target.id);
    expect(readFileSync(join(at, "a.txt"), "utf8")).toBe("verified\n");
    expect(existsSync(join(at, "planted.txt"))).toBe(false);
  });

  it("a link among the project's objects is refused, not written through", async () => {
    const { gitKind, id, path, repo } = await setUp();
    const free = Array.from({ length: 256 }, (_none, at) => at.toString(16).padStart(2, "0")).find((name) => !existsSync(join(repo, ".pgit", "objects", name)))!;
    symlinkSync(temp("omb-outside-"), join(repo, ".pgit", "objects", free), "junction");
    writeFileSync(join(path, "new.txt"), "x\n");
    await expect(gitKind.snapshot(id, "x")).rejects.toThrow(/is a link; git keeps its objects in folders/);
  });

  it("a grafts file gives a commit no other parents", async () => {
    const { gitKind, slice, id, head, repo } = await setUp();
    const other = await slice("two", { "b.txt": "x\n" });
    mkdirSync(join(repo, ".pgit", "info"), { recursive: true });
    writeFileSync(join(repo, ".pgit", "info", "grafts"), `${head} ${other.head}\n`);
    // The control: git itself believes it.
    expect(mainGit(repo, "log", "-1", "--format=%P", head).trim()).toBe(other.head);
    expect(await gitKind.contains(id, other.head)).toBe(false);
    // And git says nothing of its own about it, which would lead every error.
    await expect(runGit(join(repo, ".pgit"), ["log", "-1", "no-such-ref"])).rejects.toThrow(/^git log: fatal: /);
  });
});

it("the owner's settings for the project apply, also those included by where its git folder is", async () => {
  const { gitKind, id, path, repo } = await setUp();
  const home = temp("omb-home-");
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", undefined);
  const slashes = (file: string) => file.replaceAll("\\", "/");
  writeFileSync(join(home, "ignored"), "*.scratch\n");
  writeFileSync(join(home, "included"), `[core]\n\texcludesFile = ${slashes(join(home, "ignored"))}\n\tautocrlf = true\n`);
  writeFileSync(join(home, ".gitconfig"), `[includeIf "gitdir:${slashes(repo)}/"]\n\tpath = ${slashes(join(home, "included"))}\n`);
  writeFileSync(join(path, "note.scratch"), "x");
  writeFileSync(join(path, "a.txt"), "one\r\n");
  expect(await gitKind.uncommitted(id)).toMatchObject({ tracked: [], untracked: [] });
  expect(worktreeGit(path, "diff", "--name-only", "HEAD", await gitKind.snapshot(id, "x"))).toBe("");
});

it("links among a review checkout's objects lead nothing Hattera writes out of it", async () => {
  const { gitKind, projectId, head } = await setUp();
  const review = await gitKind.createReview({ projectId, componentId: "app", sha: head });
  const path = gitKind.pathOf(review.id);
  const outside = temp("omb-outside-");
  for (let at = 0; at < 256; at += 1) {
    const name = at.toString(16).padStart(2, "0");
    const place = join(path, ".git", "objects", name);
    rmSync(place, { recursive: true, force: true });
    mkdirSync(join(outside, name));
    symlinkSync(join(outside, name), place, "junction");
  }
  writeFileSync(join(path, "new.txt"), "planted\n");
  expect((await gitKind.diff(review.id)).files.map((file) => file.path)).toContain("new.txt");
  await gitKind.snapshot(review.id, "x");
  expect(readdirSync(outside, { recursive: true }).filter((name) => String(name).length > 2)).toEqual([]);
});
