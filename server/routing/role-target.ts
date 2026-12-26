// Delegating to a role (P1-15, owner-questions A4 question 7): the lead names
// a role instead of a bot, and Hattera picks a bot that serves it.
//
// Rules:
// - Only the role's usable bots (usableRoleBots): bound by the owner
//   (bot_roles), existing, not hidden, never the lead itself, and only
//   those the lead may reach (the runtime's access check, the same one
//   start_thread makes); and for a check of work, never a bot that took
//   part in making it. The same rule decides which bots a review chain's
//   review may go to (review-start.ts) and which bots a run queued on a
//   role may start on (the runtime's queue drain), so all three agree.
// - Most free capacity first (slots the bot has left after its running
//   threads and the handoffs already waiting for it), then the fewest runs
//   today, then the bot id, so the same state gives the same pick.
// - No bot free (`queued`): the run waits on the role in the durable
//   capacity queue (P2-12, queue.ts), not on one bot, and the first bound
//   bot to free a slot takes it.
import type { RolePolicy } from "../../shared/routing.ts";
import type { Run } from "./runs.ts";

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** Why the requester may not hand this bot work, or null when it may. It
 * must refuse a bot that is gone or hidden (the runtime's
 * peerHandoffRefusal does). */
export type RoleBotRefusal = (botId: string) => string | null;

/** The role's bound bots a requester may hand work to now, and why each
 * other bound bot may not. */
export interface UsableRoleBots {
  usable: string[];
  refused: { botId: string; why: string }[];
}

/** The one rule for which of a role's bots Hattera may pick for a
 * requester (reviewer lookup plan 4.1): bound to the role, not the
 * requester itself, and `refusal` lets the requester reach it (which
 * refuses a bot that is gone or hidden). `makers`: when the run is a check
 * of work, the bots that took part in making it (independence.ts); none of
 * them checks it. The bound order is kept. */
export function usableRoleBots(role: Pick<RolePolicy, "bots">, requesterBotId: string, refusal: RoleBotRefusal, makers: readonly string[] = []): UsableRoleBots {
  const usable: string[] = [];
  const refused: { botId: string; why: string }[] = [];
  for (const botId of new Set(role.bots)) {
    if (botId === requesterBotId) continue;
    const why = makers.includes(botId) ? MADE_THE_WORK : refusal(botId);
    if (why === null) usable.push(botId);
    else refused.push({ botId, why });
  }
  return { usable, refused };
}

/** Why a bot that took part in making the work does not check it. */
export const MADE_THE_WORK = "it did the work, and nobody checks their own work";

export interface RoleBotInput {
  role: RolePolicy;
  leadBotId: string;
  /** The bots that made the work this run checks (usableRoleBots). */
  makers?: readonly string[];
  /** Why the lead may not hand this bot work, or null when it may
   * (usableRoleBots' refusal). */
  access: RoleBotRefusal;
  /** Slots free now: the bot's limit less its running threads and waiting
   * handoffs. Zero or below means the run would wait. */
  free(botId: string): number;
  runsToday(botId: string): number;
}

/** The bot a role-addressed run goes to now, or `queued` when every bound
 * bot is at capacity (the bot named is then only the least loaded). */
export function pickRoleBot(input: RoleBotInput): Parsed<{ botId: string; queued: boolean }> {
  const { role } = input;
  const { usable, refused } = usableRoleBots(role, input.leadBotId, input.access, input.makers);
  if (!usable.length && !refused.length) {
    return { ok: false, error: `Assign a bot to this role first: no bot serves the role ${role.roleId}. The owner binds bots to roles in Settings; or name a teammate with bot_id.` };
  }
  const reachable = usable.map((botId) => ({ botId, free: input.free(botId), today: input.runsToday(botId) }));
  if (!reachable.length) {
    return { ok: false, error: `No bot that serves the role ${role.roleId} can take this run from you: ${refused.map((bot) => `${bot.botId} (${bot.why})`).join(", ")}. Name a teammate with bot_id, or ask the owner to bind one you can reach.` };
  }
  reachable.sort((a, b) => b.free - a.free || a.today - b.today || (a.botId < b.botId ? -1 : a.botId > b.botId ? 1 : 0));
  const chosen = reachable[0]!;
  return { ok: true, value: { botId: chosen.botId, queued: chosen.free <= 0 } };
}

/** Delegated runs per bot since local midnight of `now`. */
export function runsTodayOf(runs: readonly Run[], now: number): (botId: string) => number {
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const counts = new Map<string, number>();
  for (const run of runs) {
    if (run.kind !== "delegation" || run.botId === null || run.createdAt < midnight.getTime()) continue;
    counts.set(run.botId, (counts.get(run.botId) ?? 0) + 1);
  }
  return (botId) => counts.get(botId) ?? 0;
}
