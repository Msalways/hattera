// Who takes over the work in a group message, and where it is done.
//
// A room is where people talk; a job runs in a thread of its own
// (job-threads.ts) and its result comes back to the room. One bot takes a
// piece of work over, so two never start the same one.
//
// Rules:
// - A message that names bots: each named bot takes over its own part.
// - A message several bots answer without being named (@everyone, or a room
//   where everyone answers): the room's lead takes the work over, else the
//   first of them. The others give their view and start nothing.
// - A bot the one who took over brings in may take over what it is handed.
// - Which bot is the lead is the caller's: this module knows no team shape.

export interface RoomSpeaker {
  id: string;
  name: string;
}

/** The bots that may take over work in this message, of those answering it.
 * `named`: the ones the message names itself (never @everyone). Pure. */
export function workTakers(round: readonly RoomSpeaker[], named: readonly RoomSpeaker[], isLead: (botId: string) => boolean): Set<string> {
  const own = round.filter((bot) => named.some((other) => other.id === bot.id));
  if (own.length) return new Set(own.map((bot) => bot.id));
  const taker = round.find((bot) => isLead(bot.id)) ?? round[0];
  return new Set(taker ? [taker.id] : []);
}

/** What one of several bots answering a message is told about the work in it;
 * "" when it answers alone. Pure. */
export function workNote(botId: string, round: readonly RoomSpeaker[], takers: ReadonlySet<string>): string {
  if (round.length < 2 || !takers.size) return "";
  const names = round.filter((bot) => takers.has(bot.id)).map((bot) => `@${bot.name}`);
  if (!takers.has(botId)) {
    return `(Several bots answer this message. ${names.join(" and ")} ${names.length > 1 ? "take" : "takes"} over any work in it: give your view if you have something to add, but start no work yourself.)`;
  }
  return names.length > 1
    ? `(This message names several bots. Take over only the part meant for you; if it is not clear whose a part is, it is ${names[0]}'s.)`
    : "(Several bots answer this message. You take over any work in it; the others only give their view.)";
}

/** Why this bot may not start the work in this message. */
export const notTheTaker = (takers: readonly string[]) =>
  `Nothing was sent: ${takers.map((name) => `@${name}`).join(" and ")} ${takers.length > 1 ? "take" : "takes"} over the work in this message, so it is not started twice. Say what you would add in your reply.`;

/** How a room's bots handle work. The same words in every room, on every
 * engine, for any kind of work. */
export const ROOM_JOB_RULE = "This room is where people talk. A job runs in a thread of its own, and its result comes back here. When you are asked for work (anything that makes, changes, runs or checks something, more than an answer), do not do it in this room and do not only promise it: say in one line that you are taking it, then call coordinate_bots with job=true and your own id in bot_ids to do it yourself, or a teammate's id when it is theirs. Send separate jobs separately. A change or question about work already done goes to the thread that did it: give its thread_id, from the jobs named with the message or from list_threads; if it is not clear which work is meant, ask. Then end your turn.";
