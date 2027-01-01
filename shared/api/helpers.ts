// The Helpers tab of the right bar: the boards of one conversation, newest
// first, and stopping the one at work. A helpers.changed frame for the
// conversation says when to ask again.
import { z } from "zod";
import { HELPER_STATES, type HelperBoard } from "../helpers.ts";
import { LEVELS } from "../routing.ts";
import { route } from "./contract.ts";

/** Boards kept for one conversation; the oldest go first. */
export const HELPER_BOARDS_KEPT = 20;

export interface HelperBoardsResponse {
  boards: HelperBoard[];
}

const task = z.object({
  name: z.string(),
  question: z.string(),
  after: z.array(z.string()),
  level: z.enum(LEVELS),
  state: z.enum(HELPER_STATES),
  looked: z.array(z.string()),
  answer: z.string().optional(),
  missing: z.string().optional(),
  problem: z.string().optional(),
  outdated: z.literal(true).optional(),
  model: z.object({ instanceId: z.string(), model: z.string(), variant: z.string().optional() }).optional(),
  tokens: z.object({ input: z.number(), output: z.number(), cachedInput: z.number().optional() }).optional(),
  costUsd: z.number().optional(),
  startedAt: z.number().optional(),
  endedAt: z.number().optional(),
});
const boards: z.ZodType<HelperBoardsResponse> = z.object({
  boards: z.array(z.object({ id: z.string(), botId: z.string(), threadId: z.string(), createdAt: z.number(), updatedAt: z.number(), tasks: z.array(task) })),
});

export const helperRoutes = {
  list: route()("GET", "/api/threads/:threadId/helpers", boards),
  stop: route<Record<string, never>>()("POST", "/api/threads/:threadId/helpers/stop", z.object({ stopped: z.number() })),
} as const;
