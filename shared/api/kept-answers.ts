// The lasting yeses Hattera keeps for tool requests (server/kept-answers.ts):
// listed and removed in Settings, Always allowed. Owner or admin only.
import type { AllowScope, LastingDuration } from "../lasting-allow.ts";

export interface KeptAnswerView {
  id: string;
  botId: string | null;
  threadId: string;
  /** null when the conversation is gone and the agent may still keep it. */
  conversation: string | null;
  /** The words that were on its button. */
  covers: AllowScope;
  lasts: LastingDuration;
  /** The request that was answered, and when. */
  tool: string;
  summary: string;
  givenAt: number;
  /** "agent": the agent keeps it itself and Hattera cannot remove it. */
  heldBy: "hattera" | "agent";
}

/** GET /api/kept-answers, and the list left after DELETE /api/kept-answers/:id. */
export interface KeptAnswersResponse {
  answers: KeptAnswerView[];
}
