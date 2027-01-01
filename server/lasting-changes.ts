// What a bot may change for good, by who started the turn it is in.
//
// One table: a row per tool that writes something lasting, a column per kind
// of turn. The internal routes ask it (runtime.ts), so a new tool, a new
// engine or a rewritten prompt cannot go round it, and a test fails when a
// tool of the catalog stands on neither list below.
//
// The kind of turn comes from the harness's own record of who started it
// (peer-provenance.ts), never from model text:
// - person:   the person's own line started it, and nothing else came in;
// - mixed:    the person's, but another bot's words came in while it ran, or
//             a bot handed it over for the person. Until their next line;
// - unproven: a room, or a line through the local API: maybe the person,
//             but nothing shows it;
// - outside:  a schedule's or webhook's run, a guest, a relayed line, an
//             external runtime, and every turn whose record is lost.

import { peerName } from "./peer-roster.ts";
import type { WorkOrigin } from "./peer-provenance.ts";

export type TurnKind = "person" | "mixed" | "unproven" | "outside";

/** yes: as the tool always worked (applied, or shown on its card).
 * checked: saved, checked, and only then used, with a notice and Undo; the
 * person is not waited for (checked-changes.ts).
 * kept-off: saved, but only so that it stays off until the person says so.
 * no: refused, with a sentence the bot can pass on. */
export type LastingAnswer = "yes" | "checked" | "kept-off" | "no";

export interface LastingChange {
  answers: Record<TurnKind, LastingAnswer>;
  /** The internal routes that carry the tool out. */
  routes: readonly string[];
  /** For a tool every kind of turn may use: what bounds it instead. */
  boundedBy?: string;
}

/** The person's own turn as ever; a room's and a mixed turn's only once it
 * passed a check; never one that started outside. */
const CHECKED: LastingChange["answers"] = { person: "yes", mixed: "checked", unproven: "checked", outside: "no" };
/** A new tool server is saved switched off, whoever asks for it. */
const SAVED_OFF: LastingChange["answers"] = { person: "yes", mixed: "yes", unproven: "yes", outside: "no" };
const ALWAYS: LastingChange["answers"] = { person: "yes", mixed: "yes", unproven: "yes", outside: "yes" };

export const LASTING_CHANGES: Readonly<Record<string, LastingChange>> = {
  propose_routine: {
    answers: { person: "yes", mixed: "kept-off", unproven: "no", outside: "no" },
    routes: ["/api/internal/routine-requests"],
  },
  propose_routine_action: {
    answers: { person: "yes", mixed: "no", unproven: "no", outside: "no" },
    routes: ["/api/internal/routine-requests"],
  },
  skill_manage: { answers: CHECKED, routes: ["/api/internal/skills/stage"] },
  propose_profile: { answers: CHECKED, routes: ["/api/internal/profile-requests"] },
  propose_model: { answers: CHECKED, routes: ["/api/internal/model-requests"] },
  add_mcp_server: { answers: SAVED_OFF, routes: ["/api/internal/mcp-servers"] },
  create_bot: { answers: CHECKED, routes: ["/api/internal/create-bot"] },
  propose_team_setup: { answers: CHECKED, routes: ["/api/internal/team-setup-requests"] },
  propose_bot_deletion: { answers: CHECKED, routes: ["/api/internal/bot-deletion-requests"] },
  create_room: { answers: CHECKED, routes: ["/api/internal/create-room"] },
  manage_room: { answers: CHECKED, routes: ["/api/internal/manage-room"] },

  memory_update: { answers: ALWAYS, routes: ["/api/internal/memory"], boundedBy: "memory's own rules and its journal, with Undo" },
  memory_log: { answers: ALWAYS, routes: ["/api/internal/memory/log"], boundedBy: "memory's own rules and its journal, with Undo" },
  knowledge_note: { answers: ALWAYS, routes: ["/api/internal/knowledge/note"], boundedBy: "this conversation only, else the owner's review list" },
  propose_team_memory: { answers: ALWAYS, routes: ["/api/internal/team-memory"], boundedBy: "a workspace admin's card" },
  propose_checks: { answers: ALWAYS, routes: ["/api/internal/propose-checks"], boundedBy: "the owner's approval on the project page" },
  request_credential: { answers: ALWAYS, routes: ["/api/internal/request-credential"], boundedBy: "the person types the secret on a secure card" },
  create_room_thread: { answers: ALWAYS, routes: ["/api/internal/room-threads"], boundedBy: "the room's lead, for one piece of work" },
  update_task_card: { answers: ALWAYS, routes: ["/api/internal/room-threads/:id/card"], boundedBy: "the room's lead, for one piece of work" },
  close_room_thread: { answers: ALWAYS, routes: ["/api/internal/room-threads/:id/close"], boundedBy: "the person can reopen it" },
  close_discussion: { answers: ALWAYS, routes: ["/api/internal/room-threads/:id/discussion"], boundedBy: "the room's lead, for one piece of work" },
  close_thread: { answers: ALWAYS, routes: ["/api/internal/threads/:id/close"], boundedBy: "nothing is deleted; the person can reopen it" },
};

/** Every other tool: it reads, answers here, or hands work on, and what the
 * work handed on may change is asked again in its own turn. */
export const NOTHING_LASTING: ReadonlySet<string> = new Set([
  "list_bots", "list_rooms", "list_room_targets", "list_threads", "list_routines", "list_runs", "get_run", "list_team_setup",
  "list_shared_computers", "skills_list", "session_search", "session_read", "tool_result_read", "knowledge_search", "knowledge_get",
  "check_delegation", "wait_delegation", "route_preview",
  "create_options_card", "attach_file", "send_voice_note", "post_to_room",
  "ask_bot", "delegate_bot", "delegate", "coordinate_bots", "start_thread", "send_to_bot", "retry_thread", "stop_thread", "cancel_request",
  "submit_result", "run_checks", "integrate", "request_review", "run_helpers",
  "select_computer", "shared_computer", "vm_exec",
]);

/** The kind of a turn from its record. `room`: it runs in a room, where no
 * line is proven to be the person's. `mixed`: other words came in. */
export function kindOfTurn({ origin, room, mixed }: { origin: WorkOrigin; room: boolean; mixed: boolean }): TurnKind {
  if (origin.kind === "outside") return origin.unproven ? "unproven" : "outside";
  if (room) return "unproven";
  return mixed ? "mixed" : "person";
}

/** Whether a change is made, and how; or why not. */
export type LastingVerdict = { ok: true; off: boolean; checked?: true } | { ok: false; error: string };

export interface TurnStanding {
  kind: TurnKind;
  /** The bot whose words came in, when one is known. */
  by?: string;
}

/** Why a mixed turn is not simply the person's, as the bot can say it. */
export function mixedReason(by?: string): string {
  return by ? `${peerName(by)}'s message came in meanwhile.` : "Not all of this came from you directly.";
}

/** What the bot is told, and can pass on as it stands. */
function refusal({ kind, by }: TurnStanding): string {
  if (kind === "mixed") {
    return `${mixedReason(by)} Say it once more and I'll do it. (Not done: tell the person this in your reply, and do not try another way.)`;
  }
  return "Ask me with a new message in our own chat. (Not done: only a new message the person writes there can change this. Tell them so, and do not try another way.)";
}

export function mayChange(tool: string, standing: TurnStanding): LastingVerdict {
  // a tool without a row changes nothing for good until it has one
  const answer = LASTING_CHANGES[tool]?.answers[standing.kind] ?? "no";
  return answer === "no" ? { ok: false, error: refusal(standing) } : { ok: true, off: answer === "kept-off", ...(answer === "checked" ? { checked: true as const } : {}) };
}

export type RoutineChangeAction = "create" | "update" | "pause" | "resume" | "run_now" | "delete";

/** A change to a routine. One that is off stays off through an update, so
 * that counts as saving it, not as changing one that runs. */
export function mayChangeRoutine(action: RoutineChangeAction, isOff: boolean, standing: TurnStanding): LastingVerdict {
  return mayChange(action === "create" || (action === "update" && isOff) ? "propose_routine" : "propose_routine_action", standing);
}

/** The tool a POST to an internal route carries out, when the table alone
 * decides it. Routines also depend on the action: mayChangeRoutine. */
const TOOL_BY_ROUTE = new Map(Object.entries(LASTING_CHANGES)
  .filter(([, change]) => !change.boundedBy && !change.routes.includes("/api/internal/routine-requests"))
  .flatMap(([tool, change]) => change.routes.map((route) => [route, tool] as const)));

export function lastingToolAt(method: string | undefined, path: string): string | undefined {
  return method === "POST" ? TOOL_BY_ROUTE.get(path) : undefined;
}
