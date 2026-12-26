import { ApiError } from "@/lib/api";
import type { BotUpdatePatch } from "@/state/bot-patch-queue";
import type { ModelSelection } from "../../shared/wire";

/** A model choice that was refused only because its account has no yes to
 * spend money (shared/routing.ts MoneyQuestion): what to ask, and the choice
 * to make again after a yes. */
export interface RefusedForMoney {
  instanceId: string;
  botId: string;
  /** Null for a change of the bot itself. */
  threadId: string | null;
  selection: ModelSelection;
  /** What else was saved with it. */
  patch: BotUpdatePatch;
  updateBotDefault: boolean;
  resetApprovalToAsk: boolean;
}

/** The account a refusal waits for a yes on; null for any other failure. */
export function moneyQuestionOf(cause: unknown): string | null {
  const needs = cause instanceof ApiError ? cause.body?.needsYes : undefined;
  const instanceId = needs && typeof needs === "object" ? (needs as { instanceId?: unknown }).instanceId : undefined;
  return typeof instanceId === "string" ? instanceId : null;
}
