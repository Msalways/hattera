// Projects and their components (P2-17), shared by the owner routes and the
// Settings page. A component is one git repository; its path is this
// machine's registry entry, never part of the record.

export const PROJECT_COMMAND_KINDS = ["build", "test", "lint", "typecheck", "check"] as const;
export type ProjectCommandKind = (typeof PROJECT_COMMAND_KINDS)[number];

/** A command Hattera may run in a component (P2-22 runs them): an argument
 * list, never a shell string, in a folder relative to the component's root
 * (empty for the root). */
export interface ProjectCommand {
  kind: ProjectCommandKind;
  cmd: string[];
  cwdRel: string;
  /** The time limit of one run of the command (P2-22); 10 minutes when
   * left out. */
  timeoutMs?: number;
}

/** The bounds of a command's time limit. */
export const COMMAND_TIMEOUT_MS = { min: 1_000, max: 2 * 60 * 60 * 1000 } as const;

/** The author of Hattera's commits in a component's workspaces, and of the
 * engines' commits there (rnd/spikes/SP-6-workspaces.md). */
export interface CommitIdentity {
  name: string;
  email: string;
}

export interface ProjectComponentView {
  componentId: string;
  /** `.git`, or another name such as `.pgit`. */
  gitDirName: string;
  defaultBranch: string;
  integrationBranch: string | null;
  commands: ProjectCommand[];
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

/** GET /api/projects */
export interface ProjectsResponse {
  projects: ProjectView[];
  /** Where this machine's workspaces (worktrees) live; null when unknown. */
  workspaceRoot: string | null;
}

export interface NewComponent {
  componentId: string;
  /** Absolute, on this machine. Goes to the path registry only. */
  path: string;
  gitDirName: string;
  defaultBranch: string;
  integrationBranch?: string | null;
  commands?: ProjectCommand[];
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
  commitIdentity?: CommitIdentity | null;
}
