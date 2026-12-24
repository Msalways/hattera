// Projects and the per-machine path registry (P2-17).
//
// Rules:
// - A record never holds an absolute host path (invariant 10). The only
//   absolute paths are path_registry rows, one per place, component and
//   machine; everything else is relative to a component's root.
// - Registration checks the repository before anything is written: the path
//   is an absolute folder, `<path>/<git dir name>` is a git dir (repos may
//   use `.pgit`), and the default branch (and the integration branch, when
//   one is named) exists. A repository with no commit yet is accepted with
//   its HEAD branch as the default branch. A refusal says which check failed.
// - Git is reached only through ./git.ts (explicit git dir, no shell).
// - The commit identity is optional here; the git workspace kind (P2-19)
//   refuses a writer workspace on a component without one rather than let
//   git fall back to the global identity (rnd/spikes/SP-6-workspaces.md).
// - A command is a gate (Hattera runs it before it takes a "done" and after
//   a merge) once a try passed on the default branch (try-commands.ts).
//   `commands_json` holds that beside each command: `gate`, and `lastTry`
//   once there was one. A command stored without `gate` was saved before
//   tries existed and stays a gate. Only `recordTries` changes a mark: an
//   edit keeps it for a command that still runs the same thing, and every
//   other command starts as not a gate, whatever the caller sent. A mark is
//   about one branch of one repository: with another default branch, folder
//   or git dir, every command of the component starts over.
import { statSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { ulid } from "../hdb/ulid.ts";
import { adoptHeldRules } from "../knowledge/held-rules.ts";
import { createKnowledgeStore } from "../knowledge/store.ts";
import { inTransaction } from "../routing/transaction.ts";
import { areaPatternProblem, normalizeAreaPattern } from "../routing/risk.ts";
import { AREA_RISKS, CHANGED_FILES_ARG, COMMAND_TIMEOUT_MS, PROJECT_COMMAND_KINDS, RISK_AREA_LIMITS, type CommitIdentity, type CommandTry, type RiskArea, type SetupNetwork, type ComponentPatch, type NewComponent, type NewProject, type ProjectCommand, type ProjectCommandView, type ProjectComponentView, type ProjectView } from "../../shared/projects.ts";
import { noGate } from "./check-state.ts";
import { hasBranch, headBranch, isGitDir } from "./git.ts";
import { relativeFolder } from "./paths.ts";

/** The only place today: this machine. */
export const HOST_PLACE = "host";

export class ProjectError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "ProjectError";
    this.status = status;
  }
}

/** What a try ran on: the repository and its default branch. */
export type TriedOn = Pick<ProjectComponentView, "path" | "gitDirName" | "defaultBranch">;
const sameBranchOf = (a: TriedOn, b: TriedOn) => a.path === b.path && a.gitDirName === b.gitDirName && a.defaultBranch === b.defaultBranch;

export interface ProjectStore {
  list(): ProjectView[];
  get(projectId: string): ProjectView | null;
  /** Checks every component's repository first, then writes the project,
   * its components and this place's registry rows in one transaction. */
  register(input: NewProject): Promise<ProjectView>;
  /** Owner edit of one component; a new path or branch is checked like a
   * registration. */
  editComponent(projectId: string, componentId: string, patch: ComponentPatch): Promise<ProjectView>;
  /** Keeps how each command's try on the default branch ended, and sets its
   * gate mark: a pass makes it a gate, any other end of a run ends that, and
   * a command that was not run keeps the mark it had. A command edited or
   * removed since the try began is left alone. `on` is the component as
   * the try found it: with another default branch or repository by now, the
   * try is about something else and is refused (ProjectError). */
  recordTries(projectId: string, componentId: string, on: TriedOn, tries: readonly { command: ProjectCommand; tried: CommandTry }[]): void;
  /** When the component's test commands last came to stand as they do now:
   * one in use, or none and why (check-state.ts noGate). Stored, and moved
   * only by a write that changes that. */
  testStateSince(projectId: string, componentId: string): number;
  /** Removes the project, its components and their registry rows. */
  remove(projectId: string): void;
  /** The component's root on this place, or null when this machine has not
   * registered it. */
  resolve(projectId: string, componentId: string, placeId?: string): string | null;
}

interface ProjectRow {
  id: string;
  name: string;
  created_at: number;
}

interface ComponentRow {
  project_id: string;
  component_id: string;
  git_dir_name: string;
  default_branch: string;
  integration_branch: string | null;
  commands_json: string;
  risk_areas_json: string;
  sandbox_on: number;
  setup_network: SetupNetwork;
  commit_name: string | null;
  commit_email: string | null;
  created_at: number;
  updated_at: number;
  abs_path: string | null;
  sandbox_readable_json: string | null;
}

/** A relative folder inside the component: not absolute, no `..` step. */
export function checkRelative(path: string, what: string): string {
  const folder = relativeFolder(path);
  if (folder === null) throw new ProjectError(400, `${what} must be a folder inside the component, relative to its root; ${JSON.stringify(path)} is not`);
  return folder;
}

async function isUnbornHead(gitDir: string, branch: string): Promise<boolean> {
  const head = await headBranch(gitDir);
  return head.unborn && head.branch === branch;
}

async function checkRepository(component: { componentId: string; path: string; gitDirName: string; defaultBranch: string; integrationBranch?: string | null }): Promise<string> {
  const label = `component ${component.componentId}`;
  if (!isAbsolute(component.path)) throw new ProjectError(400, `${label}: the path must be absolute on this machine; ${JSON.stringify(component.path)} is not`);
  const root = normalize(component.path).replace(/[\\/]+$/, "") || normalize(component.path);
  let folder = false;
  try {
    folder = statSync(root).isDirectory();
  } catch {
    folder = false;
  }
  if (!folder) throw new ProjectError(400, `${label}: ${root} is not a folder on this machine`);
  const gitDir = join(root, component.gitDirName);
  if (!(await isGitDir(gitDir))) {
    throw new ProjectError(400, `${label}: ${root} is not a git repository with its git dir in ${component.gitDirName}`);
  }
  // A repository with no commit yet has no branch ref at all; its HEAD
  // branch is still the branch its first commit will make, so it is a valid
  // default branch. Features that need a commit wait for the first one.
  if (!(await hasBranch(gitDir, component.defaultBranch)) && !(await isUnbornHead(gitDir, component.defaultBranch))) {
    throw new ProjectError(400, `${label}: the default branch ${component.defaultBranch} does not exist in ${root}`);
  }
  if (component.integrationBranch && !(await hasBranch(gitDir, component.integrationBranch))) {
    throw new ProjectError(400, `${label}: the integration branch ${component.integrationBranch} does not exist in ${root}`);
  }
  return root;
}

/** One command as the owner's routes take it: an argument list, never a
 * shell string. With checkCommands, the whole check a command passes before
 * it is stored, whoever wrote it (the owner, or a teammate's proposal). */
export const projectCommandSchema = z.strictObject({
  kind: z.enum(PROJECT_COMMAND_KINDS),
  cmd: z.array(z.string().min(1).max(500)).min(1).max(50),
  cwdRel: z.string().max(500).default(""),
  timeoutMs: z.number().int().min(COMMAND_TIMEOUT_MS.min).max(COMMAND_TIMEOUT_MS.max).optional(),
});

/** The commands with each folder checked (inside the component, no `..`)
 * and each `{changed}` a whole argument, without any mark. Throws
 * ProjectError otherwise. */
export function checkCommands(commands: readonly ProjectCommand[] | undefined, componentId: string): ProjectCommand[] {
  return (commands ?? []).map((command) => {
    const problem = changedArgProblem(command.cmd);
    if (problem) throw new ProjectError(400, `component ${componentId}: the ${command.kind} command ${problem}`);
    return { kind: command.kind, cmd: [...command.cmd], cwdRel: checkRelative(command.cwdRel, `component ${componentId}: the ${command.kind} command's folder`),
      ...(command.timeoutMs !== undefined ? { timeoutMs: command.timeoutMs } : {}) };
  });
}

/** Why the command's use of `{changed}` cannot work, or null. It is an
 * argument (never the program), at most once, and never part of a longer
 * one: git's file names take its place one argument each. */
function changedArgProblem(cmd: readonly string[]): string | null {
  const uses = cmd.filter((arg) => arg.includes(CHANGED_FILES_ARG));
  if (uses.length === 0) return null;
  if (uses.length > 1) return `names ${CHANGED_FILES_ARG} more than once`;
  if (uses[0] !== CHANGED_FILES_ARG) return `has ${CHANGED_FILES_ARG} inside the argument ${JSON.stringify(uses[0])}; it must be an argument of its own`;
  return cmd[0] === CHANGED_FILES_ARG ? `has ${CHANGED_FILES_ARG} as its program; it goes among the arguments` : null;
}

/** Whether two commands run the same thing: the kind, the arguments and the
 * folder. The time limit does not count. The one rule for "the same
 * command", proposals included (check-proposals.ts). */
export const runsTheSame = (a: ProjectCommand, b: ProjectCommand) =>
  a.kind === b.kind && a.cwdRel === b.cwdRel && a.cmd.length === b.cmd.length && a.cmd.every((arg, index) => arg === b.cmd[index]);

/** A command in `commands_json`. One without `gate` was saved before tries
 * existed and is a gate all the same, though it never passed one: an install
 * that checked its work with it yesterday would otherwise stop checking
 * after an update, without anyone being told. The page shows it as not
 * tried yet, and its first try decides. */
type StoredCommand = ProjectCommand & { gate?: boolean; lastTry?: CommandTry };

const commandView = ({ gate, lastTry, ...command }: StoredCommand): ProjectCommandView => ({ ...command, gate: gate ?? true, lastTry: lastTry ?? null });

/** The checked commands with the marks of those the component already has. */
function withMarks(commands: readonly ProjectCommand[], had: readonly StoredCommand[]): StoredCommand[] {
  return commands.map((command) => {
    const same = had.find((other) => runsTheSame(other, command));
    if (!same) return { ...command, gate: false };
    return { ...command, ...(same.gate === undefined ? {} : { gate: same.gate }), ...(same.lastTry ? { lastTry: same.lastTry } : {}) };
  });
}

/** One risk area as the owner's routes take it (shared/projects.ts
 * RiskArea); checkRiskAreas checks the pattern itself. */
export const riskAreaSchema = z.strictObject({
  pattern: z.string().min(1).max(RISK_AREA_LIMITS.patternLength),
  risk: z.enum(AREA_RISKS),
});

/** The risk areas as they are stored: each pattern relative to the
 * component's root without `..`, in the matcher's syntax (server/routing/
 * risk.ts), normalized, each at most once, and at most
 * RISK_AREA_LIMITS.count of them. Throws ProjectError otherwise. */
export function checkRiskAreas(areas: readonly RiskArea[] | undefined, componentId: string): RiskArea[] {
  const list = areas ?? [];
  if (list.length > RISK_AREA_LIMITS.count) throw new ProjectError(400, `component ${componentId}: at most ${RISK_AREA_LIMITS.count} risk areas`);
  const seen = new Set<string>();
  return list.map((area) => {
    const problem = areaPatternProblem(area.pattern);
    if (problem) throw new ProjectError(400, `component ${componentId}: ${problem}`);
    if (!AREA_RISKS.includes(area.risk)) throw new ProjectError(400, `component ${componentId}: a risk area's risk is ${AREA_RISKS.join(" or ")}`);
    const pattern = normalizeAreaPattern(area.pattern);
    if (seen.has(pattern)) throw new ProjectError(400, `component ${componentId}: risk area ${pattern} is listed twice`);
    seen.add(pattern);
    return { pattern, risk: area.risk };
  });
}

export function createProjectStore(hdb: { db: DatabaseSync }, now: () => number = Date.now): ProjectStore {
  const { db } = hdb;

  const componentsOf = (projectId: string, placeId: string) => db.prepare(`SELECT c.*, r.abs_path, r.sandbox_readable_json FROM project_components c
    LEFT JOIN path_registry r ON r.project_id = c.project_id AND r.component_id = c.component_id AND r.place_id = ?
    WHERE c.project_id = ? ORDER BY c.component_id`).all(placeId, projectId) as unknown as ComponentRow[];

  function componentView(row: ComponentRow): ProjectComponentView {
    const identity: CommitIdentity | null = row.commit_name !== null && row.commit_email !== null ? { name: row.commit_name, email: row.commit_email } : null;
    return {
      componentId: row.component_id,
      gitDirName: row.git_dir_name,
      defaultBranch: row.default_branch,
      integrationBranch: row.integration_branch,
      commands: (JSON.parse(row.commands_json) as StoredCommand[]).map(commandView),
      riskAreas: JSON.parse(row.risk_areas_json) as RiskArea[],
      sandbox: { on: row.sandbox_on === 1, setupNetwork: row.setup_network, readable: JSON.parse(row.sandbox_readable_json ?? "[]") as string[] },
      commitIdentity: identity,
      path: row.abs_path,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  function view(row: ProjectRow): ProjectView {
    return { id: row.id, name: row.name, createdAt: Number(row.created_at), components: componentsOf(row.id, HOST_PLACE).map(componentView) };
  }

  function get(projectId: string): ProjectView | null {
    const row = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId) as ProjectRow | undefined;
    return row ? view(row) : null;
  }

  /** The commands as stored now, for a change made in the same transaction. */
  function storedCommands(projectId: string, componentId: string): StoredCommand[] {
    const row = db.prepare("SELECT commands_json FROM project_components WHERE project_id = ? AND component_id = ?").get(projectId, componentId) as { commands_json: string } | undefined;
    if (!row) throw new ProjectError(404, `there is no component ${componentId} in project ${projectId}`);
    return JSON.parse(row.commands_json) as StoredCommand[];
  }

  const testState = (commands: readonly StoredCommand[]) => noGate(commands.map(commandView), ["test"]);

  function testStateSince(projectId: string, componentId: string): number {
    const row = db.prepare("SELECT coalesce(test_state_since, created_at) AS since FROM project_components WHERE project_id = ? AND component_id = ?")
      .get(projectId, componentId) as { since: number } | undefined;
    if (!row) throw new ProjectError(404, `there is no component ${componentId} in project ${projectId}`);
    return Number(row.since);
  }

  /** Stores the component's commands, inside the caller's transaction,
   * closes the waiting proposals they cover, and stores when its test state changed if this changes it: always later than the
   * last change, so no two states share a start. */
  function writeCommands(projectId: string, componentId: string, commands: readonly StoredCommand[], at: number): void {
    const changed = testState(storedCommands(projectId, componentId)) !== testState(commands);
    const since = changed ? Math.max(at, testStateSince(projectId, componentId) + 1) : null;
    db.prepare("UPDATE project_components SET commands_json = ?, test_state_since = coalesce(?, test_state_since), updated_at = ? WHERE project_id = ? AND component_id = ?")
      .run(JSON.stringify(commands), since, at, projectId, componentId);
    // A waiting proposal with nothing left to add has nothing to decide.
    const waiting = db.prepare("SELECT id, commands_json FROM check_proposals WHERE project_id = ? AND component_id = ? AND status = 'pending'")
      .all(projectId, componentId) as { id: string; commands_json: string }[];
    for (const { id, commands_json: proposed } of waiting) {
      if (!(JSON.parse(proposed) as ProjectCommand[]).every((command) => commands.some((saved) => runsTheSame(saved, command)))) continue;
      db.prepare("UPDATE check_proposals SET status = 'covered', decided_at = ? WHERE id = ?").run(at, id);
    }
  }

  /** The component now, for a change made in the same transaction. */
  function componentNow(projectId: string, componentId: string): ProjectComponentView {
    const found = get(projectId)?.components.find((component) => component.componentId === componentId);
    if (!found) throw new ProjectError(404, `there is no component ${componentId} in project ${projectId}`);
    return found;
  }

  function pathOwner(absPath: string, placeId: string): { project_id: string; component_id: string } | undefined {
    return db.prepare("SELECT project_id, component_id FROM path_registry WHERE place_id = ? AND abs_path = ?").get(placeId, absPath) as
      { project_id: string; component_id: string } | undefined;
  }

  function insertComponent(projectId: string, component: NewComponent, root: string, at: number): void {
    db.prepare(`INSERT INTO project_components (project_id, component_id, git_dir_name, default_branch, integration_branch, commands_json,
      risk_areas_json, commit_name, commit_email, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      projectId, component.componentId, component.gitDirName, component.defaultBranch, component.integrationBranch ?? null,
      JSON.stringify(withMarks(checkCommands(component.commands, component.componentId), [])), JSON.stringify(checkRiskAreas(component.riskAreas, component.componentId)),
      component.commitIdentity?.name ?? null, component.commitIdentity?.email ?? null, at, at,
    );
    db.prepare("INSERT INTO path_registry (place_id, project_id, component_id, abs_path, registered_at) VALUES (?, ?, ?, ?, ?)")
      .run(HOST_PLACE, projectId, component.componentId, root, at);
  }

  return {
    list() {
      return (db.prepare("SELECT * FROM projects ORDER BY name").all() as unknown as ProjectRow[]).map(view);
    },
    get,
    async register(input) {
      const name = input.name.trim();
      if (!name) throw new ProjectError(400, "a project needs a name");
      if (!input.components.length) throw new ProjectError(400, "a project needs at least one component");
      const ids = input.components.map((component) => component.componentId);
      const twice = ids.find((id, index) => ids.indexOf(id) !== index);
      if (twice !== undefined) throw new ProjectError(400, `component ${twice} is listed twice`);
      for (const component of input.components) {
        checkCommands(component.commands, component.componentId);
        checkRiskAreas(component.riskAreas, component.componentId);
      }
      const roots: string[] = [];
      for (const component of input.components) roots.push(await checkRepository(component));
      const sameRoot = roots.find((root, index) => roots.indexOf(root) !== index);
      if (sameRoot !== undefined) throw new ProjectError(400, `${sameRoot} is named by two components`);
      return inTransaction(db, () => {
        if (db.prepare("SELECT 1 FROM projects WHERE name = ?").get(name)) throw new ProjectError(409, `there is already a project named ${name}`);
        roots.forEach((root, index) => {
          const owner = pathOwner(root, HOST_PLACE);
          if (owner) throw new ProjectError(409, `component ${ids[index]}: ${root} is already registered for project ${owner.project_id}, component ${owner.component_id}`);
        });
        const at = now();
        const id = ulid(at);
        db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, ?)").run(id, name, at);
        input.components.forEach((component, index) => insertComponent(id, component, roots[index]!, at));
        // Standing rules the owner gave for this project before it was registered become its own.
        adoptHeldRules(db, createKnowledgeStore(db, { now }), { id, name });
        return get(id)!;
      });
    },
    async editComponent(projectId, componentId, patch) {
      const project = get(projectId);
      const current = project?.components.find((component) => component.componentId === componentId);
      if (!project || !current) throw new ProjectError(404, `there is no component ${componentId} in project ${projectId}`);
      const next = {
        componentId,
        path: patch.path ?? current.path,
        gitDirName: patch.gitDirName ?? current.gitDirName,
        defaultBranch: patch.defaultBranch ?? current.defaultBranch,
        integrationBranch: patch.integrationBranch === undefined ? current.integrationBranch : patch.integrationBranch,
      };
      const commands = patch.commands === undefined ? null : checkCommands(patch.commands, componentId);
      const riskAreas = patch.riskAreas === undefined ? current.riskAreas : checkRiskAreas(patch.riskAreas, componentId);
      const identity = patch.commitIdentity === undefined ? current.commitIdentity : patch.commitIdentity;
      const repositoryChanged = patch.path !== undefined || patch.gitDirName !== undefined || patch.defaultBranch !== undefined || patch.integrationBranch !== undefined;
      if (repositoryChanged && next.path === null) throw new ProjectError(409, `component ${componentId} has no path on this machine; send one with the change`);
      const root = repositoryChanged ? await checkRepository({ ...next, path: next.path! }) : null;
      return inTransaction(db, () => {
        const at = now();
        // Read here, not before the repository was checked: a try may have
        // set marks meanwhile.
        const present = componentNow(projectId, componentId);
        const stored = storedCommands(projectId, componentId);
        const moved = !sameBranchOf(present, { path: root ?? present.path, gitDirName: next.gitDirName, defaultBranch: next.defaultBranch });
        const had = moved ? stored.map(({ gate: _gate, lastTry: _lastTry, ...command }): StoredCommand => ({ ...command, gate: false })) : stored;
        db.prepare(`UPDATE project_components SET git_dir_name = ?, default_branch = ?, integration_branch = ?, risk_areas_json = ?, sandbox_on = coalesce(?, sandbox_on), setup_network = coalesce(?, setup_network),
          commit_name = ?, commit_email = ?, updated_at = ? WHERE project_id = ? AND component_id = ?`).run(next.gitDirName, next.defaultBranch, next.integrationBranch,
          JSON.stringify(riskAreas), patch.sandbox ? Number(patch.sandbox.on) : null, patch.sandbox?.setupNetwork ?? null, identity?.name ?? null, identity?.email ?? null, at, projectId, componentId);
        if (patch.sandbox?.readable) {
          const kept = db.prepare("UPDATE path_registry SET sandbox_readable_json = ? WHERE place_id = ? AND project_id = ? AND component_id = ?")
            .run(JSON.stringify(patch.sandbox.readable), HOST_PLACE, projectId, componentId);
          if (!kept.changes && patch.sandbox.readable.length) throw new ProjectError(409, `component ${componentId} has no path on this machine, so no folder here can be opened to its commands`);
        }
        writeCommands(projectId, componentId, commands ? withMarks(commands, had) : had, at);
        if (root !== null && root !== current.path) {
          const owner = pathOwner(root, HOST_PLACE);
          if (owner) throw new ProjectError(409, `${root} is already registered for project ${owner.project_id}, component ${owner.component_id}`);
          db.prepare(`INSERT INTO path_registry (place_id, project_id, component_id, abs_path, registered_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (place_id, project_id, component_id) DO UPDATE SET abs_path = excluded.abs_path, registered_at = excluded.registered_at`)
            .run(HOST_PLACE, projectId, componentId, root, at);
        }
        return get(projectId)!;
      });
    },
    recordTries(projectId, componentId, on, tries) {
      inTransaction(db, () => {
        if (!sameBranchOf(componentNow(projectId, componentId), on)) {
          throw new ProjectError(409, `the default branch or the repository of component ${componentId} changed while its commands were tried; try them again`);
        }
        const marked = storedCommands(projectId, componentId).map((command): StoredCommand => {
          const tried = tries.find((entry) => runsTheSame(entry.command, command))?.tried;
          if (!tried) return command;
          const judged = tried.outcome === "passed" ? { gate: true } : tried.outcome === "no-files" || tried.outcome === "setup-failed" ? {} : { gate: false };
          return { ...command, ...judged, lastTry: tried };
        });
        writeCommands(projectId, componentId, marked, now());
      });
    },
    testStateSince,
    remove(projectId) {
      if (!db.prepare("DELETE FROM projects WHERE id = ?").run(projectId).changes) throw new ProjectError(404, `there is no project ${projectId}`);
    },
    resolve(projectId, componentId, placeId = HOST_PLACE) {
      const row = db.prepare("SELECT abs_path FROM path_registry WHERE place_id = ? AND project_id = ? AND component_id = ?").get(placeId, projectId, componentId) as
        { abs_path: string } | undefined;
      return row?.abs_path ?? null;
    },
  };
}
