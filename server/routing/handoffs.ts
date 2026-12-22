// Routed hand-offs (F1, rnd/benchmark-fixes-plan.md): while the routing
// spine is on, a hand-off to a teammate that serves a routing role is routed,
// whichever tool sent it (coordinate_bots, send_to_bot, start_thread with a
// teammate) and whatever it asks (work or a question: the owner's decision).
//
// Rules:
// - A routing role is any role the teammate is bound to except the lead
//   role: the lead is never routed (lead.ts). A teammate bound to no other
//   role keeps the plain chat path.
// - A teammate bound to several routing roles is handed work as one of them,
//   chosen by handoffRoleFor: the role that changes code first (writer, then
//   reader, then none), so a builder that also verifies is handed work as a
//   builder; then the role id, so the choice never depends on list order.
// - In a room the hand-off is the room's ask (room-asks.ts): a room_turn
//   run on the routed selection, as a lead's ask in a task thread is.
// - Outside a room it is a delegated run (delegate-internal.ts handOff):
//   its route decision on the role's tier, its own thread frozen on the
//   routed model, the review chain under the role's assurance, and its
//   result back to the sender as delegate's is. Nothing else routes it.
// - A refusal (no role model, no tier, no quota, a source that may not
//   delegate) goes back to the sender and nothing is sent; the teammate's
//   own chat model is never used instead.
import type { RolePolicy, WriterClass } from "../../shared/routing.ts";
import type { DelegateRequest } from "./delegate.ts";
import { LEAD_ROLE } from "./roles.ts";
import type { AskRouting } from "./room-asks.ts";

const WRITER_ORDER: readonly WriterClass[] = ["writer", "reader", "none"];

/** The routing role a hand-off to `botId` serves, or null when the teammate
 * serves none (the plain chat path). Pure. */
export function handoffRoleFor(botId: string, roles: readonly RolePolicy[]): RolePolicy | null {
  const served = roles.filter((role) => role.roleId !== LEAD_ROLE && role.bots.includes(botId));
  if (!served.length) return null;
  const rank = (role: RolePolicy) => {
    const index = WRITER_ORDER.indexOf(role.writerClass);
    return index < 0 ? WRITER_ORDER.length : index;
  };
  return [...served].sort((a, b) => rank(a) - rank(b) || (a.roleId < b.roleId ? -1 : a.roleId > b.roleId ? 1 : 0))[0]!;
}

/** What a routed hand-off's brief says is done when the sender gave no
 * done check of its own: a hand-off's message is its whole brief. */
export const HANDOFF_DONE_CHECK = "You answered or finished what the goal asks, and said what you checked and how.";

const TITLE_MAX = 80;

/** A hand-off as delegate takes it: the teammate, the role it serves, the
 * message as the brief's goal, and the routing fields the sender gave
 * (coordinate_bots' tier, selection, reason, risk and fix mark). */
export function handoffRequest(input: { botId: string; roleId: string; title: string; message: string; routing?: AskRouting | null }): DelegateRequest {
  const title = input.title.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX) || "Hand-off";
  const routing = input.routing ?? null;
  return {
    toBotId: input.botId,
    role: input.roleId,
    title,
    brief: { goal: input.message, doneCheck: HANDOFF_DONE_CHECK },
    ...(routing?.tier ? { tier: routing.tier } : {}),
    ...(routing?.selection ? { selection: routing.selection } : {}),
    ...(routing?.reason ? { reason: routing.reason } : {}),
    ...(routing?.risk ? { risk: routing.risk.risk, ...(routing.risk.reason ? { riskReason: routing.risk.reason } : {}) } : {}),
    ...(routing?.fixesRunId ? { relatedRun: routing.fixesRunId, fixesRelated: true as const } : {}),
  };
}
