// Routed hand-offs (F1, rnd/benchmark-fixes-plan.md): while the routing
// spine is on, a hand-off to a teammate that serves a routing role is routed,
// whichever tool sent it and whatever it asks (work or a question: the
// owner's decision). Policy follows the target, not the tool.
//
// Rules:
// - A routing role is any role the teammate is bound to except the lead
//   role: the lead is never routed (lead.ts). A teammate bound to no other
//   role keeps the plain chat path.
// - A teammate that serves one routing role is handed work as that role. One
//   that serves several is handed work only as the role the sender names
//   (`role`); with none named the hand-off is refused, naming its roles.
//   Hattera never guesses which role the work serves.
// - handoffRoleFor is the one decision. runtime.ts calls it at the one
//   admission point every bot-to-bot hand-off goes through (routeHandoff,
//   for coordinate_bots, send_to_bot, start_thread, delegate_bot and
//   ask_bot), and again where queued hand-offs are dispatched, so a caller
//   that skipped admission is refused, never run unrouted.
// - In a room the hand-off is the room's ask (room-asks.ts): a room_turn
//   run on the routed selection, as a lead's ask in a task thread is.
// - Outside a room it is a delegated run (delegate-internal.ts handOff):
//   its route decision at the level of the work, its own thread frozen on the
//   routed model, the review chain under the role's assurance, and its
//   result back to the sender as delegate's is.
// - A refusal (no role named, no model that can run, a source that may not
//   delegate) goes back to the sender and nothing is sent; the teammate's
//   own chat model is never used instead.
import type { RolePolicy } from "../../shared/routing.ts";
import type { Decision } from "./decisions.ts";
import type { DelegateRequest } from "./delegate.ts";
import { LEAD_ROLE } from "./roles.ts";
import type { AskRouting } from "./room-asks.ts";

/** The routing roles `botId` serves: every role it is bound to but lead. */
export function routingRolesOf(botId: string, roles: readonly RolePolicy[]): RolePolicy[] {
  return roles.filter((role) => role.roleId !== LEAD_ROLE && role.bots.includes(botId));
}

/** How a hand-off to one teammate goes. */
export type HandoffRole =
  | { kind: "plain" }
  | { kind: "routed"; role: RolePolicy }
  | { kind: "refused"; error: string };

/** The routing role a hand-off to the teammate serves (`asked`: the role the
 * sender named, if any). A teammate with no routing role is plain, whatever
 * was named. Pure. */
export function handoffRoleFor(bot: { id: string; name: string }, roles: readonly RolePolicy[], asked?: string): HandoffRole {
  const served = routingRolesOf(bot.id, roles);
  if (!served.length) return { kind: "plain" };
  const ids = served.map((role) => role.roleId).sort();
  if (asked) {
    const named = served.find((role) => role.roleId === asked);
    return named ? { kind: "routed", role: named } : { kind: "refused", error: `${bot.name} does not serve role ${asked}; it serves ${ids.join(", ")}. Give one of those as role.` };
  }
  if (served.length === 1) return { kind: "routed", role: served[0]! };
  return { kind: "refused", error: `${bot.name} serves several routing roles (${ids.join(", ")}): give role, the one this hand-off serves. Nothing was sent.` };
}

/** What a routed hand-off's brief says is done when the sender gave no
 * done check of its own: a hand-off's message is its whole brief. */
export const HANDOFF_DONE_CHECK = "You answered or finished what the goal asks, and said what you checked and how.";

const TITLE_MAX = 80;

/** A hand-off as delegate takes it: the teammate, the role it serves, the
 * message as the brief's goal, what the sender settled with it, the run it
 * redoes (rework), and the routing fields the sender gave (difficulty,
 * selection, reason, risk and fix mark). */
export function handoffRequest(input: { botId: string; roleId: string; title: string; message: string; decisions?: readonly Decision[]; routing?: AskRouting | null; previousRun?: string }): DelegateRequest {
  const title = input.title.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX) || "Hand-off";
  const routing = input.routing ?? null;
  return {
    toBotId: input.botId,
    role: input.roleId,
    title,
    brief: { goal: input.message, doneCheck: HANDOFF_DONE_CHECK, ...(input.decisions?.length ? { decisions: [...input.decisions] } : {}) },
    ...(input.previousRun ? { previousRun: input.previousRun } : {}),
    ...(routing?.difficulty ? { difficulty: routing.difficulty } : {}),
    ...(routing?.difficultyReason ? { difficultyReason: routing.difficultyReason } : {}),
    ...(routing?.selection ? { selection: routing.selection } : {}),
    ...(routing?.reason ? { reason: routing.reason } : {}),
    ...(routing?.risk ? { risk: routing.risk.risk, ...(routing.risk.reason ? { riskReason: routing.risk.reason } : {}) } : {}),
    ...(routing?.fixesRunId ? { relatedRun: routing.fixesRunId, fixesRelated: true as const } : {}),
  };
}

/** The routed run a hand-off with rework=true redoes: the latest run the
 * sender handed this teammate from this conversation. */
export function reworkTarget<R extends { createdAt: number; botId: string | null; requester: { botId?: string | null; threadId: string | null } | null; parentRunId: string | null }>(
  runs: readonly R[], senderId: string, senderThreadId: string, targetId: string): R | null {
  return runs.filter((run) => run.botId === targetId && run.parentRunId === null && run.requester?.botId === senderId && run.requester.threadId === senderThreadId)
    .sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;
}

/** The routed run a hand-off goes on from when it names that run's thread
 * (server/job-threads.ts), or null: `run` is the one that owns the thread,
 * and only the bot that handed it to this teammate goes on from it. */
export function continuedRun<R extends { botId: string | null; requester: { botId?: string | null } | null; parentRunId: string | null }>(run: R | null, senderId: string, targetId: string): R | null {
  return run && run.botId === targetId && run.parentRunId === null && run.requester?.botId === senderId ? run : null;
}

export const reworkNothingText = (name: string) =>
  `rework=true redoes the last routed run you handed ${name} from this conversation, and there is none: send it without rework.`;

/** Why a hand-off repeats one already under way, or null: the same message
 * to the same teammate from the same conversation while its run is live. */
export function liveDuplicateText<R extends { status: string; brief: { brief: { goal: string } } | null; id: string }>(name: string, sameSource: readonly R[], message: string): string | null {
  const live = sameSource.find((run) => ["queued", "running", "waiting"].includes(run.status) && run.brief?.brief.goal === message);
  return live ? `already sent: ${name}'s run ${live.id} on this message is still ${live.status}; its result will wake you. Nothing new was sent.` : null;
}

/** The folder of start_thread or send_to_bot is the teammate's own sidebar
 * folder; a routed hand-off runs in its run's own thread. */
export const ROUTED_FOLDER_TEXT = "folder files a plain thread in the teammate's sidebar, and this hand-off is routed as a run in its own thread: leave folder out (the run's project comes from delegate's project field).";

/** A room reply's @mentions (F1): the mentioned members that serve a routing
 * role are handed off as room asks; the others keep the mention's own turn.
 * Pure; the order of `mentioned` is kept in both lists. */
export function splitMentionHandoffs<B extends { id: string }>(mentioned: readonly B[], roles: readonly RolePolicy[]): { routed: B[]; plain: B[] } {
  const routed = mentioned.filter((bot) => routingRolesOf(bot.id, roles).length > 0);
  return { routed, plain: mentioned.filter((bot) => !routed.includes(bot)) };
}

/** The room's line when a reply's mention of routing-role members is not
 * followed: why, and the way to hand the work off. */
export const mentionNotFollowedText = (speaker: string, names: readonly string[], why: string) =>
  `${speaker}'s mention of ${names.join(", ")} was not followed: ${why.replace(/\s*Nothing was sent\.?$/, "")} Hand it off with coordinate_bots (with role when a teammate serves several).`;

/** Why an external runtime (a bot's engine outside this server, which
 * polls check_delegation for what it hands off) may not hand work to a
 * teammate that serves a routing role: Hattera hands such a teammate work
 * only as a routed run, and a routed run reports to its requester's
 * conversation on this server, which an external runtime does not have. */
export const externalRoutedRefusal = (name: string) =>
  `Nothing was sent. ${name} serves a routing role, so Hattera hands it work only as a routed run, and a routed run cannot report back to an external runtime: ask the owner to hand it on from a Hattera conversation, or hand it to a teammate with no routing role.`;
