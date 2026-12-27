// What Hattera says a work copy holds does not rest on what a worker wrote in
// its git files (H1's review): the times and ids its index remembers, flags
// and settings that hide a file, replace refs and grafts, links among a
// clone's objects. And what the owner set still counts.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { checkedOutText, mainGit, plainGitEnv, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { probeFolder, timesTell } from "./file-times.ts";
import { indexFile, readAgain } from "./fresh-index.ts";
import { runGit } from "./git.ts";
import { createGitKind, newAside } from "./git-kind.ts";
import { pathOnDisk } from "./real-path.ts";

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

/** The work copy's index with a.txt, as staged now, under another id: its
 * recorded times are the file's true ones. */
function underCommittedId(path: string, admin: string, committed: string): Buffer {
  let index = readFileSync(join(admin, "index"));
  index.write(committed, index.indexOf(Buffer.from(worktreeGit(path, "rev-parse", ":a.txt").trim(), "hex")), "hex");
  // Without what follows the entries (the trees git remembers), and signed anew.
  let end = 12;
  for (let left = index.readUInt32BE(8); left > 0; left -= 1) end += Math.floor((62 + (index.readUInt16BE(end + 60) & 0xfff) + 8) / 8) * 8;
  index = index.subarray(0, end);
  return Buffer.concat([index, createHash("sha1").update(index).digest()]);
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
    writeFileSync(join(admin, "index"), underCommittedId(path, admin, committed));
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

  it("the index Hattera reads itself is read as git wrote it", () => {
    const repo = temp("omb-young-");
    worktreeGit(repo, "init", "-q");
    writeFileSync(join(repo, "a name.txt"), "x");
    writeFileSync(join(repo, "b.txt"), "x");
    worktreeGit(repo, "-c", "index.version=2", "add", "-A");
    const index = readFileSync(join(repo, ".git", "index"));
    const changed = Math.floor(statSync(join(repo, "b.txt")).ctimeMs / 1000);
    const oid = worktreeGit(repo, "rev-parse", ":b.txt").trim();
    expect(indexFile(index)).toMatchObject([{ path: "a name.txt", mode: "100644", oid }, { path: "b.txt", mode: "100644", oid, changed, skip: false }]);
    expect(indexFile(Buffer.from("not an index"))).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("the index only Hattera writes is kept between calls", () => {
  /** A work copy whose files are read through a filter that counts, settled
   * long enough for Hattera to keep what it reads, and read once. The
   * project's own settings ask git to look less closely. */
  async function counted() {
    const made = await setUp({ ".gitattributes": "*.txt filter=count\n", "a.txt": "one\n", "b.txt": "one\n", "c.txt": "one\n" });
    const log = join(temp("omb-count-"), "log");
    writeFileSync(log, "");
    for (const [key, value] of [["filter.count.clean", `sh -c 'echo "$1" >> "${log}"; cat' - %f`], ["core.trustctime", "false"], ["core.checkStat", "minimal"], ["core.ignoreStat", "true"]] as const) mainGit(made.repo, "config", key, value);
    const read = () => {
      const files = readFileSync(log, "utf8").split("\n").filter(Boolean).sort();
      writeFileSync(log, "");
      return files;
    };
    // Whole seconds, which can be put back exactly.
    for (const name of ["a.txt", "b.txt", "c.txt"]) utimesSync(join(made.path, name), 1_700_000_000, 1_700_000_000);
    await wait(3_100);
    const uncommitted = async () => (await made.gitKind.uncommitted(made.id)).tracked;
    expect(await uncommitted()).toEqual([]);
    expect(read()).toEqual(["a.txt", "b.txt", "c.txt"]);
    return { ...made, read, uncommitted };
  }

  it("unchanged files are not read again, by a snapshot either; after a commit, only what it changed is", async () => {
    const { gitKind, id, path, uncommitted, read } = await counted();
    expect(await uncommitted()).toEqual([]);
    await gitKind.snapshot(id, "x");
    expect(read()).toEqual([]);
    writeFileSync(join(path, "a.txt"), "two\n");
    worktreeGit(path, "commit", "-q", "-am", "two");
    read();
    expect(await uncommitted()).toEqual([]);
    expect(new Set(read())).toEqual(new Set(["a.txt"]));
  });

  it.each<[string, (file: string, times: { atime: Date; mtime: Date }) => void]>([
    ["an edit of the same size with the old modification time put back", (file, { atime, mtime }) => {
      writeFileSync(file, "TWO\n");
      utimesSync(file, atime, mtime);
    }],
    ["another file renamed over it, with the old times copied", (file, { atime, mtime }) => {
      writeFileSync(`${file}.new`, "TWO\n");
      utimesSync(`${file}.new`, atime, mtime);
      renameSync(`${file}.new`, file);
    }],
    ["a hard link to another file put in its place", (file, { atime, mtime }) => {
      const other = join(temp("omb-linked-"), "other");
      writeFileSync(other, "TWO\n");
      utimesSync(other, atime, mtime);
      unlinkSync(file);
      linkSync(other, file);
    }],
  ])("%s is reported as changed", async (_name, trick) => {
    const { gitKind, id, path, uncommitted } = await counted();
    const file = join(path, "a.txt");
    const before = statSync(file);
    trick(file, before);
    expect(statSync(file)).toMatchObject({ size: before.size, mtimeMs: before.mtimeMs });
    expect(await uncommitted()).toEqual(["a.txt"]);
    expect(worktreeGit(path, "show", `${await gitKind.snapshot(id, "x")}:a.txt`)).toBe("TWO\n");
  });

  it("an edit in the second Hattera read the file, with its time put back, is reported", async () => {
    const { path, uncommitted } = await counted();
    const file = join(path, "a.txt");
    for (let round = 0; round < 4; round += 1) {
      const { atime, mtime } = statSync(file);
      writeFileSync(file, "one\n");
      utimesSync(file, atime, mtime);
      expect(await uncommitted()).toEqual([]);
      writeFileSync(file, "TWO\n");
      utimesSync(file, atime, mtime);
      expect(await uncommitted()).toEqual(["a.txt"]);
    }
  });

  it("one that is gone or cannot be read is made anew, and it goes with the work copy", async () => {
    const { gitKind, id, path, head, uncommitted, read, ownGitFolder } = await counted();
    const kept = join(ownGitFolder, id, `commit-${head}`);
    // The last is another commit's index under this one's name.
    const others = join(temp("omb-other-index-"), "index");
    worktreeGit(path, "-c", "index.version=2", "read-tree", `--index-output=${others}`, "HEAD~1");
    worktreeGit(path, "read-tree", "HEAD");
    for (const spoil of [() => rmSync(kept), () => writeFileSync(kept, "not an index"), () => writeFileSync(kept, readFileSync(kept).subarray(0, 100)), () => writeFileSync(kept, readFileSync(others))]) {
      expect(readdirSync(join(ownGitFolder, id))).toEqual([`commit-${head}`]);
      spoil();
      writeFileSync(join(path, "b.txt"), "changed\n");
      expect(await uncommitted()).toEqual(["b.txt"]);
      writeFileSync(join(path, "b.txt"), "one\n");
      expect(await uncommitted()).toEqual([]);
      expect(read()).toContain("c.txt");
    }
    expect(readdirSync(path, { recursive: true }).map(String).filter((name) => name.endsWith("index"))).toEqual([]);
    expect(await gitKind.remove(id, { keepBranch: true })).toMatchObject({ state: "archived" });
    expect(existsSync(join(ownGitFolder, id))).toBe(false);
  });

  it("one another program wrote is not used, nor one of before a restart", async () => {
    const { gitKind, id, path, admin, head, uncommitted, read, ownGitFolder, projects, workspaces, root, manifestDir } = await counted();
    const committed = worktreeGit(path, "rev-parse", "HEAD:a.txt").trim();
    const kept = join(ownGitFolder, id, `commit-${head}`);
    const honest = readFileSync(kept);
    writeFileSync(join(path, "a.txt"), "TWO\n");
    worktreeGit(path, "-c", "index.version=2", "add", "a.txt");
    const forged = underCommittedId(path, admin, committed);
    writeFileSync(kept, forged);
    // The control: git believes it.
    expect(execFileSync("git", ["status", "--porcelain", "-uno"], { cwd: path, encoding: "utf8", env: { ...plainGitEnv(), GIT_INDEX_FILE: kept } })).toBe("");
    expect(await uncommitted()).toEqual(["a.txt"]);
    worktreeGit(path, "reset", "-q", "--hard");
    writeFileSync(kept, honest);
    await uncommitted();
    read();
    const again = createGitKind({ projects, workspaces, root, manifestDir, ownGitFolder, instanceId: "again", hooksFolder: temp("omb-hooks-"), sandboxedSetup: null, ownerSetup: null });
    expect((await again.uncommitted(id)).tracked).toEqual([]);
    expect(read()).toEqual(expect.arrayContaining(["a.txt", "b.txt", "c.txt"]));
    expect(await gitKind.head(id)).toBe(head);
  });

  it("nothing is kept of a file on another disk than the work copy's root", () => {
    const repo = temp("omb-disks-");
    worktreeGit(repo, "init", "-q");
    writeFileSync(join(repo, "a.txt"), "x");
    worktreeGit(repo, "-c", "index.version=2", "add", "-A");
    const entries = indexFile(readFileSync(join(repo, ".git", "index")))!;
    const later = Date.now() / 1000 + 60;
    const { dev } = statSync(repo);
    expect(readAgain(entries, later, dev)).toEqual([]);
    expect(readAgain(entries, later, dev + 1)).toEqual(entries);
  });

  it("reading every file finds each kind of change in a copy large enough to split, and the index it leaves is whole", async () => {
    const made = await setUp({ "a.txt": "one\n" });
    const { gitKind, id, path, ownGitFolder } = made;
    for (let at = 0; at < 700; at += 1) {
      if (at < 20) mkdirSync(join(path, `d${at}`));
      writeFileSync(join(path, `d${at % 20}`, `f${at}`), `${at}\n`);
    }
    worktreeGit(path, "add", "-A");
    worktreeGit(path, "commit", "-q", "-m", "many");
    await wait(3_100);
    const every = async () => (await gitKind.uncommitted(id, { everyFile: true })).tracked;
    expect(await every()).toEqual([]);
    writeFileSync(join(path, "a.txt"), "two\n");
    unlinkSync(join(path, "d5", "f5"));
    writeFileSync(join(path, "d9", "f9"), "x\n");
    chmodSync(join(path, "d19", "f699"), 0o755);
    const changed = ["a.txt", "d19/f699", "d5/f5", "d9/f9"];
    expect(await every()).toEqual(changed);
    const [name] = readdirSync(join(ownGitFolder, id));
    const index = readFileSync(join(ownGitFolder, id, name!));
    expect(index.subarray(-20).toString("hex")).toBe(createHash("sha1").update(index.subarray(0, -20)).digest("hex"));
    expect(indexFile(index)!.map((entry) => entry.path)).toEqual(worktreeGit(path, "ls-tree", "-r", "--name-only", "HEAD").trim().split("\n"));
    expect((await gitKind.uncommitted(id)).tracked).toEqual(changed);
  }, 40_000);

  it.skipIf(spawnSync("python3", ["--version"]).status !== 0)("a file changed through a memory map its program still holds is found by reading every file", async () => {
    const { gitKind, id, path, uncommitted } = await counted();
    // Written once first, so the map is a written one before Hattera reads.
    const holder = spawn("python3", ["-c", [
      "import mmap, sys", "f = open(sys.argv[1], 'r+b')", "m = mmap.mmap(f.fileno(), 0)", "m[0:1] = m[0:1]", "print('held', flush=True)",
      "for line in sys.stdin:", "  m[0:3] = line[0:3].encode(); print('done', flush=True)"].join("\n"), join(path, "a.txt")], { stdio: ["pipe", "pipe", "inherit"] });
    try {
      const answer = () => new Promise((done) => { holder.stdout.once("data", done); });
      await answer();
      await wait(3_100);
      expect(await uncommitted()).toEqual([]);
      const written = answer();
      holder.stdin.write("TWO\n");
      await written;
      expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("TWO\n");
      expect((await gitKind.uncommitted(id, { everyFile: true })).tracked).toEqual(["a.txt"]);
      expect(await gitKind.remove(id, { keepBranch: true })).toMatchObject({ state: "kept", stateReason: "uncommitted changes" });
    } finally {
      holder.kill();
    }
  });

  it("a file left out by a sparse checkout is a deletion once the checkout is whole again", async () => {
    const { path, uncommitted } = await counted();
    // Its own index knows the files' times again, or git leaves them there.
    worktreeGit(path, "status");
    worktreeGit(path, "sparse-checkout", "set", "--no-cone", "/a.txt", "/.gitattributes");
    expect(existsSync(join(path, "b.txt"))).toBe(false);
    expect(await uncommitted()).toEqual([]);
    worktreeGit(path, "config", "--worktree", "core.sparseCheckout", "false");
    expect(await uncommitted()).toEqual(expect.arrayContaining(["b.txt", "c.txt"]));
  });

  it("a disk is asked whether its times and inodes tell a changed file", async () => {
    const folder = temp("omb-times-");
    expect(await probeFolder(folder)).toBeNull();
    expect(readdirSync(folder)).toEqual([]);
    expect(await probeFolder(join(folder, "none"))).toMatch(/^it could not be tried: /);
    mkdirSync(join(folder, "copy"));
    expect(await timesTell(join(folder, "copy"))).toBe(true);
    expect(await timesTell(join(folder, "copy"), "win32")).toBe(false);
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
    expect(checkedOutText(join(at, "a.txt"))).toBe("verified\n");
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
  // As the disk spells it, which is what git compares: the temp folder may be
  // given by a Windows short name.
  writeFileSync(join(home, ".gitconfig"), `[includeIf "gitdir:${slashes(pathOnDisk(repo))}/"]\n\tpath = ${slashes(join(home, "included"))}\n`);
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
