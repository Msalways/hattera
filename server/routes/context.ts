// GET /api/threads/:threadId/context ("What is in it") and
// POST /api/threads/:threadId/fresh (Fresh thread), SV-07. Client scope
// (server/request-auth.ts), with the same conversation rule as Compact. The
// contract is shared/api/context.ts; the estimate is server/context-breakdown.ts
// and the fresh thread's lines are server/fresh-thread.ts.
import type { FreshThreadResponse } from "../../shared/api/context.ts";
import type { WireMessage as Message } from "../../shared/wire.ts";
import { contextBreakdown } from "../context-breakdown.ts";
import { carriedLine, continuedLine, freshThreadTitle } from "../fresh-thread.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface ContextConversation {
  /** The bot whose own conversation this is; undefined for a room thread. */
  botId?: string;
  title: string;
  projectId?: string;
  /** The active branch, oldest first. */
  messages: readonly Message[];
  /** The last turn's prompt by section, when a turn ran since start. */
  sections: ReadonlyArray<{ id: string; bytes: number }> | undefined;
  /** The engine's latest reading for this conversation's current model. */
  measured: { tokens: number; window?: number } | undefined;
}

export interface ContextRouteDeps {
  conversation(threadId: string): ContextConversation | null;
  /** Why `auth` may not use this conversation, or null. */
  refusal(auth: RequestAuth, threadId: string): string | null;
  /** A short summary of the conversation, as Compact drafts one. */
  summarize(threadId: string): Promise<string>;
  /** Open a new thread for the bot; its id, or null when it could not. */
  openThread(auth: RequestAuth, botId: string, title: string, projectId: string | undefined, fromThreadId: string): string | null;
  append(threadId: string, message: Omit<Message, "id" | "at">): void;
}

const PATH = /^\/api\/threads\/([\w-]+)\/(context|fresh)$/;

export function createContextRoutes(deps: ContextRouteDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    const m = path.match(PATH);
    if (!m) return PASS;
    const [, threadId, action] = m as unknown as [string, string, "context" | "fresh"];
    const expected = action === "context" ? "GET" : "POST";
    if (method !== expected) return json(res, 405, { error: "method not allowed" });
    const conversation = deps.conversation(threadId);
    if (!conversation) return json(res, 404, { error: "no such conversation" });
    const refusal = deps.refusal(auth, threadId);
    if (refusal) return json(res, 403, { error: refusal });
    if (action === "context") {
      return json(res, 200, contextBreakdown({ sections: conversation.sections, messages: conversation.messages, measured: conversation.measured }));
    }
    if (!conversation.botId) return json(res, 400, { error: "A fresh thread can be started from a bot's own conversation, not a room yet." });
    const botId = conversation.botId;
    const summary = await deps.summarize(threadId);
    const title = freshThreadTitle(conversation.title);
    const fresh = deps.openThread(auth, botId, title, conversation.projectId, threadId);
    if (!fresh) return json(res, 500, { error: "The fresh thread could not be created." });
    deps.append(fresh, carriedLine({ botId, threadId, title: conversation.title }, summary));
    deps.append(threadId, continuedLine({ botId, threadId: fresh, title }));
    const body: FreshThreadResponse = { botId, threadId: fresh };
    return json(res, 201, body);
  };
}
