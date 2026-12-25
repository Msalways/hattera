// A room's handoffs as helper rows (UI-32, ui-plan 3.5). When the lead asks
// teammates (coordinate_bots), the room holds a request line naming the bots
// it asked and, as each one finishes, a result line naming that request.
// The room draws the request as one block of rows, "Quill: write 3
// headlines, Done", and folds the result lines into it. Inside a task
// thread's discussion each handoff is a round ("Round 2 of 3"): a decision
// mark closes the discussion, and the thread's live discussion says the
// budget of the open one.
import type { RoomDiscussionState } from "../../shared/routing";
import type { Message } from "@/state/store";

export type HelperStatus = "working" | "done" | "failed" | "stopped";

export interface HandoffHelper {
  botId: string;
  name: string;
  status: HelperStatus;
  /** The result line, once the bot's part ended. */
  result?: Message;
}

export interface Handoff {
  request: Message;
  /** What the lead asked, without the @names in front. */
  task: string;
  helpers: HandoffHelper[];
  /** Set inside a discussion: this handoff's round, and the discussion's
   * budget when it is the open one. */
  round?: { n: number; budget?: number };
}

export interface RoomHandoffs {
  /** By request line id. */
  byRequest: Map<string, Handoff>;
  /** Result lines drawn inside their request's block. */
  folded: Set<string>;
}

const STATUS: Record<NonNullable<NonNullable<Message["roomRequest"]>["status"]>, HelperStatus> = {
  completed: "done",
  failed: "failed",
  cancelled: "stopped",
};

/** The request text without its leading "@Name" for each bot asked. */
export function handoffTask(text: string, names: readonly string[]): string {
  let rest = text.trimStart();
  for (const name of names) {
    const mention = `@${name}`;
    if (!rest.startsWith(mention)) break;
    rest = rest.slice(mention.length).trimStart();
  }
  return rest;
}

/** Rooms from before a helper's reply in the same room got a result line hold
 * the reply only. It ended the helper's part once the room is idle, or once
 * the lead spoke after it: the lead is resumed only when every helper is done.
 * A helper that failed or was stopped always got its line. */
function settleByReply(handoff: Handoff, messages: readonly Message[], idle: boolean): void {
  const waiting = handoff.helpers.filter((helper) => helper.status === "working");
  if (!waiting.length) return;
  const said = messages.slice(messages.indexOf(handoff.request) + 1).filter((message) => message.role === "bot" && message.kind === "text");
  const lead = handoff.request.from?.botId;
  for (const helper of waiting) {
    const reply = said.findIndex((message) => message.from?.botId === helper.botId);
    if (reply >= 0 && (idle || (lead !== undefined && said.slice(reply + 1).some((message) => message.from?.botId === lead)))) helper.status = "done";
  }
}

export function roomHandoffs(
  messages: readonly Message[],
  nameOf: (botId: string) => string | undefined,
  discussion?: RoomDiscussionState,
  /** No turn is running in the room. */
  idle = false,
): RoomHandoffs {
  const byRequest = new Map<string, Handoff>();
  const folded = new Set<string>();
  // Rounds of the discussion each handoff falls in: a decision mark ends one.
  let segment: Handoff[] = [];
  const segments: { handoffs: Handoff[]; closed: boolean }[] = [];
  for (const message of messages) {
    const request = message.roomRequest;
    if (message.role === "bot" && request?.phase === "request" && request.botIds?.length) {
      const names = request.botIds.map((botId) => nameOf(botId) ?? botId);
      const handoff: Handoff = {
        request: message,
        task: handoffTask(message.text ?? "", names),
        helpers: request.botIds.map((botId, index) => ({ botId, name: names[index]!, status: "working" })),
      };
      byRequest.set(request.id, handoff);
      segment.push(handoff);
      continue;
    }
    if (request?.phase === "result" && request.requestId) {
      const handoff = byRequest.get(request.requestId);
      const helper = handoff?.helpers.find((candidate) => candidate.botId === message.from?.botId && !candidate.result);
      if (helper) {
        helper.result = message;
        helper.status = request.status ? STATUS[request.status] : message.tool?.ok ? "done" : "failed";
        folded.add(message.id);
      }
      continue;
    }
    if (message.decision) {
      segments.push({ handoffs: segment, closed: true });
      segment = [];
    }
  }
  segments.push({ handoffs: segment, closed: false });
  for (const handoff of byRequest.values()) settleByReply(handoff, messages, idle);
  for (const { handoffs, closed } of segments) {
    // A closed discussion's handoffs were its rounds; in the open part, only
    // while the thread has a discussion.
    if (!closed && !discussion) continue;
    handoffs.forEach((handoff, index) => {
      handoff.round = { n: index + 1, ...(!closed && discussion ? { budget: discussion.budget } : {}) };
    });
  }
  return { byRequest, folded };
}
