// P2-19 acceptance tests: the git workspace kind on fixture repositories in
// temporary folders. Each fixture keeps git in `.pgit` the way the owner's
// clones do (rnd/spikes/SP-6-workspaces.md). Fixture commits carry a fixture
// identity with `-c`; nothing here commits with the machine's global
// identity, and nothing is pushed anywhere (a dry run to a local bare
// repository at most).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createRunStore, runHasEnded, type RunStore } from "../routing/runs.ts";
import type { CommitIdentity } from "../../shared/projects.ts";
import { checkPushRefspecs, gitEnv, identityEnv, runGit } from "./git.ts";
import { createGitKind, gitRunRefs, GIT_WORKTREE_KIND, setupCommand, type GitKind } from "./git-kind.ts";
import { createProjectStore, type ProjectStore } from "./projects.ts";
import { createRunLeases, type RunLeases } from "./run-leases.ts";
import { createWorkspaceStore, type WorkspaceStore } from "./workspaces.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const OWNER: CommitIdentity = { name: "Owner Fixture", email: "owner@example.invalid" };
const FIXTURE = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];

/** Plain git in the main checkout of a `.pgit` fixture. */
const mainGit = (root: string, ...args: string[]) =>
  execFileSync("git", [...FIXTURE, `--git-dir=${join(root, ".pgit")}`, `--work-tree=${root}`, ...args], { cwd: root, env: gitEnv(), encoding: "utf8" });

/** A repository on `main` with git in `.pgit`, a .gitignore, a
 * .worktreeinclude naming `.env`, and a setup file. */
function fixtureRepo(setup: string[] | null = [process.execPath, "-e", "require('fs').writeFileSync('setup-ran', 'ok')"]): string {
  const root = temp("omb-gitkind-repo-");
  const git = (...args: string[]) => execFileSync("git", [...FIXTURE, ...args], { cwd: root, env: gitEnv(), stdio: "pipe" });
  git("init", "-q", "-b", "main");
  writeFileSync(join(root, "README.md"), "fixture\n");
  writeFileSync(join(root, ".gitignore"), ".env\n.cache/\nsetup-ran\n");
  writeFileSync(join(root, ".worktreeinclude"), ".env\n");
  if (setup) writeFileSync(join(root, "hattera.workspace.json"), JSON.stringify({ setup: { default: setup } }));
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  renameSync(join(root, ".git"), join(root, ".pgit"));
  appendFileSync(join(root, ".pgit", "info", "exclude"), ".pgit\n");
  // Ignored files in the main checkout: one listed in .worktreeinclude, one not.
  writeFileSync(join(root, ".env"), "TOKEN=fixture\n");
  mkdirSync(join(root, ".cache"));
  writeFileSync(join(root, ".cache", "big"), "not copied\n");
  return root;
}

async function setUp(options: { identity?: CommitIdentity | null; setup?: string[] | null } = {}) {
  const hdb = openHdb({ dataDir: temp("omb-gitkind-db-"), appVersion: "9.9.9" });
  opened.push(hdb);
  const repo = fixtureRepo(options.setup === undefined ? undefined : options.setup);
  const projects: ProjectStore = createProjectStore(hdb);
  const identity = options.identity === undefined ? OWNER : options.identity;
  const project = await projects.register({ name: "fixture", components: [{ componentId: "app", path: repo, gitDirName: ".pgit", defaultBranch: "main", commitIdentity: identity }] });
  let leases: RunLeases | null = null;
  const runs: RunStore = createRunStore(hdb, Date.now, { ended: (run) => leases?.runEnded(run) });
  const workspaces: WorkspaceStore = createWorkspaceStore(hdb, runHasEnded(runs));
  const root = temp("omb-gitkind-root-");
  const gitKind: GitKind = createGitKind({ projects, workspaces, root });
  const refFailures: string[] = [];
  leases = createRunLeases({ db: hdb.db, runs, workspaces, granted: () => {}, observer: gitRunRefs(workspaces, gitKind, (message) => refFailures.push(message)) });
  return { hdb, repo, projectId: project.id, projects, runs, workspaces, gitKind, leases, root, refFailures };
}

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
    const inside = (...args: string[]) => execFileSync("git", args, { cwd: path, env: gitKind.processEnv(workspace.id), encoding: "utf8" }).trim();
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

  it("refuses a writer workspace, and a process environment, when the component has no commit identity", async () => {
    const { projectId, gitKind, projects, workspaces } = await setUp({ identity: null });
    await expect(gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/no-identity" })).rejects.toThrow(/needs a commit identity.*never falls back to the global git identity/);
    expect(workspaces.list()).toEqual([]);
    // An identity added later lets it through; taking it away again refuses the engine environment.
    await projects.editComponent(projectId, "app", { commitIdentity: OWNER });
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/with-identity" });
    await projects.editComponent(projectId, "app", { commitIdentity: null });
    expect(() => gitKind.processEnv(workspace.id)).toThrow(/needs a commit identity/);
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

  it("remove keeps a dirty workspace and an unmerged branch with the reason, and removes a clean merged one after an archive ref", async () => {
    const { repo, projectId, gitKind, workspaces } = await setUp();
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "v2/p2-99-remove" });
    const path = gitKind.pathOf(workspace.id);
    const inside = (...args: string[]) => execFileSync("git", args, { cwd: path, env: gitKind.processEnv(workspace.id), encoding: "utf8" });

    writeFileSync(join(path, "draft.txt"), "not committed\n");
    expect(await gitKind.remove(workspace.id)).toMatchObject({ state: "kept", stateReason: "uncommitted changes" });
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
    await expect(gitKind.create({ projectId, componentId: "app", purpose: "review" as "slice", branch: "v2/review" })).rejects.toThrow(/P2-20/);
  });

  it("identityEnv drops git variables Hattera started with and outranks every config file", () => {
    const env = identityEnv(OWNER, { PATH: "/bin", GIT_DIR: "/elsewhere", GIT_AUTHOR_EMAIL: "work@example.invalid", GIT_CONFIG_COUNT: "9" });
    expect(env).toEqual({ PATH: "/bin", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: OWNER.name, GIT_CONFIG_KEY_1: "user.email", GIT_CONFIG_VALUE_1: OWNER.email });
    expect(() => identityEnv(null)).toThrow(/never falls back/);
    expect(() => identityEnv({ name: " ", email: "x@example.invalid" })).toThrow(/needs a commit identity/);
  });

  it("refuses forced, hard and destructive git calls at the runner", async () => {
    const gitDir = join(fixtureRepo(null), ".pgit");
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
