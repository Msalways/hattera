// Who takes over the work in a group message, and where it is done.
//
// A room is where people talk, and a message there opens no thread by itself.
// Only longer work runs in one (job-threads.ts): the thread of the job it
// belongs to, else a new one. Its result comes back to the room. One bot
// takes a piece of work over, so two never start the same one.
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
  // Brought in by the one who took the work over: it was told what for.
  if (takers.has(botId) && !round.some((bot) => bot.id === botId)) return "";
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
export const ROOM_JOB_RULE = "This room is where people talk, and most messages need no thread. Answer here: questions, updates, opinions, decisions, and small things you can do in a few steps. Only longer work runs in a thread, and its result comes back here. Look first at the jobs named with the message (older ones: list_threads): a change, a fix or a follow-up to one of them goes on in that job's thread, by its thread_id, with everything the message says about it in one request. Start a new job, with job=true, only for longer work that belongs to none of them. If it is not clear which job is meant, ask. To take work on, say so in one line, call coordinate_bots with your own id in bot_ids, or a teammate's id when it is theirs, and end your turn; do not do that work in this room.";

/** The bots that keep a room's bulletin current: the members that lead, else
 * the one chosen to answer there. None in a room with neither: then only the
 * person writes it. Pure. */
export function roomKeepers(memberIds: readonly string[], isLead: (botId: string) => boolean, chosen?: string): Set<string> {
  const leads = memberIds.filter(isLead);
  return new Set(leads.length ? leads : chosen !== undefined && memberIds.includes(chosen) ? [chosen] : []);
}

/** What a room's keeper is told. What belongs in the bulletin is its call. */
export const roomKeeperRule = (roomId: string) =>
  `You keep this room's bulletin: what everyone who works here must know. When something that stays true changes, update it with manage_room (room_id ${JSON.stringify(roomId)}, action set_bulletin, the whole new text, kept short). Decide yourself what belongs there. When a change is critical enough that the person should decide, do not make it: say in the room what you would change and why, and leave it to them.`;

/** What a job's own thread is told of the room it came from. "" with nothing
 * to tell. Pure. */
export function jobRoomPrompt(room: { name: string; bulletin: string }, keeperRule = ""): string {
  const bulletin = room.bulletin.trim();
  if (!bulletin && !keeperRule) return "";
  return `\n\nThis conversation is work from the room ${JSON.stringify(room.name)}.${bulletin ? ` Room bulletin (shared instructions for everyone):\n${bulletin}` : ""}${keeperRule ? `\n${keeperRule}` : ""}`;
}
