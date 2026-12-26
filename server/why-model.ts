// "Why this model" (SV-09): one conversation's model, from the records.
// Pure: the route hands in what the stores hold. The precedence is the one a
// turn uses to pick its model: a delegated run that owns the thread, else the
// thread's frozen selection (the router's pick or the owner's switch), else
// the bot's own model (the routing spine is off, or the bot is the lead).
import type { WhyModelDecision, WhyModelSelection, WhyThisModel } from "../shared/api/why-model.ts";
import type { Level } from "../shared/routing.ts";
import type { TaskUsage } from "../shared/wire.ts";
import { askedFor } from "./routing/own-choice.ts";
import { placeName } from "./routing/levels.ts";
import type { RouteDecision } from "./routing/route-decisions.ts";

export interface WhyModelInput {
  threadId: string;
  botId: string;
  /** The model the thread runs on without the spine: its own or the bot's. */
  botModel: WhyModelSelection;
  /** A delegated run that owns the thread, if any. */
  run: { requested: WhyModelSelection & { frozen?: unknown }; routeDecisionId: string | null; actualModel: string | null } | null;
  /** The thread's frozen selection while the spine routes it, if any. */
  thread: { selection: WhyModelSelection; source: "router" | "person"; routeDecisionId: string | null } | null;
  decision(id: string): RouteDecision | null;
  /** Whether a name is its program's own choice, which names no model: it is
   * shown by the model that ran. Absent while the routing spine is off. */
  isOwnChoice?(key: Pick<WhyModelSelection, "instanceId" | "model">): boolean;
  /** What the engine said it ran in this conversation, when it said. */
  sessionModel: string | null;
  usage: TaskUsage | undefined;
  /** The conversation's cost for its tokens on this model, or null when no
   * price is known. */
  cost(selection: WhyModelSelection, usage: TaskUsage): { usd: number; source: "reported" | "estimated" } | null;
}

const clean = (selection: WhyModelSelection & { frozen?: unknown }): WhyModelSelection => ({
  instanceId: selection.instanceId,
  model: selection.model,
  ...(selection.variant ? { variant: selection.variant } : {}),
  ...(selection.effort ? { effort: selection.effort } : {}),
});

/** Where an entry stood when it was decided, in words. */
const placeOf = (item: { level: Level | null; tier?: string }) => item.tier ?? placeName(item.level);

function decisionView(decision: RouteDecision): WhyModelDecision {
  return {
    id: decision.id,
    roleId: decision.roleId,
    tier: placeOf(decision.chosen),
    level: decision.level,
    levelReason: decision.profile.levelReason ?? null,
    why: decision.why,
    chosenBy: decision.chosenBy,
    reason: decision.reason,
    decidedAt: decision.decidedAt,
    candidates: decision.candidates.map((candidate) => ({
      ...candidate.key, vendor: candidate.vendor, tier: placeOf(candidate), rank: candidate.rank, verified: candidate.verified,
      headroom: candidate.headroom, priceBasis: candidate.priceBasis, reasons: [...candidate.reasons],
    })),
    excluded: decision.excluded.map((excluded) => ({ ...excluded.key, vendor: excluded.vendor, tier: placeOf(excluded), code: excluded.code, detail: excluded.detail })),
  };
}

export function whyThisModel(input: WhyModelInput): WhyThisModel {
  const picked = input.run
    ? { source: "run" as const, requested: clean(input.run.requested), decisionId: input.run.routeDecisionId, actual: input.run.actualModel ?? input.sessionModel }
    : input.thread
      ? { source: input.thread.source, requested: clean(input.thread.selection), decisionId: input.thread.routeDecisionId, actual: input.sessionModel }
      : { source: "bot" as const, requested: clean(input.botModel), decisionId: null, actual: input.sessionModel };
  const requested = askedFor(picked.requested, picked.actual, input.isOwnChoice ?? (() => false));
  const decision = picked.decisionId ? input.decision(picked.decisionId) : null;
  const usage = input.usage && (input.usage.turns > 0 || input.usage.input + input.usage.output > 0) ? input.usage : undefined;
  return {
    threadId: input.threadId,
    botId: input.botId,
    source: picked.source,
    requested,
    actual: picked.actual,
    // Exact, as the engines name them: an alias the engine resolved to
    // another id is a different model as far as the record goes.
    differs: picked.actual !== null && picked.actual !== requested.model,
    decision: decision ? decisionView(decision) : null,
    tokens: usage ? { input: usage.input, output: usage.output, ...(typeof usage.cachedInput === "number" ? { cachedInput: usage.cachedInput } : {}) } : null,
    cost: usage ? input.cost(requested, usage) : null,
  };
}
