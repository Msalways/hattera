// A4 acceptance tests: a review checkout is a clone of its own, writable
// and throwaway. A tool writes next to a source file there (pnpm's
// `_tmp_<pid>_<hash>` next to package.json is the case that failed), and
// nothing a reviewer does there reaches the reviewed workspace or the
// repository's branches, config or worktrees. A moved HEAD, a branch, or an
// approve over changed tracked files refuses the verdict; untracked files
// are only named. The checkout is discarded, safely, once no run works there
// and its engine has exited. Fixture repositories in temporary folders; the
// spine cases run on a real routing spine with no server and no engine.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { childEnv, DIRECT } from "../child-env.ts";
import type { Hdb } from "../hdb/open.ts";
import { setCliWorkspaceEnv, spawnCli } from "../procs.ts";
import { createDelegateInternal, DELEGATED_RESULT_PATH, reviewDoneRefusal } from "../routing/delegate-internal.ts";
import { BREAKS_NONE } from "../routing/delegate.ts";
import { chainReport, checkoutRules, type ChainStepRow, type ReviewChain } from "../routing/review-chain.ts";
import { decide, type RouterWorld } from "../routing/router.ts";
import type { Run } from "../routing/runs.ts";
import { engineCapability } from "../routing/capabilities.ts";
import { noteTurnError, settleDelegatedRun, type RoutingSpine } from "../routing/spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { saveLevels } from "../testing/pool-admission.ts";
import type { SelectableInstance } from "../default-model-selection.ts";
import type { EngineCapability } from "../../shared/routing.ts";
import type { BotRecord } from "../store.ts";
import { checkedOutText, FIXTURE_INSTANCE, fixtureRepo, mainGit, OWNER, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { createGitKind, NO_MANIFEST, REVIEW_IN_USE, setTreeWritable, TRY_KEY, type ReviewCheck } from "./git-kind.ts";
import { createJanitor } from "./janitor.ts";
import { createReviewCheckouts, reviewCheckoutUse } from "./review-checkouts.ts";
import { WorkspaceError } from "./workspaces.ts";

const opened: Hdb[] = [];
afterEach(() => {
  stopRoutingSpine();
  setCliWorkspaceEnv(null);
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

/** Waits until `done()` holds: discarding runs after the ending commit. */
async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; tries < 400 && !done(); tries += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A slice with one commit, and a review checkout of that commit. */
async function setUp(build?: (slicePath: string) => void) {
  const fixture = await workspaceFixture(opened, { setup: null });
  const slice = await fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "slice", branch: "v2/a4-built" });
  const slicePath = fixture.gitKind.pathOf(slice.id);
  writeFileSync(join(slicePath, "package.json"), "{\"name\":\"fixture\"}\n");
  writeFileSync(join(slicePath, "sum.js"), "module.exports = (a, b) => a + b;\n");
  build?.(slicePath);
  worktreeGit(slicePath, "add", "-A");
  worktreeGit(slicePath, "commit", "-q", "-m", "build it");
  const sha = worktreeGit(slicePath, "rev-parse", "HEAD").trim();
  const review = await fixture.gitKind.createReview({ projectId: fixture.projectId, componentId: "app", sha });
  const reviewPath = fixture.gitKind.pathOf(review.id);
  let sessions = 0;
  const run = (workspaceId: string) => fixture.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" },
    selectionSource: "lead", roleId: "verifier", botId: "bot-verifier", threadId: `t-${++sessions}`, sessionKey: `s-${sessions}`, workspaceId });
  const gitDir = join(fixture.repo, ".pgit");
  const repoGit = (...args: string[]) => execFileSync("git", [`--git-dir=${gitDir}`, ...args], { encoding: "utf8" });
  return { ...fixture, slice, slicePath, sha, review, reviewPath, run, gitDir, repoGit };
}

/** A tool that writes a temp file next to the file it reads, the way pnpm
 * writes `_tmp_<pid>_<hash>` next to package.json, run in `cwd`. */
const writeNextTo = (cwd: string) => execFileSync(process.execPath,
  ["-e", "const fs = require('fs'); fs.readFileSync('package.json'); fs.writeFileSync(`_tmp_${process.pid}_probe`, 'x'); console.log(`_tmp_${process.pid}_probe`);"],
  { cwd, encoding: "utf8" }).trim();

describe("a review checkout is a clone of its own (A4)", () => {
  it("a tool writes next to a source file there; the reviewed workspace and the repository are untouched", async () => {
    const { gitKind, slice, slicePath, sha, review, reviewPath, repoGit } = await setUp();
    expect(review).toMatchObject({ purpose: "review", baseSha: sha, headSha: sha, state: "ready", stateReason: expect.stringMatching(/a clone of its own where tools may write/) });
    expect(lstatSync(join(reviewPath, ".git")).isDirectory()).toBe(true);
    expect(worktreeGit(reviewPath, "remote").trim()).toBe("");
    expect(repoGit("worktree", "list", "--porcelain")).not.toContain(reviewPath);
    const config = readFileSync(join(repoGit("rev-parse", "--absolute-git-dir").trim(), "config"), "utf8");
    const written = writeNextTo(reviewPath);
    writeFileSync(join(reviewPath, "sum.js"), "module.exports = (a, b) => b + a;\n");
    expect(existsSync(join(slicePath, written))).toBe(false);
    expect(readFileSync(join(slicePath, "sum.js"), "utf8")).toBe("module.exports = (a, b) => a + b;\n");
    expect((await gitKind.status(slice.id)).paths).toEqual([]);
    expect(await gitKind.reviewCheck(review.id)).toEqual({ reviewed: sha, head: sha, onBranch: false, moved: false, tracked: ["sum.js"], untracked: [written] });
    // What a reviewer's git does there stays there.
    worktreeGit(reviewPath, "config", "core.reviewerWasHere", "true");
    worktreeGit(reviewPath, "update-ref", "refs/heads/main", sha);
    expect(repoGit("rev-parse", "refs/heads/main").trim()).not.toBe(sha);
    expect(readFileSync(join(repoGit("rev-parse", "--absolute-git-dir").trim(), "config"), "utf8")).toBe(config);
  });

  it("the bundle diff reads the change against the repository's default branch", async () => {
    const { gitKind, review, repoGit } = await setUp();
    const diff = await gitKind.diff(review.id, { hunks: true });
    expect(diff.mergeBase).toBe(repoGit("rev-parse", "refs/heads/main").trim());
    expect(diff.files.map((file) => file.path).sort()).toEqual(["package.json", "sum.js"]);
    expect(diff.hunks?.text).toContain("+module.exports = (a, b) => a + b;");
  });

  it("reviewCheck sees a commit, a branch, and files git is told to ignore changes in", async () => {
    const { gitKind, sha, review, reviewPath } = await setUp();
    writeFileSync(join(reviewPath, "sum.js"), "hidden change\n");
    worktreeGit(reviewPath, "update-index", "--skip-worktree", "sum.js");
    writeFileSync(join(reviewPath, "package.json"), "{}\n");
    worktreeGit(reviewPath, "update-index", "--assume-unchanged", "package.json");
    expect(worktreeGit(reviewPath, "status", "--porcelain").trim()).toBe("");
    expect(await gitKind.reviewCheck(review.id)).toMatchObject({ moved: false, tracked: ["package.json", "sum.js"], untracked: [] });
    worktreeGit(reviewPath, "checkout", "-q", "-b", "reviewer-branch");
    expect(await gitKind.reviewCheck(review.id)).toMatchObject({ head: sha, onBranch: true, moved: true });
    worktreeGit(reviewPath, "commit", "-q", "--allow-empty", "-m", "moved");
    const moved = await gitKind.reviewCheck(review.id);
    expect(moved.moved).toBe(true);
    expect(moved.head).not.toBe(sha);
  });
});

describe("hidden edits (A4)", () => {
  it("a replace ref or a clean filter in the clone cannot hide an edit from reviewCheck", async () => {
    const { gitKind, review, reviewPath, sha } = await setUp();
    const original = worktreeGit(reviewPath, "rev-parse", `${sha}:sum.js`).trim();
    writeFileSync(join(reviewPath, "sum.js"), "edited and hidden\n");
    const edited = worktreeGit(reviewPath, "hash-object", "-w", "sum.js").trim();
    worktreeGit(reviewPath, "replace", original, edited);
    expect(worktreeGit(reviewPath, "diff", "--name-only", sha).trim()).toBe("");
    const copy = join(temp("omb-a4-filter-"), "package.json");
    writeFileSync(copy, readFileSync(join(reviewPath, "package.json")));
    writeFileSync(join(reviewPath, "package.json"), "{\"edited\":true}\n");
    worktreeGit(reviewPath, "config", "filter.hide.clean", `cat '${copy.replaceAll("\\", "/")}'`);
    writeFileSync(join(reviewPath, ".git", "info", "attributes"), "package.json filter=hide\n");
    expect(worktreeGit(reviewPath, "diff", "--name-only", sha, "--", "package.json").trim()).toBe("");
    expect((await gitKind.reviewCheck(review.id)).tracked).toEqual(["package.json", "sum.js"]);
  });
});

describe("the manifest Hattera records at its checkout (A4)", () => {
  const clean = { tracked: [], untracked: [], moved: false };

  it("a repository whose attributes convert files on checkout (eol=crlf) approves untouched and is refused after an edit", async () => {
    const { gitKind, review, reviewPath } = await setUp((slicePath) => {
      writeFileSync(join(slicePath, ".gitattributes"), "* text eol=crlf\n");
      writeFileSync(join(slicePath, "notes.txt"), "one\ntwo\n");
    });
    expect(readFileSync(join(reviewPath, "notes.txt"), "utf8")).toBe("one\r\ntwo\r\n");
    expect(await gitKind.reviewCheck(review.id)).toMatchObject(clean);
    writeFileSync(join(reviewPath, "notes.txt"), "one\r\nthree\r\n");
    expect((await gitKind.reviewCheck(review.id)).tracked).toEqual(["notes.txt"]);
  });

  it("a repository with an ident attribute approves untouched and is refused after an edit", async () => {
    const { gitKind, review, reviewPath } = await setUp((slicePath) => {
      writeFileSync(join(slicePath, ".gitattributes"), "id.txt ident\n");
      writeFileSync(join(slicePath, "id.txt"), "version $Id$\n");
    });
    expect(checkedOutText(join(reviewPath, "id.txt"))).toMatch(/^version \$Id: [0-9a-f]{40} \$\n$/);
    expect(await gitKind.reviewCheck(review.id)).toMatchObject(clean);
    writeFileSync(join(reviewPath, "id.txt"), "version $Id$ edited\n");
    expect((await gitKind.reviewCheck(review.id)).tracked).toEqual(["id.txt"]);
  });

  it("a submodule: files put into the unpopulated folder, an edit inside it once populated, and a link in its place are refused", async () => {
    const library = fixtureRepo({ setup: null });
    const libraryGit = join(library, ".pgit");
    const made = await setUp((slicePath) => {
      worktreeGit(slicePath, "-c", "protocol.file.allow=always", "submodule", "add", "-q", libraryGit, "lib");
    });
    const { gitKind, review, reviewPath } = made;
    const lib = join(reviewPath, "lib");
    expect(readdirSync(lib)).toEqual([]);
    writeFileSync(join(lib, "planted.js"), "x");
    expect((await gitKind.reviewCheck(review.id)).tracked).toEqual(["lib"]);
    rmSync(join(lib, "planted.js"));
    expect((await gitKind.reviewCheck(review.id)).tracked).toEqual([]);
    worktreeGit(reviewPath, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    expect((await gitKind.reviewCheck(review.id)).tracked).toEqual([]);
    writeFileSync(join(lib, "README.md"), "edited inside the submodule\n");
    expect((await gitKind.reviewCheck(review.id)).tracked).toEqual(["lib"]);
    worktreeGit(lib, "checkout", "-q", "--", "README.md");
    writeFileSync(join(lib, "new-file.js"), "x");
    expect((await gitKind.reviewCheck(review.id)).tracked).toEqual(["lib"]);
    // A flag that would hide an edit counts as one, edit or not.
    worktreeGit(lib, "update-index", "--assume-unchanged", "README.md");
    rmSync(join(lib, "new-file.js"));
    expect((await gitKind.reviewCheck(review.id)).tracked).toEqual(["lib"]);
    worktreeGit(lib, "update-index", "--no-assume-unchanged", "README.md");
    writeFileSync(join(lib, "new-file.js"), "x");
    rmSync(join(lib, "new-file.js"));
    expect((await gitKind.reviewCheck(review.id)).tracked).toEqual([]);
    renameSync(lib, join(reviewPath, "lib-real"));
    symlinkSync(join(reviewPath, "lib-real"), lib);
    expect((await gitKind.reviewCheck(review.id)).tracked).toEqual(["lib"]);
  });

  it("a submodule git cannot read is told as that, never as a change to restore", async () => {
    const libraryGit = join(fixtureRepo({ setup: null }), ".pgit");
    const { gitKind, review, reviewPath } = await setUp((slicePath) => {
      worktreeGit(slicePath, "-c", "protocol.file.allow=always", "submodule", "add", "-q", libraryGit, "lib");
    });
    worktreeGit(reviewPath, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    writeFileSync(join(reviewPath, ".git", "modules", "lib", "index"), "not an index");
    await expect(gitKind.reviewCheck(review.id)).rejects.toThrow(/^submodule lib could not be read: git /);
  });

  it("a repository with a submodule approves untouched, populated or not, and is refused when the submodule moves", async () => {
    const library = fixtureRepo({ setup: null });
    const libraryGit = join(library, ".pgit");
    const { gitKind, review, reviewPath } = await setUp((slicePath) => {
      worktreeGit(slicePath, "-c", "protocol.file.allow=always", "submodule", "add", "-q", libraryGit, "lib");
    });
    expect(await gitKind.reviewCheck(review.id)).toMatchObject(clean);
    worktreeGit(reviewPath, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    expect(await gitKind.reviewCheck(review.id)).toMatchObject(clean);
    worktreeGit(join(reviewPath, "lib"), "commit", "-q", "--allow-empty", "-m", "moved inside the submodule");
    expect(await gitKind.reviewCheck(review.id)).toMatchObject({ tracked: ["lib"], untracked: [] });
  });

  it("lives outside the checkout: an edit staged in the clone's index, its info/exclude and an excludes file hide nothing", async () => {
    const { gitKind, review, reviewPath, manifestDir } = await setUp();
    const manifest = join(manifestDir, `${review.id}.json`);
    expect(existsSync(manifest)).toBe(true);
    expect(relative(reviewPath, manifest).startsWith("..")).toBe(true);
    const before = readFileSync(manifest, "utf8");
    writeFileSync(join(reviewPath, "sum.js"), "edited and staged\n");
    worktreeGit(reviewPath, "add", "sum.js");
    writeFileSync(join(reviewPath, "_tmp_9_probe"), "x");
    writeFileSync(join(reviewPath, ".git", "info", "exclude"), "_tmp_*\n");
    const excludes = join(temp("omb-a4-excludes-"), "ignore");
    writeFileSync(excludes, "_tmp_*\n");
    worktreeGit(reviewPath, "config", "core.excludesFile", excludes);
    mkdirSync(join(reviewPath, "hidden"));
    writeFileSync(join(reviewPath, "hidden", ".gitignore"), "*\n");
    writeFileSync(join(reviewPath, "hidden", "work.js"), "x");
    expect(await gitKind.reviewCheck(review.id)).toMatchObject({ tracked: ["sum.js"], untracked: ["_tmp_9_probe", "hidden/.gitignore"] });
    expect(readFileSync(manifest, "utf8")).toBe(before);
  });

  it("a machine file the owner's global excludes ignore blocks no approval, as in a work copy", async () => {
    const { gitKind, review, reviewPath } = await setUp();
    const home = temp("omb-a4-home-");
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", undefined);
    try {
      writeFileSync(join(reviewPath, "machine.file"), "x");
      expect((await gitKind.reviewCheck(review.id)).untracked).toEqual(["machine.file"]);
      mkdirSync(join(home, ".config", "git"), { recursive: true });
      writeFileSync(join(home, ".config", "git", "ignore"), "machine.file\n");
      expect((await gitKind.reviewCheck(review.id)).untracked).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("goes with the checkout", async () => {
    const { gitKind, review, manifestDir } = await setUp();
    expect((await gitKind.remove(review.id)).state).toBe("removed");
    expect(existsSync(join(manifestDir, `${review.id}.json`))).toBe(false);
  });
});

describe("the janitor deletes review pins and manifests whose checkout is gone (A4)", () => {
  it("at boot and in apply, only this instance's, and keeps those of a checkout still recorded", async () => {
    const fixture = await setUp();
    const { workspaces, gitKind, projectId, sha, review, repoGit, projects, runs, root, manifestDir } = fixture;
    const live = await gitKind.createReview({ projectId, componentId: "app", sha });
    workspaces.setState(review.id, "removed", "gone without its pin");
    const janitor = createJanitor({ projects, workspaces, gitKind, runs, root, outbox: { enqueue: () => ({ id: "x" }) } as never,
      reviewPins: { instanceId: FIXTURE_INSTANCE, manifestDir } });
    const pins = () => repoGit("for-each-ref", "--format=%(refname)", "refs/hattera/review/").trim().split("\n").sort();
    repoGit("update-ref", `refs/hattera/review/another-instance/${review.id}`, sha);
    expect(await janitor.prunePins()).toEqual([`refs/hattera/review/${FIXTURE_INSTANCE}/${review.id}`, join(manifestDir, `${review.id}.json`)]);
    expect(pins()).toEqual([`refs/hattera/review/${FIXTURE_INSTANCE}/${live.id}`, `refs/hattera/review/another-instance/${review.id}`].sort());
    expect(existsSync(join(manifestDir, `${live.id}.json`))).toBe(true);
    repoGit("update-ref", `refs/hattera/review/${FIXTURE_INSTANCE}/01ORPHANWITHNORECORD000000`, sha);
    writeFileSync(join(manifestDir, "01ORPHANWITHNORECORD000000.json"), "{}");
    await janitor.apply();
    expect(pins()).toEqual([`refs/hattera/review/${FIXTURE_INSTANCE}/${live.id}`, `refs/hattera/review/another-instance/${review.id}`].sort());
    expect(existsSync(join(manifestDir, "01ORPHANWITHNORECORD000000.json"))).toBe(false);
  });
});

describe("the manifest is trusted only by the hash in the database (A4)", () => {
  it("a forged manifest is refused; a checkout with no recorded manifest gives no done", async () => {
    const { gitKind, workspaces, review, reviewPath, manifestDir, hdb } = await setUp();
    const file = join(manifestDir, `${review.id}.json`);
    writeFileSync(join(reviewPath, "sum.js"), "edited\n");
    const forged = JSON.parse(readFileSync(file, "utf8")) as { entries: { path: string; hash?: string }[] };
    const hash = createHash("sha256").update("edited\n").digest("hex");
    for (const entry of forged.entries) if (entry.path === "sum.js") entry.hash = hash;
    writeFileSync(file, JSON.stringify(forged));
    await expect(gitKind.reviewCheck(review.id)).rejects.toThrow(/does not match the hash Hattera recorded/);
    expect(workspaces.reviewManifest(review.id)).toMatch(/^[0-9a-f]{64}$/);
    hdb.db.prepare("UPDATE workspaces SET review_manifest_sha256 = NULL WHERE id = ?").run(review.id);
    await expect(gitKind.reviewCheck(review.id)).rejects.toThrow(NO_MANIFEST);
  });

});

describe("the reviewed commit is pinned while the review lasts (A4)", () => {
  it("a gc in the clone leaves the repository whole, and the pin goes with the checkout", async () => {
    const { gitKind, review, reviewPath, sha, repoGit, runs } = await setUp();
    expect(repoGit("rev-parse", `refs/hattera/review/${FIXTURE_INSTANCE}/${review.id}`).trim()).toBe(sha);
    worktreeGit(reviewPath, "gc", "-q", "--prune=now");
    repoGit("fsck", "--no-progress");
    repoGit("cat-file", "-e", `${sha}^{commit}`);
    expect(runs.list({ workspaceId: review.id })).toEqual([]);
    expect((await gitKind.remove(review.id)).state).toBe("removed");
    expect(repoGit("for-each-ref", "refs/hattera/review/").trim()).toBe("");
  });
});

describe("discarding a review checkout (A4)", () => {
  it("goes from the root and its pathRel when its project no longer resolves, and says the pin was left", async () => {
    const { workspaces, review, reviewPath, root } = await setUp();
    const unresolved = createGitKind({ projects: { get: () => undefined, resolve: () => null } as never, workspaces, root, manifestDir: temp("omb-a4-manifests-"), instanceId: FIXTURE_INSTANCE, ownGitFolder: temp("omb-a4-git-"), hooksFolder: temp("omb-a4-hooks-"), sandboxedSetup: null, ownerSetup: null });
    const after = await unresolved.remove(review.id);
    expect(after).toMatchObject({ state: "removed", stateReason: expect.stringContaining(`refs/hattera/review/${FIXTURE_INSTANCE}/${review.id} was left: the repository is not registered here`) });
    expect(existsSync(reviewPath)).toBe(false);
  });

  it("is in use while any process was started inside it, tagged or not", () => {
    const use = reviewCheckoutUse({ runs: { list: () => [], ended: () => true }, processes: { liveForRun: () => [], liveUnder: (path: string) => (path === "/root/p/w" ? [{ pid: 42 }] as never : []) } });
    expect(use("w", "/root/p/w")).toBe("process 42 was started there and has not exited");
    expect(use("w", "/root/p/other")).toBeNull();
    // An app's program is ended before the folder goes, so it is no use of it.
    const known = reviewCheckoutUse({ runs: { list: () => [], ended: () => true }, isProgram: (pid) => pid === 42,
      processes: { liveForRun: () => [], liveUnder: (path: string) => (path === "/root/p/w" ? [{ pid: 42 }] : [{ pid: 42 }, { pid: 43 }]) as never } });
    expect(known("w", "/root/p/w")).toBeNull();
    expect(known("w", "/root/p/other")).toBe("process 43 was started there and has not exited");
  });

  it("every folder that is deleted is first left by the apps' programs, and stays when one cannot be ended", async () => {
    let left = 1;
    const ended: string[] = [];
    // Said while the folder is still there: a program in a deleted one is too late.
    const endProgramsIn = async (path: string) => { if (existsSync(path)) ended.push(path); return { ended: 1 - left, left }; };
    const { gitKind, projectId, repo, workspaces } = await workspaceFixture(opened, { setup: null, endProgramsIn });
    const at = { projectId, componentId: "app" };
    const review = await gitKind.createReview({ ...at, sha: mainGit(repo, "rev-parse", "HEAD").trim() });
    const tried = await gitKind.create({ ...at, purpose: "scratch", branch: "hattera/try/app", sliceKey: TRY_KEY });
    const slice = await gitKind.create({ ...at, purpose: "slice", branch: "hattera/work" });
    const paths = [review, tried, slice].map(({ id }) => gitKind.pathOf(id));
    const discard = async () => { await gitKind.remove(review.id); await gitKind.discardTry(tried.id); await gitKind.remove(slice.id); };
    await discard();
    expect(ended).toEqual(paths);
    expect(paths.map((path) => existsSync(path))).toEqual([true, true, true]);
    for (const { id } of [review, tried, slice]) expect(workspaces.get(id)).toMatchObject({ state: "kept", stateReason: expect.stringContaining("a program of an app, or something it started, may still run there") });
    left = 0;
    await discard();
    expect(paths.map((path) => existsSync(path))).toEqual([false, false, false]);
  });

  it("keeps a work folder a program wrote into as it ended", async () => {
    const { gitKind, projectId } = await workspaceFixture(opened, { setup: null, endProgramsIn: async (path) => { writeFileSync(join(path, "saved.txt"), "at the end\n"); return { ended: 1, left: 0 }; } });
    const slice = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "hattera/work" });
    expect(await gitKind.remove(slice.id)).toMatchObject({ state: "kept", stateReason: "the worktree was not removed: uncommitted changes" });
    expect(existsSync(join(gitKind.pathOf(slice.id), "saved.txt"))).toBe(true);
  });

  it("says a refusal that is not about use, and stays quiet about one that is", async () => {
    const logged: string[] = [];
    const fixture = await setUp();
    const refuse = (message: string) => ({ remove: () => Promise.reject(new WorkspaceError(409, message)) });
    const quiet = createReviewCheckouts({ db: fixture.hdb.db, runs: fixture.runs, workspaces: fixture.workspaces, gitKind: refuse(`${REVIEW_IN_USE}: run r works there`), log: (line) => logged.push(line) });
    expect(await quiet.sweep()).toEqual([]);
    expect(logged).toEqual([]);
    const loud = createReviewCheckouts({ db: fixture.hdb.db, runs: fixture.runs, workspaces: fixture.workspaces, gitKind: refuse("something else refused it"), log: (line) => logged.push(line) });
    expect(await loud.sweep()).toEqual([]);
    expect(logged).toEqual([expect.stringContaining("something else refused it")]);
  });

  it("is refused while a run works there, then deletes the folder with what its tools left, read-only files and .git included", async () => {
    const { gitKind, workspaces, review, reviewPath, run, runs, repoGit } = await setUp();
    writeNextTo(reviewPath);
    const working = run(review.id);
    await expect(gitKind.remove(review.id)).rejects.toThrow(/still in use: run .* has not ended/);
    expect(workspaces.get(review.id)?.state).toBe("ready");
    runs.transition(working.id, "cancelled");
    setTreeWritable(reviewPath, false);
    setTreeWritable(join(reviewPath, ".git"), false);
    expect((await gitKind.remove(review.id)).state).toBe("removed");
    expect(existsSync(reviewPath)).toBe(false);
    expect(repoGit("worktree", "list", "--porcelain")).not.toContain(reviewPath);
  });

  it("deletes a read-only folder with many files: nothing of a delete that failed still runs while write access is given back", async () => {
    const { gitKind, review, reviewPath } = await setUp();
    for (let index = 0; index < 1_000; index += 1) writeFileSync(join(reviewPath, `file-${index}`), "x");
    mkdirSync(join(reviewPath, "cache", "inner"), { recursive: true });
    writeFileSync(join(reviewPath, "cache", "inner", "file"), "x");
    setTreeWritable(reviewPath, false);
    setTreeWritable(join(reviewPath, ".git"), false);
    expect(await gitKind.remove(review.id)).toMatchObject({ state: "removed", stateReason: "review checkout discarded" });
    expect(existsSync(reviewPath)).toBe(false);
  });

  it("keeps, with the reason, a folder that is a link or no longer resolves to where it was made, and deletes nothing there", async () => {
    const { gitKind, workspaces, review, reviewPath, projectId, sha, root } = await setUp();
    const moved = join(temp("omb-a4-moved-"), "checkout");
    renameSync(reviewPath, moved);
    symlinkSync(moved, reviewPath);
    expect((await gitKind.remove(review.id)).state).toBe("kept");
    expect(workspaces.get(review.id)?.stateReason).toMatch(/is a symbolic link/);
    expect(existsSync(join(moved, "sum.js"))).toBe(true);
    // A parent folder swapped for a link: the path resolves elsewhere.
    const other = await gitKind.createReview({ projectId, componentId: "app", sha });
    const otherPath = gitKind.pathOf(other.id);
    const elsewhere = join(temp("omb-a4-elsewhere-"), projectId);
    renameSync(join(root, projectId), elsewhere);
    symlinkSync(elsewhere, join(root, projectId));
    expect((await gitKind.remove(other.id)).state).toBe("kept");
    expect(workspaces.get(other.id)?.stateReason).toMatch(/resolves to .* not the recorded/);
    expect(existsSync(otherPath)).toBe(true);
  });

  it("removes a read-only linked review worktree made before A4 through git, unforced", async () => {
    const { gitKind, workspaces, projectId, sha, root, repo, repoGit } = await setUp();
    const legacy = workspaces.create({ projectId, componentId: "app", kind: "git_worktree", purpose: "review", pathRel: (id) => `${projectId}/${id}`, baseSha: sha });
    const path = join(root, legacy.pathRel);
    mkdirSync(join(root, projectId), { recursive: true });
    mainGit(repo, "worktree", "add", "-q", "--detach", path, sha);
    workspaces.setState(legacy.id, "ready");
    setTreeWritable(path, false);
    expect((await gitKind.remove(legacy.id)).state).toBe("removed");
    expect(existsSync(path)).toBe(false);
    expect(repoGit("worktree", "list", "--porcelain")).not.toContain(path);
  });

  it("goes after the ending commit once its last run ended; a retry opened in the same transaction keeps it", async () => {
    const { hdb, runs, workspaces, gitKind, review, reviewPath, run } = await setUp();
    const checkouts = createReviewCheckouts({ db: hdb.db, runs, workspaces, gitKind });
    const failing = run(review.id);
    runs.transition(failing.id, "running");
    const retry = runs.atomic(() => {
      runs.transition(failing.id, "failed", { failureClass: "quota", reason: "limit" });
      checkouts.runEnded(runs.get(failing.id)!);
      return runs.retryWith(failing.id, { requested: { instanceId: "instance-b", model: "model-z" }, selectionSource: "recovery" });
    });
    await pause(30);
    expect(retry.workspaceId).toBe(review.id);
    expect(workspaces.get(review.id)?.state).toBe("ready");
    runs.transition(retry.id, "cancelled");
    checkouts.runEnded(runs.get(retry.id)!);
    await until(() => workspaces.get(review.id)?.state === "removed");
    expect(existsSync(reviewPath)).toBe(false);
  });

  it("asked for twice at once, as an engine's exit does, deletes it once", async () => {
    const { gitKind, review, reviewPath, workspaces } = await setUp();
    const states = vi.spyOn(workspaces, "setState");
    const both = await Promise.all([gitKind.remove(review.id), gitKind.remove(review.id)]);
    expect(both.map(({ state }) => state)).toEqual(["removed", "removed"]);
    expect(states.mock.calls.map(([id, state]) => [id, state])).toEqual([[review.id, "removed"]]);
    expect(existsSync(reviewPath)).toBe(false);
  });

  it("the boot sweep discards checkouts nothing uses, failed and read-only ones included, and leaves one a run works in", async () => {
    const { hdb, runs, workspaces, gitKind, projectId, sha, review, reviewPath, run } = await setUp();
    const busy = await gitKind.createReview({ projectId, componentId: "app", sha });
    runs.transition(run(busy.id).id, "running");
    const legacy = await gitKind.createReview({ projectId, componentId: "app", sha });
    setTreeWritable(gitKind.pathOf(legacy.id), false);
    const failed = await gitKind.createReview({ projectId, componentId: "app", sha });
    workspaces.setState(failed.id, "failed", "the checkout stopped half way");
    runs.transition(run(review.id).id, "cancelled");
    const checkouts = createReviewCheckouts({ db: hdb.db, runs, workspaces, gitKind });
    expect((await checkouts.sweep()).sort()).toEqual([review.id, legacy.id, failed.id].sort());
    for (const id of [review.id, legacy.id, failed.id]) expect(existsSync(gitKind.pathOf(id))).toBe(false);
    expect(existsSync(reviewPath)).toBe(false);
    expect(workspaces.get(busy.id)?.state).toBe("ready");
  });
});

describe("a review's done is about the commit it was given (A4)", () => {
  const check = (overrides: Partial<ReviewCheck> = {}): ReviewCheck => ({ reviewed: "a".repeat(40), head: "a".repeat(40), onBranch: false, moved: false, tracked: [], untracked: [], ...overrides });

  it("the rule: a moved HEAD or a branch refuses any done; changed or new files refuse an approve or a verdict-less done, never a changes verdict", () => {
    expect(reviewDoneRefusal(check({ moved: true, head: "b".repeat(40) }), "changes")).toContain(`git checkout --detach ${"a".repeat(40)}`);
    expect(reviewDoneRefusal(check({ moved: true, onBranch: true }), "approve")).toContain("to a branch");
    const tracked = check({ tracked: ["sum.js"], untracked: ["_tmp_1_probe"] });
    expect(reviewDoneRefusal(tracked, "approve")).toMatch(/so an approval would be of other code: tracked files differ from it: sum\.js; new untracked files are there: _tmp_1_probe\. Restore tracked files with git checkout a{40} -- \./);
    expect(reviewDoneRefusal(tracked, null)).toContain("sum.js");
    expect(reviewDoneRefusal(tracked, "changes")).toBeNull();
    expect(reviewDoneRefusal(check({ untracked: ["_tmp_1_probe"] }), "approve")).toMatch(/new untracked files are there: _tmp_1_probe.*Files the repository's own \.gitignore files or the owner's global excludes file ignore are not checked/);
    expect(reviewDoneRefusal(check(), "approve")).toBeNull();
  });

  async function submitting(options: { step?: "review"; reviewCheck?: () => Promise<ReviewCheck> } = {}) {
    const fixture = await setUp();
    const run = fixture.run(fixture.review.id);
    fixture.runs.transition(run.id, "running");
    const submitted: Record<string, unknown>[] = [];
    const gitKind = options.reviewCheck ? Object.assign(Object.create(fixture.gitKind) as typeof fixture.gitKind, { reviewCheck: options.reviewCheck, head: options.reviewCheck }) : fixture.gitKind;
    const spine = {
      runs: fixture.runs, workspaces: fixture.workspaces, gitKind, projects: fixture.projects,
      checks: { commandsFor: () => [] }, chains: { stepOf: () => (options.step ? { step: options.step, chainId: "c", round: 1 } : null), quoteRefusal: () => null, submissionTaken: () => undefined },
      delegations: { live: () => fixture.runs.get(run.id), submit: (_thread: string, _bot: string, result: Record<string, unknown>) => { submitted.push(result); return { ok: true, value: fixture.runs.get(run.id) }; } },
    };
    const handle = createDelegateInternal({ spine: () => spine } as never);
    const caller = { threadId: run.threadId!, depth: 9, openedThreads: 0, delegatedRunId: run.id };
    const call = (body: unknown) => handle("POST", DELEGATED_RESULT_PATH, async () => body, caller, { id: "bot-verifier" } as BotRecord);
    return { ...fixture, submitted, call };
  }
  const approve = { status: "done", summary: "fine", verdict: "approve", findings: [] };

  it("submit_result says a checkout from before the manifest needs a new review", async () => {
    const { call, hdb, review } = await submitting();
    hdb.db.prepare("UPDATE workspaces SET review_manifest_sha256 = NULL WHERE id = ?").run(review.id);
    expect(await call({ status: "done", summary: "fine" })).toMatchObject({ status: 409, body: { error: expect.stringContaining("this checkout predates the manifest; ask for a new review") } });
  });

  it("refuses a done while HEAD is moved, takes a partial there, and takes the done once HEAD is back", async () => {
    const { call, submitted, reviewPath, sha } = await submitting();
    worktreeGit(reviewPath, "commit", "-q", "--allow-empty", "-m", "moved");
    expect(await call({ status: "done", summary: "looks fine" })).toMatchObject({ status: 409, body: { error: expect.stringContaining(`git checkout --detach ${sha}`) } });
    expect(submitted).toEqual([]);
    expect(await call({ status: "partial", summary: "could not finish" })).toMatchObject({ status: 200 });
    worktreeGit(reviewPath, "checkout", "-q", "--detach", sha);
    expect(await call({ status: "done", summary: "looks fine" })).toMatchObject({ status: 200 });
    expect(submitted).toHaveLength(2);
    expect(submitted[1]).not.toHaveProperty("checkoutChanged");
  });

  it("refuses an approve over a changed tracked file or a new untracked one, each named, and takes it once both are gone; an ignored file does not count", async () => {
    const { call, submitted, reviewPath, sha } = await submitting({ step: "review" });
    const written = writeNextTo(reviewPath);
    writeFileSync(join(reviewPath, "sum.js"), "changed by a test run\n");
    mkdirSync(join(reviewPath, ".cache"));
    writeFileSync(join(reviewPath, ".cache", "ignored"), "a cache the repository ignores\n");
    expect(await call(approve)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/tracked files differ from it: sum\.js; new untracked files are there: _tmp_\d+_probe\./) } });
    worktreeGit(reviewPath, "checkout", sha, "--", ".");
    expect(await call(approve)).toMatchObject({ status: 409, body: { error: expect.stringContaining(`new untracked files are there: ${written}`) } });
    rmSync(join(reviewPath, written));
    expect(await call(approve)).toMatchObject({ status: 200 });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).not.toHaveProperty("checkoutChanged");
  });

  it("takes a changes verdict over changed tracked files, naming them", async () => {
    const { call, submitted, reviewPath } = await submitting({ step: "review" });
    writeFileSync(join(reviewPath, "sum.js"), "changed by a test run\n");
    const changes = { status: "done", summary: "broken", verdict: "changes", findings: [{ severity: "blocking", text: "sum is wrong", evidence: "sum.js:1", breaks: BREAKS_NONE }] };
    expect(await call(changes)).toMatchObject({ status: 200 });
    expect(submitted).toEqual([expect.objectContaining({ checkoutChanged: ["sum.js"] })]);
  });

  it("a check that cannot be read holds only done: partial and failed are taken", async () => {
    const unreadable = () => Promise.reject(new Error("git is gone"));
    const { call, submitted } = await submitting({ reviewCheck: unreadable });
    expect(await call({ status: "done", summary: "fine" })).toMatchObject({ status: 500, body: { error: expect.stringContaining("so \"done\" is not taken yet") } });
    expect(await call({ status: "partial", summary: "half" })).toMatchObject({ status: 200 });
    expect(await call({ status: "failed", summary: "no" })).toMatchObject({ status: 200 });
    expect(submitted.map((result) => result.status)).toEqual(["partial", "failed"]);
  });

  it("the chain report names the files a review run changed, and the brief says what is true", () => {
    const chain = { id: "w", workRunId: "w", anchorRunId: "w", state: "passed", risk: "normal", round: 1, rounds: 2, endReason: null, sampled: false, groupId: null } as unknown as ReviewChain;
    const review = { id: "r1", status: "succeeded", result: { status: "done", summary: "ok", artifacts: [], openQuestions: [], proposedSplit: [], checkoutChanged: ["_tmp_1_probe"] } } as unknown as Run;
    const steps = [{ runId: "r1", chainId: "w", step: "review", round: 1, reviewedRunId: "w", verdict: "approve", diversity: null }] as ChainStepRow[];
    expect(chainReport(chain, { get: (id) => (id === "r1" ? review : null), independentlyReviewed: () => false, changedChecks: () => null }, steps, [])).toContain("review run r1 changed files in its throwaway checkout (discarded, never in the reviewed work): _tmp_1_probe");
    const rules = checkoutRules("a".repeat(40));
    expect(rules).toContain("a clone of its own");
    expect(rules).not.toMatch(/read-only/);
  });
});

// ── On the routing spine ───────────────────────────────────────────────

const ACCOUNTS = [{ instanceId: "acct-a", vendor: "vendor-a" }, { instanceId: "acct-b", vendor: "vendor-b" }];
const engines: SelectableInstance[] = ACCOUNTS.map(({ instanceId, vendor }) => ({
  instanceId, driverKind: `${instanceId}-driver`, snapshot: { state: "available", authenticated: true, billing: "subscription" },
  models: { default: "model-x", options: [{ id: "model-x", label: "model-x", vendor }] },
}));
const world = (spine: RoutingSpine): RouterWorld => ({ pool: spine.pool.list(engines),
  engines: engines.map((engine) => ({ ...engineCapability(engine, null), perCallEnforcement: true, approvalModes: ["ask", "auto"] as EngineCapability["approvalModes"] })),
  models: () => null, quota: spine.headroom, now: Date.now() });

async function spineWithReview() {
  const spine = startRoutingSpine({ dataDir: temp("omb-a4-spine-"), appVersion: "1.2.3", workspaceRoot: temp("omb-a4-root-") });
  spine.pool.sync(engines);
  saveLevels(spine.pool, engines, { normal: ACCOUNTS.map(({ instanceId }) => [instanceId, "model-x"] as const) });
  const repo = fixtureRepo({ setup: null });
  const project = await spine.projects.register({ name: "fixture", components: [{ componentId: "app", path: repo, gitDirName: ".pgit", defaultBranch: "main", commitIdentity: OWNER }] });
  const sha = mainGit(repo, "rev-parse", "HEAD").trim();
  const review = await spine.gitKind.createReview({ projectId: project.id, componentId: "app", sha });
  const roles = spine.roles.list({ chiefBotIds: [] });
  const role = roles.find((found) => found.roleId === "builder")!;
  const open = (threadId: string) => {
    const decided = decide(world(spine), { role, pick: { instanceId: "acct-a", model: "model-x", variant: "" }, reason: "the test's pick", requestedBy: { kind: "lead", botId: "lead" } });
    if (!decided.ok) throw new Error(decided.error);
    const decision = spine.routeDecisions.record(decided.decision);
    const run = spine.delegations.open({ botId: "worker", audience: ["owner"], roleId: "builder", threadId, requested: { instanceId: "acct-a", model: "model-x" }, selectionSource: "lead",
      routeDecisionId: decision.id, request: { toBotId: "worker", role: "builder", title: "Review", brief: { goal: "Check it.", doneCheck: "a verdict" } },
      requester: { botId: "lead", threadId: "lead-thread" }, workspaceId: review.id });
    spine.delegations.starting(threadId);
    return run;
  };
  return { spine, review, path: spine.gitKind.pathOf(review.id), roles, open };
}

describe("review checkouts on the routing spine (A4)", () => {
  it("a rerouted run's retry keeps the checkout (commitReroute writes the failure and the retry together)", async () => {
    const { spine, review, path, roles, open } = await spineWithReview();
    const run = open("thread-1");
    noteTurnError({ instanceId: "acct-a", threadId: "thread-1", message: "You've hit your usage limit for this session.", resetsAt: Date.now() + 3 * 3_600_000 });
    expect(settleDelegatedRun("thread-1", { ok: false, reply: "", failure: "Delegated turn did not finish" })?.recovery).toEqual({ kind: "reroute", runId: run.id });
    const planned = spine.delegations.planReroute(run.id, world(spine), roles);
    if (!planned.ok) throw new Error("no reroute");
    const next = spine.delegations.commitReroute(planned.plan, "thread-2", true, () => "");
    await pause(50);
    expect(spine.runs.get(run.id)?.status).toBe("failed");
    expect(next.run.workspaceId).toBe(review.id);
    expect(spine.workspaces.get(review.id)?.state).toBe("ready");
    expect(existsSync(path)).toBe(true);
  });

  it("a run that ended goes once its engine process exits, not on the status change", async () => {
    const { spine, review, path, open } = await spineWithReview();
    const run = open("thread-p");
    expect(spine.runs.get(run.id)?.status).toBe("running");
    const child = spawnCli(process.execPath, ["-e", "setTimeout(() => {}, 400)"], { cwd: path, env: childEnv({ pass: DIRECT }), stdio: ["pipe", "pipe", "pipe"] }, { threadId: "thread-p" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    expect(spine.processes.liveForRun(run.id)).toHaveLength(1);
    spine.runs.transition(run.id, "cancelled");
    await pause(50);
    expect(existsSync(path)).toBe(true);
    expect(spine.workspaces.get(review.id)?.state).toBe("ready");
    await exited;
    await until(() => spine.workspaces.get(review.id)?.state === "removed");
    expect(existsSync(path)).toBe(false);
  });

  it("a process started inside the checkout with no thread tag keeps it until it exits (any driver)", async () => {
    const { spine, review, path, open } = await spineWithReview();
    const run = open("thread-u");
    const child = spawnCli(process.execPath, ["-e", "setTimeout(() => {}, 400)"], { cwd: join(path, "."), env: childEnv({ pass: DIRECT }), stdio: ["pipe", "pipe", "pipe"] });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    expect(spine.processes.liveForRun(run.id)).toHaveLength(0);
    expect(spine.processes.liveUnder(path)).toHaveLength(1);
    spine.runs.transition(run.id, "cancelled");
    await pause(50);
    await expect(spine.gitKind.remove(review.id)).rejects.toThrow(/still in use: process \d+ was started there/);
    expect(existsSync(path)).toBe(true);
    await exited;
    await until(() => spine.workspaces.get(review.id)?.state === "removed");
    expect(existsSync(path)).toBe(false);
  });
});
