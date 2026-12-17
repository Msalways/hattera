// POST /api/threads/:threadId/answer-turn (SV-06): "Apply all in this turn"
// and "Skip all". Client scope, like a single answer (server/request-auth.ts);
// each card keeps the single answer's rule for who may answer it. Which cards
// may be answered together is server/turn-approvals.ts.
import type { TurnAnswerResponse } from "../../shared/api/approvals.ts";
import type { RequestOutcome } from "../contracts.ts";
import type { RequestAuth } from "../request-auth.ts";
import { isOpenEditCard, readTurnAnswerRequest, selectTurnEditCards, type TurnCardMessage } from "../turn-approvals.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface TurnApprovalRouteDeps {
  messagesFor(threadId: string): readonly TurnCardMessage[];
  /** Why `auth` may not answer this card, or null when it may. */
  refusal(auth: RequestAuth, threadId: string, requestId: string, behavior: "allow" | "deny"): string | null;
  /** Answer one card as a single answer would, and say what the engine did. */
  answer(auth: RequestAuth, threadId: string, requestId: string, behavior: "allow" | "deny"): Promise<RequestOutcome>;
}

const PATH = /^\/api\/threads\/([\w-]+)\/answer-turn$/;

export function createTurnApprovalRoutes(deps: TurnApprovalRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const m = path.match(PATH);
    if (!m) return PASS;
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    const threadId = m[1]!;
    let ask;
    try {
      ask = readTurnAnswerRequest(await readBody(req));
    } catch (error) {
      return json(res, 400, { error: error instanceof Error ? error.message : "invalid request" });
    }
    const picked = selectTurnEditCards(deps.messagesFor(threadId), ask.turnId, ask.requestIds);
    const result: TurnAnswerResponse = { answered: [], skipped: [...picked.skipped] };
    // One after the other: an answer can end the turn, and the cards after it
    // are then settled, not answered into a turn that is gone.
    for (const { requestId, messageId } of picked.answer) {
      const refusal = deps.refusal(auth, threadId, requestId, ask.behavior);
      if (refusal) {
        result.skipped.push({ requestId, reason: "refused", message: refusal });
        continue;
      }
      const still = deps.messagesFor(threadId).find((message) => message.id === messageId);
      if (!isOpenEditCard(still?.card)) {
        result.skipped.push({ requestId, reason: "settled" });
        continue;
      }
      result.answered.push({ requestId, outcome: await deps.answer(auth, threadId, requestId, ask.behavior) });
    }
    return json(res, 200, result);
  };
}
