// Check commands a delegated worker proposes (propose_checks, 0080) for a
// component with none, and the owner's decision on them.
//
// `integrate` merges into a component with no check commands unchecked, so
// the lead re-ran the tests itself and then had QA run them again. The
// worker that just ran a command that checks its work proposes it; the
// owner approves it in Settings, Projects.
//
// Rules:
// - A proposal is stored, never run. run_checks runs only the project
//   record's own argument lists (invariant 13); a proposed command gets
//   there only when the owner approves it, through the project store's own
//   edit path (editComponent), which checks it again.
// - Each command passes the project store's own check (projectCommandSchema,
//   checkCommands). An empty list is refused, and so is a command the
//   component already has, one listed twice, or one this run already
//   proposed.
// - Proposals are kept side by side. The same command from another run is a
//   proposal of its own: how many workers named a command is what tells the
//   owner it is the component's, not one task's (server/needs-you/
//   check-setup.ts counts them).
// - Approving adds the commands the component does not have by then, and
//   closes with it every waiting proposal that has nothing left to add;
//   dismissing closes the proposal. Each happens once.
import type { DatabaseSync } from "node:sqlite";

import { ulid } from "../hdb/ulid.ts";
import { inTransaction } from "../routing/transaction.ts";
import type { CheckProposalView, ProjectCommand, ProjectCommandKind } from "../../shared/projects.ts";
import { checkCommands, ProjectError, projectCommandSchema, type ProjectStore } from "./projects.ts";

/** Commands one proposal holds at most. */
export const MAX_PROPOSED_COMMANDS = 10;
const MAX_WHY = 300;

/** One proposed command: the project store's command and why it checks the
 * work. */
export type ProposedCommand = ProjectCommand & { why: string };

/** propose_checks' body (camelCase), as agents-call.ts sends it. */
export interface ProposeChecksAsk {
  project: string;
  component?: string;
  commands: { kind: ProjectCommandKind; argv: string[]; why: string }[];
}

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseProposeChecks(body: unknown): Parsed<ProposeChecksAsk> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "send a JSON object" };
  const raw = body as Record<string, unknown>;
  const project = typeof raw.project === "string" ? raw.project.trim() : "";
  if (!project) return { ok: false, error: "project is required: the project's id or name" };
  if (raw.component !== undefined && (typeof raw.component !== "string" || !raw.component.trim())) return { ok: false, error: "component is a component id" };
  const commands = raw.commands;
  if (!Array.isArray(commands) || commands.length === 0) return { ok: false, error: "commands is a list of at least one {kind, argv, why}" };
  if (commands.length > MAX_PROPOSED_COMMANDS) return { ok: false, error: `propose at most ${MAX_PROPOSED_COMMANDS} commands at once` };
  const parsed: ProposeChecksAsk["commands"] = [];
  for (const [index, item] of commands.entries()) {
    const entry = (item && typeof item === "object" && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
    const why = typeof entry.why === "string" ? entry.why.trim() : "";
    if (!why || why.length > MAX_WHY) return { ok: false, error: `commands[${index}].why says in one line of at most ${MAX_WHY} characters what the command checks` };
    const command = projectCommandSchema.safeParse({ kind: entry.kind, cmd: entry.argv });
    if (!command.success) {
      return { ok: false, error: `commands[${index}] is {kind, argv, why}: kind one of build, test, lint, typecheck, check, and argv the program and its arguments as a list of strings, never one shell string (${command.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")})` };
    }
    parsed.push({ kind: command.data.kind, argv: command.data.cmd, why });
  }
  return { ok: true, value: { project, ...(typeof raw.component === "string" ? { component: raw.component.trim() } : {}), commands: parsed } };
}

/** What makes two commands the same, everywhere here: the kind, the folder
 * and the argument list. The kind counts, since it decides when a command
 * runs: approving one as `lint` does not make it a `test`. */
const commandKey = (command: Pick<ProjectCommand, "kind" | "cmd" | "cwdRel">) => JSON.stringify([command.kind, command.cwdRel, command.cmd]);
const sameCommand = (a: Pick<ProjectCommand, "kind" | "cmd" | "cwdRel">, b: Pick<ProjectCommand, "kind" | "cmd" | "cwdRel">) => commandKey(a) === commandKey(b);
const commandText = (command: Pick<ProjectCommand, "kind" | "cmd">) => `${command.kind}: ${command.cmd.join(" ")}`;

/** The distinct commands in these proposals, the most proposed first (then
 * the earliest), each with how many of the proposals hold it. */
export function distinctCommands(proposals: readonly CheckProposalView[]): { kind: ProjectCommandKind; cmd: string[]; times: number }[] {
  const found = new Map<string, { kind: ProjectCommandKind; cmd: string[]; times: number }>();
  // A proposal never lists a command twice (propose), so this counts proposals.
  for (const command of proposals.flatMap((proposal) => proposal.commands)) {
    const key = commandKey(command);
    found.set(key, { kind: command.kind, cmd: command.cmd, times: (found.get(key)?.times ?? 0) + 1 });
  }
  return [...found.values()].sort((a, b) => b.times - a.times);
}

interface ProposalRow {
  id: string;
  project_id: string;
  component_id: string;
  run_id: string;
  bot_id: string;
  commands_json: string;
  created_at: number;
  status: CheckProposalView["status"];
  decided_at: number | null;
}

const toView = (row: ProposalRow): CheckProposalView => ({
  id: row.id,
  projectId: row.project_id,
  componentId: row.component_id,
  runId: row.run_id,
  botId: row.bot_id,
  commands: JSON.parse(row.commands_json) as ProposedCommand[],
  createdAt: Number(row.created_at),
  status: row.status,
  decidedAt: row.decided_at === null ? null : Number(row.decided_at),
});

export interface CheckProposals {
  /** Stores a pending proposal for the component after the checks above;
   * throws ProjectError with what to change. */
  propose(input: { projectId: string; componentId: string; runId: string; botId: string; commands: ProposeChecksAsk["commands"] }): CheckProposalView;
  get(id: string): CheckProposalView | null;
  /** Pending proposals, oldest first. */
  pending(): CheckProposalView[];
  /** When a worker first proposed commands for the component, whatever the
   * owner decided since; null when none did. */
  firstProposedAt(projectId: string, componentId: string): number | null;
  /** Adds the proposal's commands to its component through the project
   * store, then marks it approved, and with it the waiting proposals whose
   * every command the component now has. */
  approve(id: string): Promise<CheckProposalView>;
  dismiss(id: string): CheckProposalView;
  /** Dismisses those of the component's proposals in `ids` that still wait.
   * Ids, not "every one": a proposal that came in after the owner looked is
   * not dismissed unseen. */
  dismissAll(projectId: string, componentId: string, ids: readonly string[]): void;
}

export function createCheckProposals(deps: { db: DatabaseSync; projects: Pick<ProjectStore, "get" | "editComponent">; now?: () => number }): CheckProposals {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const get = (id: string): CheckProposalView | null => {
    const row = db.prepare("SELECT * FROM check_proposals WHERE id = ?").get(id) as ProposalRow | undefined;
    return row ? toView(row) : null;
  };
  const component = (projectId: string, componentId: string) => {
    const found = deps.projects.get(projectId)?.components.find((candidate) => candidate.componentId === componentId);
    if (!found) throw new ProjectError(404, `there is no component ${componentId} in project ${projectId}`);
    return found;
  };
  // Oldest first by insertion: two proposals in one millisecond have ulids
  // in no particular order.
  const pendingOf = (projectId: string, componentId: string): CheckProposalView[] =>
    (db.prepare("SELECT * FROM check_proposals WHERE project_id = ? AND component_id = ? AND status = 'pending' ORDER BY created_at, rowid").all(projectId, componentId) as unknown as ProposalRow[]).map(toView);
  const open = (id: string): CheckProposalView => {
    const proposal = get(id);
    if (!proposal) throw new ProjectError(404, `there is no check proposal ${id}`);
    if (proposal.status !== "pending") throw new ProjectError(409, `check proposal ${id} is already ${proposal.status}`);
    return proposal;
  };
  const decide = (id: string, status: "approved" | "dismissed"): CheckProposalView => {
    if (!db.prepare("UPDATE check_proposals SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending'").run(status, now(), id).changes) {
      throw new ProjectError(409, `check proposal ${id} was decided meanwhile`);
    }
    return get(id)!;
  };

  return {
    propose({ projectId, componentId, runId, botId, commands }) {
      if (!commands.length) throw new ProjectError(400, "propose at least one command");
      const proposed: ProposedCommand[] = checkCommands(commands.map((command) => ({ kind: command.kind, cmd: command.argv, cwdRel: "" })), componentId)
        .map((command, index) => ({ ...command, why: commands[index]!.why }));
      return inTransaction(db, () => {
        const current = component(projectId, componentId);
        const twice = proposed.find((command, index) => proposed.findIndex((other) => sameCommand(other, command)) !== index);
        if (twice) throw new ProjectError(400, `${commandText(twice)} is listed twice`);
        const had = proposed.find((command) => current.commands.some((existing) => sameCommand(existing, command)));
        if (had) throw new ProjectError(409, `${commandText(had)} is already one of the component's commands`);
        const mine = pendingOf(projectId, componentId).filter((proposal) => proposal.runId === runId);
        const waiting = proposed.find((command) => mine.some((proposal) => proposal.commands.some((other) => sameCommand(other, command))));
        if (waiting) throw new ProjectError(409, `${commandText(waiting)} is already proposed by this run and waits for the owner`);
        const at = now();
        const id = ulid(at);
        db.prepare("INSERT INTO check_proposals (id, project_id, component_id, run_id, bot_id, commands_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(id, projectId, componentId, runId, botId, JSON.stringify(proposed), at);
        return get(id)!;
      });
    },
    get,
    pending() {
      return (db.prepare("SELECT * FROM check_proposals WHERE status = 'pending' ORDER BY created_at, rowid").all() as unknown as ProposalRow[]).map(toView);
    },
    firstProposedAt(projectId, componentId) {
      const { at } = db.prepare("SELECT MIN(created_at) AS at FROM check_proposals WHERE project_id = ? AND component_id = ?").get(projectId, componentId) as { at: number | null };
      return at === null ? null : Number(at);
    },
    async approve(id) {
      const proposal = open(id);
      const current = component(proposal.projectId, proposal.componentId);
      // What the owner added meanwhile is kept, and not added twice.
      const added = proposal.commands.filter((command) => !current.commands.some((existing) => sameCommand(existing, command)))
        .map(({ why: _why, ...command }) => command);
      await deps.projects.editComponent(proposal.projectId, proposal.componentId, { commands: [...current.commands, ...added] });
      const approved = decide(id, "approved");
      const { commands } = component(proposal.projectId, proposal.componentId);
      for (const other of pendingOf(proposal.projectId, proposal.componentId)) {
        if (other.commands.every((command) => commands.some((existing) => sameCommand(existing, command)))) decide(other.id, "approved");
      }
      return approved;
    },
    dismiss(id) {
      open(id);
      return decide(id, "dismissed");
    },
    dismissAll(projectId, componentId, ids) {
      component(projectId, componentId);
      db.prepare(`UPDATE check_proposals SET status = 'dismissed', decided_at = ?
        WHERE project_id = ? AND component_id = ? AND status = 'pending' AND id IN (SELECT value FROM json_each(?))`)
        .run(now(), projectId, componentId, JSON.stringify(ids));
    },
  };
}
