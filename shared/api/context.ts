// Context actions (SV-07): what fills a conversation's context, and starting
// a fresh thread from it. Compact is POST /api/bots/:botId/compact
// (botRoutes.compact in shared/api/bots.ts); its record now says the share
// of the window before and after (Message.compaction.tokensAfter, window).
//
// GET /api/threads/:threadId/context is an estimate, never a measurement:
// each part is counted in bytes and read as about four bytes a token. The
// engine's own latest reading, when there is one, comes with it, and so does
// how far the estimate is from it, so the UI can say how rough it is.
//
// POST /api/threads/:threadId/fresh opens a new thread with the same bot.
// Its first line is a short summary of this conversation with a link back
// (Message.carriedFrom), and this conversation gets a line linking to it.
// Bot conversations only for now: a room thread is refused.
import { z } from "zod";
import { route } from "./contract.ts";

/** What a conversation's context holds, in the order the UI lists it:
 * - instructions: the bot's system prompt without its memory (identity,
 *   instructions, tools, skills, team), as the last turn sent it
 * - memory: the bot's memory, team memory and recent work in that prompt
 * - files: images and files attached in the conversation
 * - transcript: the messages since the last compaction, and its summary
 * - tools: tool calls and what they returned */
export const CONTEXT_PARTS = ["instructions", "memory", "files", "transcript", "tools"] as const;
export type ContextPart = (typeof CONTEXT_PARTS)[number];

/** Bytes read as one token in every estimate here. */
export const CONTEXT_BYTES_PER_TOKEN = 4;

export interface ContextBreakdown {
  /** Each part's estimated tokens; every part is listed, zero included. */
  parts: Array<{ part: ContextPart; tokens: number }>;
  /** The sum of the parts. */
  estimatedTokens: number;
  /** The engine's latest reading of the whole context, and the window's
   * size when known; null before any turn measured it. */
  measured: { tokens: number; window?: number } | null;
  /** How far the estimate is from that reading, in whole percent of it;
   * null without a reading. */
  differsByPercent: number | null;
  /** False when no turn of this conversation has run since the app started:
   * instructions and memory are then unknown and counted as zero. */
  promptKnown: boolean;
}

export interface FreshThreadResponse {
  botId: string;
  /** The new thread. */
  threadId: string;
}

const breakdown: z.ZodType<ContextBreakdown> = z.object({
  parts: z.array(z.object({ part: z.enum(CONTEXT_PARTS), tokens: z.number() })),
  estimatedTokens: z.number(),
  measured: z.object({ tokens: z.number(), window: z.number().optional() }).nullable(),
  differsByPercent: z.number().nullable(),
  promptKnown: z.boolean(),
});

export const contextRoutes = {
  breakdown: route()("GET", "/api/threads/:threadId/context", breakdown),
  fresh: route<Record<string, never>>()("POST", "/api/threads/:threadId/fresh", z.object({ botId: z.string(), threadId: z.string() })),
} as const;
