// Projects and their components (P2-17), shared by the owner routes and the
// Settings page. A component is one git repository; its path is this
// machine's registry entry, never part of the record.

import type { LeftOutFile } from "./check-state.ts";

export const PROJECT_COMMAND_KINDS = ["build", "test", "lint", "typecheck", "check"] as const;
export type ProjectCommandKind = (typeof PROJECT_COMMAND_KINDS)[number];

/** A command Hattera may run in a component (P2-22 runs them): an argument
 * list, never a shell string, in a folder relative to the component's root
 * (empty for the root). */
export interface ProjectCommand {
  kind: ProjectCommandKind;
  cmd: string[];
  cwdRel: string;
  /** The time limit of the command (P2-22), all its runs together when a
   * long list of changed files is split; 10 minutes when left out. */
  timeoutMs?: number;
}

/** The argument of a check command that stands for the files a change
 * touched: `["pnpm", "vitest", "related", "{changed}", "--run"]`. Hattera
 * fills it from git (server/workspaces/changed-files.ts), one argument per
 * file. At most once in a command, and only as a whole argument. */
export const CHANGED_FILES_ARG = "{changed}";

/** How many commits of the default branch, newest first, a try looks
 * through for one that changed a file for a `{changed}` command. */
export const TRY_COMMIT_LIMIT = 50;

/** How one command ended when the owner tried it on the default branch.
 * `not-clean`: it exited clean, but left changes in the work copy or moved
 * it to another commit; a "done" needs both as they were, so the command
 * would refuse every one. `no-files`: it takes the changed files, and none
 * of the branch's last TRY_COMMIT_LIMIT commits has one for it. `setup-failed`: the work copy's setup failed, so it was not
 * run. */
export const TRY_OUTCOMES = ["passed", "failed", "timed-out", "not-clean", "no-files", "setup-failed"] as const;
export type TryOutcome = (typeof TRY_OUTCOMES)[number];

/** The latest try of a command, kept with it. Never the setup's own words:
 * they may name a folder on this machine, and a record holds no such path
 * (invariant 10). They are in the ComponentTry. */
export interface CommandTry {
  outcome: TryOutcome;
  at: number;
  /** The default branch's commit it ran on; null when there was none. */
  sha: string | null;
  /** With `failed`: the exit code, or null when it could not start. */
  exitCode?: number | null;
}

/** A component's command as Hattera holds it. */
export interface ProjectCommandView extends ProjectCommand {
  /** Hattera runs it before it takes a "done" and after a merge. A new or
   * edited command is a gate once a try passed on the default branch, and a
   * failed try ends it; one saved before tries existed is a gate already. */
  gate: boolean;
  /** Null when it was never tried. */
  lastTry: CommandTry | null;
}

/** What one command did in the latest try, for the project page. */
export interface TriedCommand {
  /** The command itself: with `cmd` and `cwdRel`, what tells it from every
   * other one, as for its gate mark. */
  kind: ProjectCommandKind;
  cmd: string[];
  cwdRel: string;
  /** As the owner wrote it. */
  command: string;
  outcome: TryOutcome;
  exitCode: number | null;
  durationMs: number;
  /** The files it was given, when it takes the changed files. */
  files: string[] | null;
  /** The commit whose changed files it was given; null when it takes none
   * or none was found. */
  filesFrom: string | null;
  /** Changed files it was not given, and why. */
  skippedFiles: LeftOutFile[];
  /** Files it added, changed or deleted in the work copy that git does not
   * ignore. */
  leftFiles: string[];
  /** The commit it moved the work copy to; null when it did not. */
  movedTo: string | null;
  /** The last lines of its output. */
  output: string[];
}

/** "Try it": a component's commands run in a fresh work copy of its default
 * branch, each in a copy of its own. Kept while Hattera runs; the outcome per command stays with the
 * command (CommandTry). */
export type ComponentTry =
  | { state: "running"; startedAt: number }
  | {
    state: "finished";
    startedAt: number;
    finishedAt: number;
    branch: string;
    sha: string;
    /** Why the project's setup failed, so nothing was run; null when it did not. */
    setupFailure: string | null;
    /** Files the setup left that are neither committed nor ignored. */
    leftFiles: string[];
    commands: TriedCommand[];
    /** What of the work copy could not be removed, and why; null when all of
     * it is gone. */
    kept: string | null;
  }
  /** The try itself could not be carried out. */
  | { state: "error"; startedAt: number; finishedAt: number; error: string };

/** GET and POST /api/projects/:projectId/components/:componentId/try */
export interface ComponentTryResponse {
  /** Its results are those of commands still saved as it ran them. Null when
   * there was none since Hattera started, or none of its commands is left. */
  try: ComponentTry | null;
  /** A work copy of the component is being made ready for the sandbox. */
  preparing: SandboxPreparing | null;
}

/** The bounds of a command's time limit. */
export const COMMAND_TIMEOUT_MS = { min: 1_000, max: 2 * 60 * 60 * 1000 } as const;

/** The author of Hattera's commits in a component's workspaces, and of the
 * engines' commits there (rnd/spikes/SP-6-workspaces.md). */
export interface CommitIdentity {
  name: string;
  email: string;
}

/** The levels a risk area may declare: an area is a minimum task risk for
 * work that touches it, and `low` is no minimum (server/routing/risk.ts). */
export const AREA_RISKS = ["normal", "high"] as const;
export type AreaRisk = (typeof AREA_RISKS)[number];

/** A declared risk area of a component: a path glob relative to its root
 * (`*` within one folder, `**` across folders, everything else literal)
 * and the least risk work that touches it carries. */
export interface RiskArea {
  pattern: string;
  risk: AreaRisk;
}

/** What a component's setup may reach when it runs in the sandbox: nothing
 * but this machine's own ports, or any host. */
export const SETUP_NETWORKS = ["none", "open"] as const;
export type SetupNetwork = (typeof SETUP_NETWORKS)[number];

/** Whether Hattera runs the component's commands (its checks, "Try it" and
 * the setup of a work copy) in a sandbox (server/workspaces/sandbox.ts).
 * With `on`, a command that cannot be confined is not run at all. */
export interface ComponentSandbox {
  on: boolean;
  setupNetwork: SetupNetwork;
  /** Folders in the home folder, on other disks or in temp folders that the
   * commands may read besides the work copy, the project's own folder and the
   * usual tools: full paths on this machine, kept with the component's path
   * there and never in its record. */
  readable: string[];
}

/** Bounds on them. */
export const SANDBOX_READABLE_LIMITS = { count: 20, pathLength: 1_000 } as const;

/** Before a work copy's first confined command its files that are also files
 * outside it become its own: how far that is. */
export interface SandboxPreparing {
  done: number;
  files: number;
}

/** Whether this machine can confine a command, and whether also one with an
 * open network; or why it cannot. */
export type SandboxView = { available: true; openNetwork: boolean } | { available: false; reason: string };

/** Bounds on a component's risk areas. */
export const RISK_AREA_LIMITS = { count: 50, patternLength: 200 } as const;

export interface ProjectComponentView {
  componentId: string;
  /** `.git`, or another name such as `.pgit`. */
  gitDirName: string;
  defaultBranch: string;
  integrationBranch: string | null;
  commands: ProjectCommandView[];
  /** Declared risk areas, in the owner's order. */
  riskAreas: RiskArea[];
  sandbox: ComponentSandbox;
  commitIdentity: CommitIdentity | null;
  /** This machine's registry entry; null when it has none. */
  path: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ProjectView {
  id: string;
  name: string;
  createdAt: number;
  components: ProjectComponentView[];
}

/** Check commands a delegated teammate proposed for a component
 * (propose_checks): stored only, never run, until the owner approves them. */
export interface CheckProposalView {
  id: string;
  projectId: string;
  componentId: string;
  /** The delegated run that proposed them, and its bot. */
  runId: string;
  botId: string;
  /** Each as the component would hold it, with why it checks the work. */
  commands: Array<ProjectCommand & { why: string }>;
  createdAt: number;
  /** `covered`: closed because the component has its every command. */
  status: "pending" | "approved" | "dismissed" | "covered";
  decidedAt: number | null;
}

/** GET /api/projects */
export interface ProjectsResponse {
  projects: ProjectView[];
  /** Where this machine's workspaces (worktrees) live; null when unknown. */
  workspaceRoot: string | null;
  /** Check proposals waiting for the owner, oldest first. */
  proposals: CheckProposalView[];
  /** What this machine has to run commands in; null when that is not known. */
  sandbox: SandboxView | null;
}

export interface NewComponent {
  componentId: string;
  /** Absolute, on this machine. Goes to the path registry only. */
  path: string;
  gitDirName: string;
  defaultBranch: string;
  integrationBranch?: string | null;
  commands?: ProjectCommand[];
  riskAreas?: RiskArea[];
  commitIdentity?: CommitIdentity | null;
}

/** POST /api/projects */
export interface NewProject {
  name: string;
  components: NewComponent[];
}

/** PATCH /api/projects/:projectId/components/:componentId */
export interface ComponentPatch {
  path?: string;
  gitDirName?: string;
  defaultBranch?: string;
  integrationBranch?: string | null;
  commands?: ProjectCommand[];
  riskAreas?: RiskArea[];
  /** `readable` keeps what it was when left out. */
  sandbox?: Omit<ComponentSandbox, "readable"> & Partial<Pick<ComponentSandbox, "readable">>;
  commitIdentity?: CommitIdentity | null;
}

/** The repository a folder is in (server/workspaces/git.ts). */
export interface DetectedRepository {
  /** The repository's root: the folder holding the git dir. */
  root: string;
  gitDirName: string;
  /** HEAD's branch; null on a detached HEAD. */
  branch: string | null;
  /** False until the first commit. */
  hasCommits: boolean;
}

/** GET /api/projects/detect?folder= : what Hattera can offer to register
 * when the owner sets a bot's or a chat's folder. */
export interface ProjectFolderDetection {
  /** The folder asked about, resolved. */
  folder: string;
  /** Null when the folder is in no git repository. */
  repository: DetectedRepository | null;
  /** The registered component the folder is (or is inside), if any. */
  registered: { projectId: string; projectName: string; componentId: string } | null;
}
