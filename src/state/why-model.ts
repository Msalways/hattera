// "Why this model" (SV-09) for the model sheet and the run sheet (UI-17):
// one read of a conversation's model, its route decision, tokens and cost.
// Owner only on the server; anyone else gets "forbidden" and the sheet says
// nothing more than the chip does.
import { useCallback, useEffect, useState } from "react";
import { whyModelRoutes, type WhyThisModel } from "../../shared/api/why-model";
import { ApiError, request } from "@/lib/api";

export type WhyModelState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; why: WhyThisModel }
  | { status: "forbidden" }
  | { status: "failed" };

/** Asked while `enabled`, and again on reload(); an answer for another
 * thread is never shown as this one's. */
export function useWhyModel(threadId: string | undefined, botId: string, enabled: boolean) {
  const [answer, setAnswer] = useState<{ key: string; state: WhyModelState } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const key = `${threadId ?? ""}:${botId}`;
  useEffect(() => {
    if (!enabled || !threadId) return;
    const controller = new AbortController();
    request(whyModelRoutes.read, { params: { threadId }, query: { bot: botId }, signal: controller.signal })
      .then((why) => setAnswer({ key, state: { status: "ready", why } }))
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setAnswer({ key, state: { status: error instanceof ApiError && error.status === 403 ? "forbidden" : "failed" } });
      });
    return () => controller.abort();
  }, [enabled, threadId, botId, key, attempt]);
  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  const state: WhyModelState = !enabled || !threadId ? IDLE : answer?.key === key ? answer.state : LOADING;
  return { state, reload };
}

const IDLE: WhyModelState = { status: "idle" };
const LOADING: WhyModelState = { status: "loading" };

/** "Let routing choose": the owner's pin on the conversation's model is
 * dropped and the router picks again at the next turn. */
export async function letRoutingChoose(threadId: string, botId: string): Promise<boolean> {
  return (await request(whyModelRoutes.letRoutingChoose, { params: { threadId }, query: { bot: botId } })).released;
}
