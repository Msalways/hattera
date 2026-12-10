// The lead's room thread tools (phase 1b, 1b-02): definitions and calls.
//
//   create_room_thread  open a task, decision or question thread with a card
//   update_task_card    replace an open thread's card
//   close_room_thread   move a thread to the room's Closed list
//   close_discussion    end a thread's discussion: decide, or ask the owner (1b-05)
//
// These four are the lead's whole surface for room threads. They are shown
// only while the harness says so (OMB_TASK_THREADS: features.taskThreads is
// on with the routing spine, and the bot is bound to the lead role); the
// server checks every call again (server/routing/room-thread-internal.ts).
//
// Like agents-catalog.ts, the definitions read no environment. The calls
// turn the harness's answer into one short line for the model.
import type { CatalogProfile } from "./agents-catalog.ts";
import type { Json } from "./agents-client.ts";
import type { ToolCallContext, ToolCallResult } from "./agents-call.ts";
import { TASK_CARD_LIMITS } from "../../shared/routing.ts";

const CARD_SCHEMA = {
  type: "object",
  additionalProperties: false,
  description: "What the thread is for. Speakers in the thread read it first, so keep it current with update_task_card.",
  properties: {
    brief: { type: "string", minLength: 1, maxLength: TASK_CARD_LIMITS.brief, description: "The work or question: goal, scope, the files, constraints." },
    done_check: { type: "string", maxLength: TASK_CARD_LIMITS.doneCheck, description: "How anyone can check the work is done. Required for a task thread." },
    open_questions: {
      type: "array",
      maxItems: TASK_CARD_LIMITS.openQuestions,
      items: { type: "string", maxLength: TASK_CARD_LIMITS.openQuestion },
      description: "Questions still open, one per item.",
    },
  },
  required: ["brief"],
} as const;

export const ROOM_THREAD_TOOLS = [
  {
    name: "create_room_thread",
    description: "Open a thread in a room you lead, for one piece of work that needs its own discussion: a task (with a brief and a done check), a decision or a question. The thread starts with its card and an activity line; no turn starts and the person's view does not move. Ask teammates there afterwards. Use one thread per piece of work, not per message. At most 4 per turn, and 12 open per room: close finished ones first.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        group_id: { type: "string", description: "The room, from list_rooms or list_room_targets. Omit it in a room turn for this room." },
        kind: { type: "string", enum: ["task", "decision", "question"], description: "task = work with a done check; decision = a choice to settle; question = something to find out." },
        title: { type: "string", minLength: 1, maxLength: 80, description: "A short one-line title." },
        card: CARD_SCHEMA,
      },
      required: ["kind", "title"],
    },
  },
  {
    name: "update_task_card",
    description: "Replace the card of an open thread in a room you lead, when its brief, done check or open questions change. Send the whole card. A closed thread refuses it: the person can reopen it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        thread_id: { type: "string", description: "The thread, as create_room_thread returned it." },
        card: CARD_SCHEMA,
      },
      required: ["thread_id", "card"],
    },
  },
  {
    name: "close_room_thread",
    description: "Close a finished or abandoned thread in a room you lead. It moves to the room's Closed list with your note; the person can reopen it. Refused while a turn runs in it.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        thread_id: { type: "string", description: "The thread, as create_room_thread returned it." },
        note: { type: "string", maxLength: TASK_CARD_LIMITS.closeNote, description: "One line: the outcome, or why it stopped." },
      },
      required: ["thread_id"],
    },
  },
  {
    name: "close_discussion",
    description: "End the discussion in a task, decision or question thread you lead. decided: your decision is posted as your message and kept as the thread's decision. ask_owner: your question is posted and the person is notified; their reply comes to you. A discussion has 3 rounds of asks; decide as soon as the evidence allows.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        thread_id: { type: "string", description: "The thread." },
        outcome: { type: "string", enum: ["decided", "ask_owner"] },
        text: { type: "string", minLength: 1, maxLength: TASK_CARD_LIMITS.discussionOutcome, description: "The decision and why, or the question for the person." },
      },
      required: ["thread_id", "outcome", "text"],
    },
  },
];

const NAMES = new Set(ROOM_THREAD_TOOLS.map((tool) => tool.name));

/** The tools a turn is shown: all four while the harness mounts them. */
export function roomThreadTools(profile: CatalogProfile): typeof ROOM_THREAD_TOOLS {
  return profile.taskThreads === true && profile.routingSpine === true ? ROOM_THREAD_TOOLS : [];
}

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

/** The card as the harness takes it. */
function cardBody(value: unknown): Record<string, unknown> | undefined {
  const card = object(value);
  if (!card) return undefined;
  return { brief: card.brief, doneCheck: card.done_check, openQuestions: card.open_questions };
}

const short = (value: unknown) => String(value ?? "").slice(0, 80);

/** Carries out one of these tools, or null for any other name. */
export async function callRoomThreadTool(name: string, args: Json, context: ToolCallContext): Promise<ToolCallResult | null> {
  if (!NAMES.has(name)) return null;
  const { apiResponse } = context.client;
  if (name === "create_room_thread") {
    const card = cardBody(args.card);
    const { ok, body: r } = await apiResponse("/api/internal/room-threads", { method: "POST", body: JSON.stringify({
      ...(typeof args.group_id === "string" && args.group_id.trim() ? { groupId: args.group_id.trim() } : {}),
      kind: args.kind, title: args.title, ...(card ? { card } : {}),
    }) });
    if (!ok || r.error) return { text: `Couldn't open that thread: ${String(r.error ?? "unknown reason")}`, isError: true };
    return { text: `Opened ${String(r.kind)} thread #${short(r.title)} [thread id: ${String(r.threadId)}]. No turn started; ask teammates there when it needs them.` };
  }
  const threadId = typeof args.thread_id === "string" ? args.thread_id.trim() : "";
  if (!threadId) return { text: `${name} needs the thread_id create_room_thread returned.`, isError: true };
  const path = `/api/internal/room-threads/${encodeURIComponent(threadId)}`;
  if (name === "update_task_card") {
    const { ok, body: r } = await apiResponse(`${path}/card`, { method: "POST", body: JSON.stringify({ card: cardBody(args.card) ?? {} }) });
    if (!ok || r.error) return { text: `Couldn't update that card: ${String(r.error ?? "unknown reason")}`, isError: true };
    return { text: `Card of #${short(r.title)} updated (version ${String(r.cardVersion)}).` };
  }
  if (name === "close_discussion") {
    const { ok, body: r } = await apiResponse(`${path}/discussion`, { method: "POST", body: JSON.stringify({ outcome: args.outcome, text: args.text }) });
    if (!ok || r.error) return { text: `Couldn't close that discussion: ${String(r.error ?? "unknown reason")}`, isError: true };
    return { text: r.outcome === "decided"
      ? `Decision posted in #${short(r.title)} and kept. The next ask there opens a new discussion.`
      : `Question posted in #${short(r.title)}; the person is notified. End your turn: their reply comes to you.` };
  }
  const { ok, body: r } = await apiResponse(`${path}/close`, { method: "POST", body: JSON.stringify(typeof args.note === "string" ? { note: args.note } : {}) });
  if (!ok || r.error) return { text: `Couldn't close that thread: ${String(r.error ?? "unknown reason")}`, isError: true };
  return { text: `Closed #${short(r.title)}. It is in the room's Closed list; the person can reopen it.` };
}
