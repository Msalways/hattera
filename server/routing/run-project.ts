// A run's project, as the lead reads it (rnd/project-scope-plan.md 4.1 to
// 4.3): work counts as done only in the project it was done in.
//
// Rules:
// - A run's project is a registered project, stored by id (run_project,
//   0072). Delegate resolves the lead's `project` by id or name and refuses
//   one the registry does not hold, naming the projects it does.
// - Names are read from the registry when a view is written, so a renamed
//   project shows its new name. A stored id the registry no longer holds is
//   a removed project ("(removed)"); a stored value that is no project id at
//   all (written before delegate resolved it) reads "unregistered: <value>".
// - A run's project is read one way everywhere (runs.ts RUN_PROJECT_SQL):
//   its stored project, else its workspace's, resolved through the registry
//   so a value stored as a name matches that project's id.
// - The thread's project is the one project of the runs a thread asked for.
//   Runs with no project do not count, nor runs that ended without ever
//   starting: a delegation stopped before it ran did no work anywhere.
// - Every view of past work names each run's project relative to the thread
//   that reads it: this thread's project, another project, or no project.
// - A run is linked (previous_run, related_run, fixes_related) only to a run
//   in its own project. A side with no project links to any run: a run in no
//   project inherits its redone run's project as before.
//
// Pure functions here, and the store reads they need (RunStore), so every
// view gives the same answer.
import type { ProjectView } from "../../shared/projects.ts";
import { UNFINISHED, type Run, type RunStatus, type RunStore } from "./runs.ts";

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** What the views read of the project registry. */
export interface ProjectRegistry {
  get(projectId: string): Pick<ProjectView, "id" | "name"> | null;
  list(): ReadonlyArray<Pick<ProjectView, "id" | "name">>;
}

/** The store reads the views need, each one query however many runs. */
export type RunProjectStore = Pick<RunStore, "projectsOf" | "threadRunProjects">;

/** Each listed thread a delegated run owns, labelled with that run's
 * project relative to `askingThreadId` (list_threads). */
export function threadLabels(runs: Pick<RunStore, "threadDelegations" | "threadRunProjects">, registry: ProjectRegistry, askingThreadId: string, threadIds: readonly string[]): Map<string, string> {
  const owners = runs.threadDelegations(threadIds);
  const thread = threadProject(runs, askingThreadId);
  return new Map([...owners].map(([threadId, owner]) => [threadId, projectLabel(owner.project, thread, registry)]));
}

/** A run a thread asked for, as the thread's project is derived from it. */
export interface ThreadRunProject {
  project: string | null;
  /** The registry holds `project`: only a registered project is ever a
   * thread's project. */
  registered: boolean;
  status: RunStatus;
  /** The run ever moved to running. */
  started: boolean;
}

/** The run counts toward a project: a registered one, and the run is
 * still to run or ever ran (one stopped before it started did no work). */
const counts = (run: ThreadRunProject): run is ThreadRunProject & { project: string } =>
  run.project !== null && run.registered && (run.started || UNFINISHED.includes(run.status));

/** A run a thread asked for, with the turn that asked for it (the engine's
 * turn id, as the turn's episodes keep it; null for a run no person's turn
 * asked for: a review or rework step, a child run, a redo Hattera made):
 * what a batch of the thread's memory and its session's project are
 * matched to (knowledgeProjectOf, sessionProjectOf). */
export interface ThreadRun extends ThreadRunProject {
  askedIn: string | null;
}

/** The project of the runs a thread asked for. */
export type ThreadProject =
  | { kind: "none" }
  | { kind: "one"; project: string }
  | { kind: "several"; projects: readonly string[] };

/** The id format Hattera gives a project (hdb/ulid.ts). */
const PROJECT_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** The registered project a lead names by id or name, as its id; refused,
 * with the registered projects, when the registry has no such project. */
export function resolveProject(asked: string, registry: ProjectRegistry): Parsed<string> {
  const found = registry.get(asked) ?? registry.list().find((project) => project.name === asked) ?? null;
  if (found) return { ok: true, value: found.id };
  const known = registry.list().map((project) => `${project.name} (${project.id})`);
  return { ok: false, error: `there is no project ${asked}; the registered projects are ${known.length ? known.join(", ") : "none yet (the owner registers projects in Settings, Projects)"}` };
}

/** A stored project as the lead reads it: its current name, or what is
 * left of it. */
export function projectName(value: string, registry: ProjectRegistry): string {
  const found = registry.get(value);
  if (found) return found.name;
  return PROJECT_ID.test(value) ? `${value} (removed)` : `unregistered: ${value}`;
}

/** Several projects by name, in name order. */
function namesOf(projects: readonly string[], registry: ProjectRegistry): string {
  return projects.map((project) => projectName(project, registry)).sort((a, b) => a.localeCompare(b)).join(", ");
}

/** The thread's project from the runs it asked for: registered projects
 * only, so a legacy value (a name an old release stored) is never one. */
export function threadProjectOf(runs: readonly ThreadRunProject[]): ThreadProject {
  const projects = [...new Set(runs.filter(counts).map((run) => run.project))];
  if (projects.length === 0) return { kind: "none" };
  if (projects.length === 1) return { kind: "one", project: projects[0]! };
  return { kind: "several", projects };
}

/** The thread's project, read from the runs it asked for. */
export function threadProject(runs: Pick<RunStore, "threadRunProjects">, threadId: string | null): ThreadProject {
  return threadId ? threadProjectOf(runs.threadRunProjects(threadId)) : { kind: "none" };
}

/** The project a batch of a conversation's turns is filed under in memory
 * (project-scope-plan 4.5), or null for none (the owner's personal scope):
 * - the registered project folder the conversation's bot works in, which
 *   always wins;
 * - else the one registered project of the runs the batch's own turns
 *   (`turnIds`, the turns its episodes came from) asked for, counted as
 *   the thread's project is;
 * - else none. A misfiled batch can never be moved again, so a batch that
 *   delegated nowhere, or in several projects, stays personal, also in a
 *   thread that works in one project. */
export function knowledgeProjectOf(folder: string | null, runs: readonly ThreadRun[], turnIds: ReadonlySet<string>): string | null {
  if (folder) return folder;
  const own = threadProjectOf(runs.filter((run) => run.askedIn !== null && turnIds.has(run.askedIn)));
  return own.kind === "one" ? own.project : null;
}

/** What a flushed batch's project is read from, in the server: the
 * conversation's registered folder project, and the runs its thread asked
 * for. */
export interface FlushProjectDeps {
  folder(botId: string, threadId: string): string | null;
  runs: Pick<RunStore, "threadRunProjects">;
}

/** The project a flushed batch of a conversation is filed under
 * (knowledgeProjectOf), read from stored records: the knowledge intake's
 * `projectOf` (episodes.ts). */
export function flushProjectOf(deps: FlushProjectDeps, turns: { botId: string; threadId: string; turnIds: readonly string[] }): string | null {
  return knowledgeProjectOf(deps.folder(turns.botId, turns.threadId), deps.runs.threadRunProjects(turns.threadId), new Set(turns.turnIds));
}

/** The project a conversation's session reads memory for (4.5), from
 * stored records only, so every engine on the thread agrees: its registered
 * folder project; else the registered project of the latest run a
 * person's turn in the thread asked for that counts (a run stopped before
 * it started does not: cancelling a mistaken delegation takes the session
 * back); else none. It moves when the thread's latest delegation moves to
 * another project; the session that starts then keeps the conversation's
 * short ids and notes (pinned.ts). */
export function sessionProjectOf(folder: string | null, runs: readonly ThreadRun[]): string | null {
  if (folder) return folder;
  return runs.filter((run) => run.askedIn !== null && counts(run)).at(-1)?.project ?? null;
}

/** `project: <name> (<relation>)`: a run's project relative to the thread
 * that reads it. */
export function projectLabel(value: string | null, thread: ThreadProject, registry: ProjectRegistry): string {
  if (value === null) return "project: no project";
  const name = projectName(value, registry);
  if (thread.kind === "none") return `project: ${name} (this thread has not delegated in a project yet)`;
  if (thread.kind === "one") return `project: ${name} (${thread.project === value ? "this thread's project" : "another project"})`;
  return `project: ${name} (this thread has delegated in several projects: ${namesOf(thread.projects, registry)})`;
}

/** Each run's label relative to `threadId`, read in two queries. */
export function projectLabels(runs: RunProjectStore, registry: ProjectRegistry, threadId: string | null, runIds: readonly string[]): Map<string, string> {
  const projects = runs.projectsOf(runIds);
  const thread = threadProject(runs, threadId);
  return new Map(runIds.map((id) => [id, projectLabel(projects.get(id) ?? null, thread, registry)]));
}

/** One run's label relative to the thread that asked for it: what its
 * result card and review chain report say. */
export function requesterProjectLine(runs: RunProjectStore, registry: ProjectRegistry): (run: Pick<Run, "id" | "requester">) => string {
  return (run) => projectLabels(runs, registry, run.requester?.threadId ?? null, [run.id]).get(run.id)!;
}

const runCount = (count: number) => (count === 0 ? "no runs" : `${count} run${count === 1 ? "" : "s"}`);

/** `list_runs`' first line: the asker's runs per registered project, the
 * thread's own project first, so a project with none is hard to miss; then
 * runs in no project, and runs whose project is no longer registered, so
 * the parts add up to every run the asker may read. */
export function projectCountLine(counts: ReadonlyMap<string | null, number>, thread: ThreadProject, registry: ProjectRegistry): string {
  const registered = [...registry.list()];
  const mine = new Set(thread.kind === "one" ? [thread.project] : thread.kind === "several" ? thread.projects : []);
  const ordered = [...registered.filter((project) => mine.has(project.id)), ...registered.filter((project) => !mine.has(project.id))];
  const known = new Set(registered.map((project) => project.id));
  let none = 0;
  let unregistered = 0;
  let total = 0;
  for (const [project, count] of counts) {
    total += count;
    if (project === null) none += count;
    else if (!known.has(project)) unregistered += count;
  }
  const parts = [
    ...ordered.map((project) => `${project.name}: ${runCount(counts.get(project.id) ?? 0)}`),
    ...(none ? [`no project: ${runCount(none)}`] : []),
    ...(unregistered ? [`unregistered or removed: ${runCount(unregistered)}`] : []),
  ];
  const head = `Runs per project (${runCount(total)} in all)`;
  return parts.length ? `${head}: ${parts.join(" · ")}${registered.length ? "" : "; no project is registered"}` : `${head}; no project is registered.`;
}

/** The link fields a run may name, as the lead wrote them. */
export type LinkField = "previous_run" | "related_run" | "related_run (fixes_related)";

/** Why a new run in `newProject` may not name `runId` (in `oldProject`),
 * or null when it may: both sides have a project and they differ. A side
 * with no project links to any run. */
export function crossProjectRefusal(field: LinkField, runId: string, newProject: string | null, oldProject: string | null, registry: ProjectRegistry): string | null {
  if (newProject === null || oldProject === null || newProject === oldProject) return null;
  const old = projectName(oldProject, registry);
  const mine = projectName(newProject, registry);
  return `${field} ${runId} is in project ${old}, and this work is in project ${mine}: a run counts only in its own project. Name a run of ${mine}, or leave ${field.split(" ")[0]} out and delegate the work in ${mine} afresh.`;
}

/** What check_delegation names for a delegate task: the project of the
 * delegated run that owns the task's thread, relative to the asking thread.
 * The thread is the one the task runs in, else the one opened for it (a
 * task record's openedBy.delegationId); empty when no delegated run owns
 * it. */
export function taskProject(runs: Pick<RunStore, "threadDelegations" | "threadRunProjects">, registry: ProjectRegistry, askingThreadId: string, taskId: string,
  tasks: ReadonlyArray<{ threadId: string; openedBy?: { delegationId?: string } | null }>, threadId?: string): { project?: string } {
  const thread = threadId ?? tasks.find((task) => task.openedBy?.delegationId === taskId)?.threadId;
  const label = thread ? threadLabels(runs, registry, askingThreadId, [thread]).get(thread) : undefined;
  return label ? { project: label } : {};
}

/** The project a room ask's fix mark is checked against: the asking
 * thread's single project; none when the thread has delegated in no
 * project. A thread in several projects may name a run in any of them. */
export function askFixRefusal(runs: Pick<RunStore, "threadRunProjects" | "project">, registry: ProjectRegistry, threadId: string, fixesRunId: string): string | null {
  const thread = threadProject(runs, threadId);
  const old = runs.project(fixesRunId);
  if (thread.kind === "none" || old === null) return null;
  if (thread.kind === "one") return crossProjectRefusal("related_run (fixes_related)", fixesRunId, thread.project, old, registry);
  if (thread.projects.includes(old)) return null;
  return `related_run (fixes_related) ${fixesRunId} is in project ${projectName(old, registry)}, and this thread works in ${namesOf(thread.projects, registry)}: a run counts only in its own project.`;
}
