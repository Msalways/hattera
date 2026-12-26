// "Why this model" (SV-09): the run behind a conversation's model, read from
// the model sheet. GET /api/threads/:threadId/why-model?bot=<botId> (the bot
// is needed in a room thread; a bot's own thread names it already). Owner
// only, like the other routing reads.
//
// It says what was asked for and by whom (the router at the thread's first
// turn, the owner's switch, a delegated run, or the bot's own model while the
// routing spine is off), what the engine says it ran, why routing chose it
// (its candidates in rank order and what it left out, with reasons), and the
// conversation's tokens and cost. Names come from the records, never from
// the client: a model the engine reported is shown as reported.
import { z } from "zod";
import { LEVELS, type Level } from "../routing.ts";
import { route } from "./contract.ts";

/** Where the requested model came from. */
export const WHY_MODEL_SOURCES = ["router", "person", "run", "bot"] as const;
export type WhyModelSource = (typeof WHY_MODEL_SOURCES)[number];

export interface WhyModelSelection {
  instanceId: string;
  model: string;
  variant?: string;
  effort?: string;
}

export interface WhyModelCandidate {
  instanceId: string;
  model: string;
  variant: string;
  vendor: string | null;
  tier: string;
  /** 1 is the top. */
  rank: number;
  verified: boolean;
  headroom: "ample" | "some" | "unknown" | "low";
  priceBasis: "free" | "subscription" | "metered" | "unknown";
  reasons: string[];
}

export interface WhyModelExclusion {
  instanceId: string;
  model: string;
  variant: string;
  vendor: string | null;
  tier: string;
  code: string;
  detail: string;
}

export interface WhyModelDecision {
  id: string;
  roleId: string;
  /** Where the chosen model stood in the levels, in words. */
  tier: string;
  /** The level the work started at; null for a decision from before levels. */
  level: Level | null;
  /** The sentence that came with how hard the work was said to be. */
  levelReason: string | null;
  /** Why this model took the work, in words. */
  why: string | null;
  chosenBy: "router-top" | "lead-override";
  reason: string | null;
  decidedAt: number;
  candidates: WhyModelCandidate[];
  excluded: WhyModelExclusion[];
}

export interface WhyThisModel {
  threadId: string;
  botId: string;
  source: WhyModelSource;
  requested: WhyModelSelection;
  /** The model the engine said it ran, or null when it has not said yet. */
  actual: string | null;
  /** The engine reported a model other than the one requested. */
  differs: boolean;
  /** The route decision behind a router pick or a delegated run; null for
   * the owner's switch, the bot's own model, or a run made without one. */
  decision: WhyModelDecision | null;
  /** This conversation's tokens; null before any turn reported them. */
  tokens: { input: number; output: number; cachedInput?: number } | null;
  /** What the conversation cost: the engine's own figure, else an estimate
   * from the price list; null when neither knows a price ("price unknown"). */
  cost: { usd: number; source: "reported" | "estimated" } | null;
}

const selection = z.object({ instanceId: z.string(), model: z.string(), variant: z.string().optional(), effort: z.string().optional() });
const why: z.ZodType<WhyThisModel> = z.object({
  threadId: z.string(),
  botId: z.string(),
  source: z.enum(WHY_MODEL_SOURCES),
  requested: selection,
  actual: z.string().nullable(),
  differs: z.boolean(),
  decision: z.object({
    id: z.string(),
    roleId: z.string(),
    tier: z.string(),
    level: z.enum(LEVELS).nullable(),
    levelReason: z.string().nullable(),
    why: z.string().nullable(),
    chosenBy: z.enum(["router-top", "lead-override"]),
    reason: z.string().nullable(),
    decidedAt: z.number(),
    candidates: z.array(z.object({
      instanceId: z.string(), model: z.string(), variant: z.string(), vendor: z.string().nullable(), tier: z.string(), rank: z.number(),
      verified: z.boolean(), headroom: z.enum(["ample", "some", "unknown", "low"]), priceBasis: z.enum(["free", "subscription", "metered", "unknown"]),
      reasons: z.array(z.string()),
    })),
    excluded: z.array(z.object({
      instanceId: z.string(), model: z.string(), variant: z.string(), vendor: z.string().nullable(), tier: z.string(), code: z.string(), detail: z.string(),
    })),
  }).nullable(),
  tokens: z.object({ input: z.number(), output: z.number(), cachedInput: z.number().optional() }).nullable(),
  cost: z.object({ usd: z.number(), source: z.enum(["reported", "estimated"]) }).nullable(),
});

export type WhyModelQuery = { bot?: string };

/** "Let routing choose" (UI-17): the owner's pin on this conversation's
 * model is dropped and the router picks again at its next turn. `released`
 * is false when there was no pin (routing chooses already). Refused with 409
 * while the routing spine does not choose this conversation's model. */
export interface LetRoutingChooseResponse {
  released: boolean;
}

export const whyModelRoutes = {
  read: route<undefined, WhyModelQuery>()("GET", "/api/threads/:threadId/why-model", why),
  letRoutingChoose: route<undefined, WhyModelQuery>()("DELETE", "/api/threads/:threadId/model-pin", z.object({ released: z.boolean() })),
} as const;
