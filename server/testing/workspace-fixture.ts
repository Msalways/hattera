// Fixture repositories and wired workspace stores for the workspace tests
// (P2-19, P2-21). Tests only; everything lives in temporary folders. Each
// repository keeps git in `.pgit` the way the owner's clones do
// (rnd/spikes/SP-6-workspaces.md). Fixture commits carry a fixture identity
// with `-c`; nothing commits with the machine's global identity. The only
// "remote" is a local bare repository in a temporary folder.
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { childEnv, DIRECT } from "../child-env.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { createRunStore, runHasEnded, type RunStore } from "../routing/runs.ts";
import type { CommitIdentity, ProjectCommand } from "../../shared/projects.ts";
import { directLaunch } from "../workspaces/checks.ts";
import { COMMITS_AS_MADE, gitEnv as hatteraGitEnv } from "../workspaces/git.ts";
import { createGitKind, gitRunRefs, type GitKind, type GitKindDeps } from "../workspaces/git-kind.ts";
import { createOwnerSetup } from "../workspaces/owner-setup.ts";
import { createProjectStore, type ProjectStore } from "../workspaces/projects.ts";
import { createRunLeases, type RunLeases } from "../workspaces/run-leases.ts";
import { reviewCheckoutUse } from "../workspaces/review-checkouts.ts";
import { createWorkspaceStore, type WorkspaceStore } from "../workspaces/workspaces.ts";

/** The environment of a git a worker or the owner runs: without what Hattera
 * sets for its own calls. */
export function plainGitEnv(): NodeJS.ProcessEnv {
  const env = hatteraGitEnv();
  for (const name of Object.keys(COMMITS_AS_MADE)) delete env[name];
  return env;
}

export const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
export const OWNER: CommitIdentity = { name: "Owner Fixture", email: "owner@example.invalid" };
const FIXTURE = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid"];

/** Plain git in the main checkout of a `.pgit` fixture. */
export const mainGit = (root: string, ...args: string[]) =>
  execFileSync("git", [...FIXTURE, `--git-dir=${join(root, ".pgit")}`, `--work-tree=${root}`, ...args], { cwd: root, env: plainGitEnv(), encoding: "utf8" });

/** Plain git inside a worktree, with the fixture identity. */
export const worktreeGit = (path: string, ...args: string[]) =>
  execFileSync("git", [...FIXTURE, ...args], { cwd: path, env: plainGitEnv(), encoding: "utf8" });

/** A text file git checked out, its line endings as they were committed: with
 * `core.autocrlf` (Git for Windows' default) git writes them as CRLF, and so
 * does Hattera's git, as the user's would. */
export const checkedOutText = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");

/** Makes a worktree's `.git` file name another git folder. The old file goes
 * first: git hides it on Windows, which refuses to open a hidden file anew. */
export function rewritePointer(worktree: string, gitDir: string): void {
  rmSync(join(worktree, ".git"));
  writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
}

/** Changes a file the way a shell command does: another process edits it. */
export const editByCommand = (file: string, from: string, to: string) =>
  execFileSync(process.execPath, ["-e", "const fs = require('fs'); const [file, from, to] = process.argv.slice(1); fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(from, () => to))", file, from, to]);

/** The Hattera instance id fixture review pins carry. */
export const FIXTURE_INSTANCE = "fixture-instance";

export const DEFAULT_SETUP = [process.execPath, "-e", "require('fs').writeFileSync('setup-ran', 'ok')"];

/** A repository on `main` with git in `.pgit`, a .gitignore, a
 * .worktreeinclude naming `.env`, and (unless null) a setup file. With
 * `origin`, a local bare repository holds `main` as origin/main. */
export function fixtureRepo(options: { setup?: string[] | null; origin?: boolean } = {}): string {
  const setup = options.setup === undefined ? DEFAULT_SETUP : options.setup;
  const root = temp("omb-workspace-repo-");
  const git = (...args: string[]) => execFileSync("git", [...FIXTURE, ...args], { cwd: root, env: plainGitEnv(), stdio: "pipe" });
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
  if (options.origin) {
    const bare = temp("omb-workspace-origin-");
    execFileSync("git", ["init", "-q", "--bare", bare], { env: plainGitEnv() });
    mainGit(root, "remote", "add", "origin", bare);
    mainGit(root, "push", "-q", "origin", "main");
  }
  return root;
}

/** A repository made with `git init` and no commit yet: its HEAD branch is
 * unborn. Git stays in `.git` unless `gitDirName` names another folder. */
export function unbornRepo(options: { branch?: string; gitDirName?: string } = {}): string {
  const root = temp("omb-workspace-unborn-");
  execFileSync("git", [...FIXTURE, "init", "-q", "-b", options.branch ?? "master"], { cwd: root, env: plainGitEnv(), stdio: "pipe" });
  writeFileSync(join(root, "README.md"), "not committed yet\n");
  if (options.gitDirName && options.gitDirName !== ".git") renameSync(join(root, ".git"), join(root, options.gitDirName));
  return root;
}

/** Gives the component these commands as gates, as if each had passed a try
 * on the default branch. */
export async function setGates(projects: Pick<ProjectStore, "editComponent" | "recordTries">, projectId: string, componentId: string, commands: ProjectCommand[]): Promise<void> {
  const project = await projects.editComponent(projectId, componentId, { commands });
  projects.recordTries(projectId, componentId, project.components.find((component) => component.componentId === componentId)!, commands.map((command) => ({ command, tried: { outcome: "passed", at: 1, sha: null } })));
}

/** A hattera.db with the fixture registered as a project, and the run,
 * workspace, lease and git kind stores wired as the spine wires them. */
export async function workspaceFixture(opened: Hdb[], options: { identity?: CommitIdentity | null; setup?: string[] | null; origin?: boolean; untrackedOutputBytes?: number; moveAside?: GitKindDeps["moveAside"]; ownerSetup?: GitKindDeps["ownerSetup"]; endProgramsIn?: GitKindDeps["endProgramsIn"] } = {}) {
  const hdb = openHdb({ dataDir: temp("omb-workspace-db-"), appVersion: "9.9.9" });
  opened.push(hdb);
  const repo = fixtureRepo({ ...(options.setup !== undefined ? { setup: options.setup } : {}), ...(options.origin ? { origin: true } : {}) });
  const projects: ProjectStore = createProjectStore(hdb);
  const identity = options.identity === undefined ? OWNER : options.identity;
  const project = await projects.register({ name: "fixture", components: [{ componentId: "app", path: repo, gitDirName: ".pgit", defaultBranch: "main", commitIdentity: identity }] });
  let leases: RunLeases | null = null;
  const runs: RunStore = createRunStore(hdb, Date.now, { ended: (run) => leases?.runEnded(run), turned: (run) => leases?.turned(run) });
  const workspaces: WorkspaceStore = createWorkspaceStore(hdb, runHasEnded(runs));
  const root = temp("omb-workspace-root-");
  // A review checkout is discarded only once no run works there (A4).
  const manifestDir = temp("omb-workspace-manifests-");
  const ownGitFolder = temp("omb-own-git-");
  const gitKind: GitKind = createGitKind({ projects, workspaces, root, reviewInUse: reviewCheckoutUse({ runs }), manifestDir, instanceId: FIXTURE_INSTANCE,
    hooksFolder: temp("omb-workspace-hooks-"), ownGitFolder,
    // Not through this computer's login shell: its owner's profile is not a test's to run.
    sandboxedSetup: null, ownerSetup: options.ownerSetup ?? createOwnerSetup({ env: () => childEnv({ pass: DIRECT }), launch: directLaunch }), ...(options.untrackedOutputBytes !== undefined ? { untrackedOutputBytes: options.untrackedOutputBytes } : {}), ...(options.moveAside ? { moveAside: options.moveAside } : {}), ...(options.endProgramsIn ? { endProgramsIn: options.endProgramsIn } : {}) });
  const refFailures: string[] = [];
  leases = createRunLeases({ db: hdb.db, runs, workspaces, granted: () => {}, observer: gitRunRefs(workspaces, gitKind, (message) => refFailures.push(message)) });
  return { hdb, repo, projectId: project.id, projects, runs, workspaces, gitKind, leases, root, refFailures, manifestDir, ownGitFolder };
}
