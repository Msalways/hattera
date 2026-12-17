// Delegating to a role (P1-15, owner-questions A4 question 7): the lead names
// a role instead of a bot, and Hattera picks a bot that serves it.
//
// Rules:
// - Only bots the owner bound to the role (bot_roles), never the lead
//   itself, and only those the lead may reach (the runtime's access check,
//   the same one start_thread makes).
// - Most free capacity first (slots the bot has left after its running
//   threads and the handoffs already waiting for it), then the fewest runs
//   today, then the bot id, so the same state gives the same pick.
// - No bot free (`queued`): the run waits on the role in the durable
//   capacity queue (P2-12, queue.ts), not on one bot, and the first bound
//   bot to free a slot takes it.
import type { RolePolicy } from "../../shared/routing.ts";
import type { Run } from "./runs.ts";

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export interface RoleBotInput {
  role: RolePolicy;
  leadBotId: string;
  /** Why the lead may not hand this bot work, or null when it may. */
  access(botId: string): string | null;
  /** Slots free now: the bot's limit less its running threads and waiting
   * handoffs. Zero or below means the run would wait. */
  free(botId: string): number;
  runsToday(botId: string): number;
}

/** The bot a role-addressed run goes to now, or `queued` when every bound
 * bot is at capacity (the bot named is then only the least loaded). */
export function pickRoleBot(input: RoleBotInput): Parsed<{ botId: string; queued: boolean }> {
  const { role } = input;
  const bound = role.bots.filter((botId) => botId !== input.leadBotId);
  if (!bound.length) {
    return { ok: false, error: `Assign a bot to this role first: no bot serves the role ${role.roleId}. The owner binds bots to roles in Settings; or name a teammate with bot_id.` };
  }
  const refused = bound.map((botId) => ({ botId, why: input.access(botId) }));
  const reachable = refused.filter((bot) => bot.why === null).map((bot) => ({ botId: bot.botId, free: input.free(bot.botId), today: input.runsToday(bot.botId) }));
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
