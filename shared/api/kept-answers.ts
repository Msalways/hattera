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
  /** False once the file or folder it was given for is gone or another one:
   * it covers nothing until a new yes. */
  applies: boolean;
}

/** GET /api/kept-answers, and the list left after DELETE /api/kept-answers/:id. */
export interface KeptAnswersResponse {
  answers: KeptAnswerView[];
  /** False when the saved list of what agents keep could not be read. */
  readable: boolean;
  /** A bot runs on an engine that can keep permissions of its own, which this
   * list may not know (given before Hattera kept the list, or in the agent's
   * own app). */
  agentsMayKeep: boolean;
}
