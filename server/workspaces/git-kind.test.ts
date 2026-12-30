// P2-19 acceptance tests: the git workspace kind on fixture repositories in
// temporary folders. Each fixture keeps git in `.pgit` the way the owner's
// clones do (rnd/spikes/SP-6-workspaces.md). Fixture commits carry a fixture
// identity with `-c`; nothing here commits with the machine's global
// identity, and nothing is pushed anywhere (a dry run to a local bare
// repository at most).
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import { childEnv, DIRECT } from "../child-env.ts";
import type { Hdb } from "../hdb/open.ts";
import { plantSecrets } from "../testing/planted-env.ts";
import { fixtureRepo, mainGit, OWNER, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { loginShellLaunch } from "./checks.ts";
import { checkPushRefspecs, gitEnv, identityEnv, runGit } from "./git.ts";
import { createGitKind, GIT_WORKTREE_KIND, setupCommand, type GitKind } from "./git-kind.ts";
import { createOwnerSetup } from "./owner-setup.ts";

const opened: Hdb[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

const setUp = (options: Parameters<typeof workspaceFixture>[1] = {}) => workspaceFixture(opened, options);

describe("git workspace kind (P2-19)", () => {
  it("creates a slice workspace on a new branch at the base commit in a .pgit repo, and leaves the main checkout untouched", async () => {
    const { repo, projectId, gitKind, root } = await setUp();
    const configBefore = readFileSync(join(repo, ".pgit", "config"), "utf8");
    const base = mainGit(repo, "rev-parse", "main").trim();
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/p2-99-fixture", sliceKey: "p2-99" });

    expect(workspace).toMatchObject({ kind: GIT_WORKTREE_KIND, state: "ready", branch: "v2/p2-99-fixture", baseRef: "main", baseSha: base, headSha: base, pathRel: `${projectId}/${workspace.id}` });
    const path = gitKind.pathOf(workspace.id);
    expect(path).toBe(join(root, projectId, workspace.id));
    // Plain git (what an engine runs) finds the worktree from inside it.
    const inside = (...args: string[]) => execFileSync("git", args, { cwd: path, env: gitKind.processEnv(workspace.id, childEnv({ pass: DIRECT })), encoding: "utf8" }).trim();
    expect(inside("rev-parse", "--abbrev-ref", "HEAD")).toBe("v2/p2-99-fixture");
    expect(inside("rev-parse", "HEAD")).toBe(base);
    // Setup ran from hattera.workspace.json; .env came from .worktreeinclude; other ignored files did not.
    expect(readFileSync(join(path, "setup-ran"), "utf8")).toBe("ok");
    expect(readFileSync(join(path, ".env"), "utf8")).toBe("TOKEN=fixture\n");
    expect(existsSync(join(path, ".cache"))).toBe(false);

    // An engine's commit carries the component's identity, not the global one.
    writeFileSync(join(path, "work.txt"), "slice work\n");
    inside("add", "work.txt");
    inside("commit", "-q", "-m", "slice work");
    expect(inside("log", "-1", "--format=%an <%ae>|%cn <%ce>")).toBe(`${OWNER.name} <${OWNER.email}>|${OWNER.name} <${OWNER.email}>`);

    // The main checkout: still on main at the base, clean, config unchanged.
    expect(mainGit(repo, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
    expect(mainGit(repo, "rev-parse", "HEAD").trim()).toBe(base);
    expect(mainGit(repo, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(repo, ".pgit", "config"), "utf8")).toBe(configBefore);
    expect(existsSync(join(repo, "work.txt"))).toBe(false);
  });

  it("status names every path no commit records, both sides of a rename whole", async () => {
    const { projectId, gitKind } = await setUp();
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/status" });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: gitKind.pathOf(workspace.id), env: gitKind.processEnv(workspace.id, childEnv({ pass: DIRECT })), encoding: "utf8" });
    writeFileSync(join(gitKind.pathOf(workspace.id), "before.txt"), "the same words\n");
    git("add", "-A");
    git("commit", "-q", "-m", "before");
    expect(await gitKind.status(workspace.id)).toEqual({ paths: [], merging: false });
    git("mv", "before.txt", "after.txt");
    expect((await gitKind.status(workspace.id)).paths.sort()).toEqual(["after.txt", "before.txt"]);
  });

  describe("what git status can be told to hide", () => {
    async function copy(files: Record<string, string>, options: Parameters<typeof setUp>[0] = {}) {
      const fixture = await setUp(options);
      const workspace = await fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "slice", branch: "v2/hidden" });
      const path = fixture.gitKind.pathOf(workspace.id);
      const git = (...args: string[]) => execFileSync("git", args, { cwd: path, env: fixture.gitKind.processEnv(workspace.id, childEnv({ pass: DIRECT })), encoding: "utf8" });
      const write = (name: string, text: string) => { mkdirSync(dirname(join(path, name)), { recursive: true }); writeFileSync(join(path, name), text); };
      for (const [name, text] of Object.entries(files)) write(name, text);
      git("add", "-A");
      git("commit", "-q", "-m", "files");
      return { ...fixture, workspaceId: workspace.id, path, git, write, uncommitted: () => held(fixture.gitKind, workspace.id), status: () => fixture.gitKind.status(workspace.id) };
    }
    const clean = { tracked: [], untracked: [], merging: false };
    /** What the work copy holds, its head checked against git's own. */
    async function held(gitKind: GitKind, workspaceId: string) {
      const { head, ...rest } = await gitKind.uncommitted(workspaceId);
      expect(head).toBe(await gitKind.head(workspaceId));
      return rest;
    }

    it.each(["--skip-worktree", "--assume-unchanged"])("a tracked file flagged %s is reported once its content or its presence differs, and the flag stays", async (flag) => {
      const { path, git, write, uncommitted, status } = await copy({ "a.txt": "one\n", "b.txt": "one\n" });
      git("update-index", flag, "a.txt", "b.txt");
      expect(await uncommitted()).toEqual(clean);
      write("a.txt", "two\n");
      expect(git("status", "--porcelain")).toBe("");
      expect(await uncommitted()).toEqual({ ...clean, tracked: ["a.txt"] });
      expect(await status()).toEqual({ paths: ["a.txt"], merging: false });
      const flags = git("ls-files", "-v");
      rmSync(join(path, "b.txt"));
      expect((await uncommitted()).tracked).toEqual(["a.txt", "b.txt"]);
      expect(git("ls-files", "-v")).toBe(flags);
    });

    it("a file a sparse checkout leaves out is not reported; one edited there is", async () => {
      const { path, git, write, uncommitted } = await copy({ "in/a.txt": "one\n", "out/b.txt": "one\n" });
      git("sparse-checkout", "set", "in");
      expect(existsSync(join(path, "out"))).toBe(false);
      expect(git("ls-files", "-v")).toContain("S out/b.txt");
      expect(await uncommitted()).toEqual(clean);
      write("out/b.txt", "two\n");
      expect((await uncommitted()).tracked).toEqual(["out/b.txt"]);
    });

    it("an untracked file only info/exclude, a local core.excludesFile or its own .gitignore hides is reported; one a .gitignore ignores is not", async () => {
      const { git, write, uncommitted } = await copy({ ".gitignore": "setup-ran\n.env\n*.log\n" });
      write("noise.log", "x\n");
      expect(await uncommitted()).toEqual(clean);
      writeFileSync(git("rev-parse", "--path-format=absolute", "--git-path", "info/exclude").trim(), "excluded.txt\n");
      write("excluded.txt", "x\n");
      const excludes = join(temp("omb-excludes-"), "ignore");
      writeFileSync(excludes, "personal.txt\n");
      git("config", "core.excludesFile", excludes);
      write("personal.txt", "x\n");
      write("tool/.gitignore", "*\n");
      write("tool/work.txt", "x\n");
      expect(git("status", "--porcelain")).toBe("");
      expect(await uncommitted()).toEqual({ ...clean, untracked: ["excluded.txt", "personal.txt", "tool/.gitignore"] });
    });

    it("a file the owner's global excludes ignore is no change: the file their global config names, else git's default one", async () => {
      const { git, write, uncommitted } = await copy({ "a.txt": "one\n" });
      const home = temp("omb-home-");
      vi.stubEnv("HOME", home);
      vi.stubEnv("XDG_CONFIG_HOME", undefined);
      write("machine.file", "x\n");
      expect((await uncommitted()).untracked).toEqual(["machine.file"]);
      mkdirSync(join(home, ".config", "git"), { recursive: true });
      writeFileSync(join(home, ".config", "git", "ignore"), "machine.file\n");
      expect(await uncommitted()).toEqual(clean);
      writeFileSync(join(home, "mine"), "other.file\n");
      writeFileSync(join(home, ".gitconfig"), "[core]\n\texcludesFile = ~/mine\n");
      write("other.file", "x\n");
      expect((await uncommitted()).untracked).toEqual(["machine.file"]);
      // The work copy's own setting names another file: it changes nothing.
      git("config", "core.excludesFile", join(home, ".config", "git", "ignore"));
      expect((await uncommitted()).untracked).toEqual(["machine.file"]);
    });

    it("both global config files count, as they do for git: ~/.gitconfig over ~/.config/git/config", async () => {
      const { git, write, uncommitted } = await copy({ "a.txt": "one\n" });
      const home = temp("omb-home-");
      vi.stubEnv("HOME", home);
      vi.stubEnv("XDG_CONFIG_HOME", undefined);
      mkdirSync(join(home, ".config", "git"), { recursive: true });
      writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = x\n");
      writeFileSync(join(home, ".config", "git", "config"), "[core]\n\texcludesFile = ~/second\n");
      writeFileSync(join(home, "second"), "second.file\n");
      writeFileSync(join(home, "first"), "first.file\n");
      write("second.file", "x\n");
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: git("rev-parse", "--show-toplevel").trim(), env: gitEnv(), encoding: "utf8" })).toBe("");
      expect(await uncommitted()).toEqual(clean);
      writeFileSync(join(home, ".gitconfig"), "[core]\n\texcludesFile = ~/first\n");
      write("first.file", "x\n");
      expect((await uncommitted()).untracked).toEqual(["second.file"]);
    });

    it("a changed submodule is reported, whatever the config says to ignore", async () => {
      const library = fixtureRepo({ setup: null });
      const { path, git, uncommitted } = await copy({ "a.txt": "one\n" });
      git("-c", "protocol.file.allow=always", "submodule", "add", "-q", join(library, ".pgit"), "lib");
      git("commit", "-q", "-m", "a submodule");
      expect(await uncommitted()).toEqual(clean);
      git("config", "submodule.lib.ignore", "all");
      git("config", "diff.ignoreSubmodules", "all");
      worktreeGit(join(path, "lib"), "commit", "-q", "--allow-empty", "-m", "moved");
      expect(git("status", "--porcelain")).toBe("");
      expect(await uncommitted()).toEqual({ ...clean, tracked: ["lib"] });
    });

    it("a wholly untracked folder is one entry, however much it holds; loose files past the limit are refused by where they are", async () => {
      const { write, uncommitted } = await copy({ "src/a.txt": "one\n" }, { untrackedOutputBytes: 400 });
      for (let n = 0; n < 60; n += 1) write(`packages/file-${n}.txt`, "x\n");
      expect((await uncommitted()).untracked).toEqual(["packages/"]);
      for (let n = 0; n < 60; n += 1) write(`src/loose-${n}.txt`, "x\n");
      await expect(uncommitted()).rejects.toThrow(/too many untracked files to list\. Of the first \d+, most are in: src\/ \(\d+\).*Remove them, or ignore their folder in a committed \.gitignore/);
    });

    it("remove keeps a work copy with a hidden edit, and the edit", async () => {
      const { path, git, write, gitKind, workspaceId } = await copy({ "a.txt": "one\n" });
      git("update-index", "--skip-worktree", "a.txt");
      write("a.txt", "two\n");
      expect(await gitKind.remove(workspaceId, { keepBranch: true })).toMatchObject({ state: "kept", stateReason: "uncommitted changes" });
      expect(readFileSync(join(path, "a.txt"), "utf8")).toBe("two\n");
    });

    it("a file Hattera brought by .worktreeinclude is no change, though only the owner's info/exclude ignores it", async () => {
      const { repo, gitKind, projectId } = await setUp();
      writeFileSync(join(repo, ".worktreeinclude"), "local.env\n");
      appendFileSync(join(repo, ".pgit", "info", "exclude"), "local.env\n");
      writeFileSync(join(repo, "local.env"), "x\n");
      const next = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/brought" });
      expect(existsSync(join(gitKind.pathOf(next.id), "local.env"))).toBe(true);
      expect(await held(gitKind, next.id)).toEqual(clean);
      // In a folder of its own too; another file beside it is a change.
      writeFileSync(join(repo, ".worktreeinclude"), "own/local.env\n");
      appendFileSync(join(repo, ".pgit", "info", "exclude"), "own/local.env\n");
      mkdirSync(join(repo, "own"));
      writeFileSync(join(repo, "own", "local.env"), "x\n");
      const last = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/brought-2" });
      expect(await held(gitKind, last.id)).toEqual(clean);
      writeFileSync(join(gitKind.pathOf(last.id), "own", "mine.txt"), "x\n");
      expect((await held(gitKind, last.id)).untracked).toEqual(["own/"]);
    });
  });

  it("refuses a writer workspace, and a process environment, when the component has no commit identity", async () => {
    const { projectId, gitKind, projects, workspaces } = await setUp({ identity: null });
    await expect(gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/no-identity" })).rejects.toThrow(/needs a commit identity.*never falls back to the global git identity/);
    expect(workspaces.list()).toEqual([]);
    // An identity added later lets it through; taking it away again refuses the engine environment.
    await projects.editComponent(projectId, "app", { commitIdentity: OWNER });
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/with-identity" });
    await projects.editComponent(projectId, "app", { commitIdentity: null });
    expect(() => gitKind.processEnv(workspace.id, childEnv({ pass: DIRECT }))).toThrow(/needs a commit identity/);
  });

  it("writes run refs at lease take and release, on no branch, and no push can send them", async () => {
    const { repo, projectId, gitKind, runs, leases, refFailures } = await setUp();
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/p2-99-refs" });
    const path = gitKind.pathOf(workspace.id);
    const run = runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", roleId: "builder", workspaceId: workspace.id });
    expect(leases.begin(run.id)).toEqual({ granted: true });
    await new Promise((done) => setTimeout(done, 0));
    await gitKind.settled(workspace.id);
    writeFileSync(join(path, "untracked.txt"), "made by the run\n");
    runs.transition(run.id, "running");
    runs.transition(run.id, "succeeded", { result: { ok: true } });
    await new Promise((done) => setTimeout(done, 0));
    await gitKind.settled(workspace.id);
    expect(refFailures).toEqual([]);

    const start = mainGit(repo, "rev-parse", `refs/hattera/runs/${run.id}/start`).trim();
    const end = mainGit(repo, "rev-parse", `refs/hattera/runs/${run.id}/end`).trim();
    expect(start).not.toBe(end);
    // The end ref holds the untracked file; the worktree's index still does not.
    expect(mainGit(repo, "show", `${end}:untracked.txt`)).toBe("made by the run\n");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: path, env: gitEnv(), encoding: "utf8" })).toBe("?? untracked.txt\n");
    // On no branch, and authored by the component's identity.
    expect(mainGit(repo, "for-each-ref", "--contains", end, "refs/heads")).toBe("");
    expect(mainGit(repo, "log", "-1", "--format=%ae", end).trim()).toBe(OWNER.email);
    // The start ref is written once.
    expect(await gitKind.markRun(workspace.id, run.id, "start")).toBe(start);

    // Pushes: a mirror and any refspec touching refs/hattera are refused
    // before git runs; a named branch push leaves the run refs behind.
    const gitDir = join(repo, ".pgit");
    const bare = temp("omb-gitkind-bare-");
    execFileSync("git", ["init", "-q", "--bare", bare], { env: gitEnv() });
    await expect(runGit(gitDir, ["push", "--dry-run", "--mirror", bare])).rejects.toThrow(/never forces, hard-resets or mirrors/);
    expect(() => checkPushRefspecs([`refs/hattera/runs/${run.id}/end`])).toThrow(/refs\/hattera/);
    expect(() => checkPushRefspecs(["refs/*:refs/*"])).toThrow(/whole ref namespace/);
    expect(() => checkPushRefspecs(["+v2/p2-99-refs"])).toThrow(/refused/);
    expect(() => checkPushRefspecs([])).toThrow(/names its branches/);
    const pushed = await runGit(gitDir, ["push", "--dry-run", "--porcelain", bare, "v2/p2-99-refs"]);
    expect(pushed).toContain("refs/heads/v2/p2-99-refs");
    expect(pushed).not.toContain("refs/hattera");
  });

  it("diff lists a binary file and a new untracked file against the merge base, without touching the worktree's index", async () => {
    const { projectId, gitKind } = await setUp();
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/p2-99-diff" });
    const path = gitKind.pathOf(workspace.id);
    writeFileSync(join(path, "README.md"), "fixture\nchanged\n");
    writeFileSync(join(path, "new.txt"), "one\ntwo\n");
    writeFileSync(join(path, "image.bin"), Buffer.from([0, 1, 2, 0, 255, 0, 3]));
    const diff = await gitKind.diff(workspace.id, { hunks: true, maxHunkBytes: 40 });
    expect(diff.mergeBase).toBe(workspace.baseSha);
    expect(diff.files).toEqual([
      { path: "README.md", status: "M", added: 1, removed: 0, binary: false },
      { path: "image.bin", status: "A", added: null, removed: null, binary: true },
      { path: "new.txt", status: "A", added: 2, removed: 0, binary: false },
    ]);
    expect(diff.totals).toEqual({ files: 3, added: 3, removed: 0 });
    expect(diff.hunks?.truncated).toBe(true);
    expect(Buffer.byteLength(diff.hunks!.text)).toBeLessThanOrEqual(40);
    // The worktree's own index is unchanged: the new files are still untracked.
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: path, env: gitEnv(), encoding: "utf8" }).split("\n").filter(Boolean).sort())
      .toEqual([" M README.md", "?? image.bin", "?? new.txt"]);
  });

  it("diff leaves out lines whose ending alone changed when asked, and names their files", async () => {
    const { projectId, gitKind } = await setUp();
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/p2-99-endings" });
    const path = gitKind.pathOf(workspace.id);
    // As the bytes are: Git for Windows would convert the endings itself.
    writeFileSync(join(path, ".gitattributes"), "README.md -text\nnew.txt -text\n");
    writeFileSync(join(path, "README.md"), "fixture\r\n");
    writeFileSync(join(path, "new.txt"), "one\r\n");
    const whole = await gitKind.diff(workspace.id, { hunks: true });
    expect(whole.files.map((file) => file.path)).toEqual([".gitattributes", "README.md", "new.txt"]);
    expect(whole).not.toHaveProperty("lineEndings");
    const read = await gitKind.diff(workspace.id, { hunks: true, leaveOutLineEndings: true });
    expect(read.files.map((file) => file.path)).toEqual([".gitattributes", "new.txt"]);
    expect(read.totals).toEqual({ files: 2, added: 3, removed: 0 });
    expect(read.lineEndings).toEqual(["README.md"]);
    expect(read.hunks!.text).not.toContain("fixture");
  });

  it("remove keeps a dirty workspace and an unmerged branch with the reason, and removes a clean merged one after an archive ref", async () => {
    const { repo, projectId, gitKind, workspaces } = await setUp();
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/p2-99-remove" });
    const path = gitKind.pathOf(workspace.id);
    const inside = (...args: string[]) => execFileSync("git", args, { cwd: path, env: gitKind.processEnv(workspace.id, childEnv({ pass: DIRECT })), encoding: "utf8" });

    writeFileSync(join(path, "draft.txt"), "not committed\n");
    expect(await gitKind.remove(workspace.id)).toMatchObject({ state: "kept", stateReason: "uncommitted changes" });
    // A work copy git cannot read is no dirty one: the error is said, and
    // the workspace stays as it was, folder and all.
    const index = worktreeGit(path, "rev-parse", "--git-path", "index").trim();
    const good = readFileSync(index);
    writeFileSync(index, "not an index");
    const before = workspaces.get(workspace.id);
    await expect(gitKind.remove(workspace.id)).rejects.toThrow(/index file/);
    expect(workspaces.get(workspace.id)).toEqual(before);
    expect(existsSync(path)).toBe(true);
    writeFileSync(index, good);
    inside("add", "draft.txt");
    inside("commit", "-q", "-m", "draft");
    expect(await gitKind.remove(workspace.id)).toMatchObject({ state: "kept", stateReason: expect.stringMatching(/^unmerged: 1 commit\(s\) on v2\/p2-99-remove are not on main/) });
    expect(existsSync(path)).toBe(true);

    mainGit(repo, "merge", "-q", "--ff-only", "v2/p2-99-remove");
    const head = mainGit(repo, "rev-parse", "v2/p2-99-remove").trim();
    expect(await gitKind.remove(workspace.id)).toMatchObject({ state: "removed" });
    expect(existsSync(path)).toBe(false);
    expect(mainGit(repo, "rev-parse", `refs/hattera/archive/${workspace.id}`).trim()).toBe(head);
    expect(mainGit(repo, "branch", "--list", "v2/p2-99-remove")).toBe("");
    expect(workspaces.get(workspace.id)?.state).toBe("removed");
  });

  it.skipIf(process.platform === "win32")("starts a setup as a check starts: with none of this process's keys, and the tools of the owner's login shell", async () => {
    // A tool only this account's profile puts on PATH.
    const home = temp("omb-setup-home-");
    const tools = join(home, "tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "only-the-profile-knows"), '#!/bin/sh\n/usr/bin/env > printed-env\necho "$PWD" > ran-in\n', { mode: 0o755 });
    writeFileSync(join(home, ".profile"), `PATH=${JSON.stringify(tools)}:$PATH\nexport PATH\n`);
    const account = { username: "owner", homedir: home, shell: "/bin/sh" };
    const planted = plantSecrets();
    try {
      const { projectId, gitKind } = await setUp({ setup: ["only-the-profile-knows"], ownerSetup: createOwnerSetup({ env: () => childEnv({ account }), launch: loginShellLaunch("/bin/sh") }) });
      const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/p2-99-env" });
      expect(workspace).toMatchObject({ state: "ready" });
      const printed = readFileSync(join(gitKind.pathOf(workspace.id), "printed-env"), "utf8");
      expect(planted.names).toEqual(expect.arrayContaining(["XAI_API_KEY", "OMB_ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "SSH_AUTH_SOCK"]));
      expect(planted.leaked(printed)).toEqual([]);
      // What it does get: the owner's HOME and PATH, and the commit identity.
      expect(printed).toContain(`HOME=${home}\n`);
      expect(printed).toContain(`GIT_CONFIG_VALUE_1=${OWNER.email}\n`);
    } finally {
      planted.restore();
    }
  });

  it("refuses a setup rather than run it another way when Hattera was started without one", async () => {
    const { projectId, projects, workspaces, root, manifestDir } = await setUp();
    const gitKind = createGitKind({ projects, workspaces, root, manifestDir, instanceId: "none", hooksFolder: temp("omb-hooks-"), ownGitFolder: temp("omb-own-"), sandboxedSetup: null, ownerSetup: null });
    expect(await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/p2-99-none" })).toMatchObject({ state: "setup-failed", stateReason: expect.stringMatching(/without a way to run the setup/) });
  });

  it("marks a workspace whose setup fails as setup-failed, with git's or the command's reason", async () => {
    const { projectId, gitKind } = await setUp({ setup: [process.execPath, "-e", "process.stderr.write('no toolchain'); process.exit(3)"] });
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/p2-99-setup" });
    expect(workspace).toMatchObject({ state: "setup-failed", stateReason: expect.stringMatching(/no toolchain/) });
    expect(() => setupCommand(JSON.stringify({ setup: { default: "pnpm install && rm -rf /" } }), "darwin")).toThrow(/shell string is not run/);
    expect(setupCommand(JSON.stringify({ setup: { darwin: ["a"], default: ["b"] } }), "darwin")).toEqual(["a"]);
    expect(setupCommand(JSON.stringify({ setup: { darwin: ["a"], default: ["b"] } }), "linux")).toEqual(["b"]);
  });

  it("refuses a branch that exists and a purpose that is not made here yet", async () => {
    const { repo, projectId, gitKind } = await setUp();
    mainGit(repo, "branch", "v2/taken");
    await expect(gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/taken" })).rejects.toThrow(/already exists/);
    await expect(gitKind.create({ projectId, componentId: "app", purpose: "review" as "slice", branch: "v2/review" })).rejects.toThrow(/made with createReview or integration/);
  });

  it("identityEnv drops git variables Hattera started with and outranks every config file", () => {
    const env = identityEnv(OWNER, { PATH: "/bin", GIT_DIR: "/elsewhere", GIT_AUTHOR_EMAIL: "work@example.invalid", GIT_CONFIG_COUNT: "9" });
    expect(env).toEqual({ PATH: "/bin", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: OWNER.name, GIT_CONFIG_KEY_1: "user.email", GIT_CONFIG_VALUE_1: OWNER.email });
    expect(() => identityEnv(null, {})).toThrow(/never falls back/);
    expect(() => identityEnv({ name: " ", email: "x@example.invalid" }, {})).toThrow(/needs a commit identity/);
  });

  it("refuses forced, hard and destructive git calls at the runner", async () => {
    const gitDir = join(fixtureRepo({ setup: null }), ".pgit");
    for (const args of [["worktree", "remove", "--force", "x"], ["worktree", "remove", "-f", "x"], ["reset", "--hard"], ["branch", "-D", "x"], ["push", "--force", "origin", "main"], ["clean", "-f"]]) {
      await expect(runGit(gitDir, args)).rejects.toThrow(/refused/);
    }
  });

  it("static: no workspace module passes --force, -D or reset --hard to git, or runs a shell", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const sources = readdirSync(here).filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"));
    expect(sources).toEqual(expect.arrayContaining(["git.ts", "git-kind.ts"]));
    const offending: string[] = [];
    for (const file of sources) {
      const code = readFileSync(join(here, file), "utf8").split("\n")
        // Comments, and git.ts's own list of what it refuses.
        .filter((line) => !/^\s*(\/\/|\*|\/\*\*)/.test(line) && !line.includes("const REFUSED_OPTIONS"))
        .map((line) => line.replace(/\/\/.*$/, ""));
      code.forEach((line, at) => {
        if (/["'`]--force["'`]|["'`]-D["'`]|--hard|reset\s+--hard|shell:\s*true|execSync|(?<![.\w])exec\(|spawnSync|["'`]sh["'`]|["'`]bash["'`]|cmd\.exe/.test(line)) offending.push(`${file}:${at + 1}: ${line.trim()}`);
      });
    }
    expect(offending).toEqual([]);
  });
});
