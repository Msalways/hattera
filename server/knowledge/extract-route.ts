// K-04: which model does knowledge work (fact extraction and enrichment).
//
// Owner decision 2 (2026-12-15): the cheapest capable model in the owner's
// pool, chosen by the router, never the conversation's own engine unless the
// router ranks it first. So:
// - The router ranks the pool for the seeded `knowledge` role (hattera.db
//   0050) with complexity `low`: free models first among the tiers open to
//   the role (at or below its default, the pool's lowest by seed; a tier
//   above opens only when nothing there can run, router.ts), then the
//   cheapest tier, then price. A paid entry is a candidate when no free
//   one is ready (owner default 10); the daily cap that turns extraction
//   into a queue is the job queue's (K-03), and the workspace spend limit is
//   checked before every call (`guard`).
// - The work is one tool-free text call with no session, so the role needs
//   a one-shot call (`required.oneShot`), and it is required here whatever
//   the owner's edit of the role says: an engine that cannot make the call
//   is excluded as `no-one-shot`, never tried.
// - The chosen engine must still be allowed when the call starts: an engine
//   the organisation disallows never receives the text.
// - Each call is one route decision row (role `knowledge`), and its usage is
//   booked against the chosen instance with the job id and the decision.
//
// Names no engine, vendor or model (scripts/check-model-literals.mjs guards
// this folder): every one comes from the pool.
import type { TextGenerationOptions, TextGenerationUsage } from "../contracts.ts";
import { previewText } from "../routing/lead-routing.ts";
import type { RouteDecision, RouteDecisionStore } from "../routing/route-decisions.ts";
import { candidates, decide, type Decided, type RouteProfile, type RouterWorld } from "../routing/router.ts";
import type { RolePolicy } from "../../shared/routing.ts";

/** The role knowledge work routes as (seeded by hattera.db 0050). */
export const KNOWLEDGE_ROLE = "knowledge";
/** The system component named on its route decisions. */
export const KNOWLEDGE_ROUTE_ACTOR = "knowledge-extract";
/** Knowledge work is low complexity: free models and the cheapest tiers first. */
const PROFILE: RouteProfile = { complexity: "low" };

type Refused = { ok: false; error: string };

/** No model can make a knowledge call now: the router has no candidate, or
 * its pick is gone, not allowed or has no one-shot call. Nothing was sent.
 * A spend limit or a failed call is not this: those are retried. */
export class KnowledgeNoModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KnowledgeNoModelError";
  }
}

/** The knowledge role as it routes: the stored policy, with the one-shot
 * call it always needs. */
function knowledgeRole(roles: readonly RolePolicy[]): { ok: true; value: RolePolicy } | Refused {
  const role = roles.find((candidate) => candidate.roleId === KNOWLEDGE_ROLE);
  if (!role) return { ok: false, error: `there is no ${KNOWLEDGE_ROLE} role to route knowledge work as` };
  return { ok: true, value: { ...role, required: { ...role.required, oneShot: true } } };
}

/** The router's top candidate for one knowledge call. Pure. */
export function routeKnowledge(world: RouterWorld, roles: readonly RolePolicy[]): Decided | Refused {
  const role = knowledgeRole(roles);
  if (!role.ok) return role;
  return decide(world, { role: role.value, profile: PROFILE, requestedBy: { kind: "system", component: KNOWLEDGE_ROUTE_ACTOR }, requesterVendor: null });
}

/** What the router would pick for knowledge work now, and why, in the words
 * the lead's route preview uses. Pure. */
export function previewKnowledgeRoute(world: RouterWorld, roles: readonly RolePolicy[]): string {
  const role = knowledgeRole(roles);
  if (!role.ok) return role.error;
  return previewText(world, role.value, PROFILE, candidates(world, role.value, PROFILE), null);
}

/** The engine side of a one-shot call: either helper, as the instance has. */
export interface OneShotEngine {
  instanceId: string;
  driverKind: string;
  generateText?(prompt: string, options?: TextGenerationOptions): Promise<string>;
  generateMemoryText?(prompt: string, options?: TextGenerationOptions): Promise<string>;
}

/** One knowledge call's usage, booked against the instance that ran it. */
export interface KnowledgeUsage extends TextGenerationUsage {
  jobId: string;
  routeDecisionId: string;
  instanceId: string;
  driverKind: string;
  /** The pick's price is not known to be free: it counts against the daily
   * cap (K-03). */
  paid: boolean;
  /** The engine did not report these tokens; they are a conservative
   * estimate from the prompt and reply sizes, so no call slips past the
   * cap uncounted. */
  estimated?: true;
}

/** Characters per token for an estimate: fewer than any provider's average
 * for text, so an estimate is never below the real count for typical text. */
export const ESTIMATE_CHARS_PER_TOKEN = 3;
export const estimateTokens = (text: string) => Math.ceil(text.length / ESTIMATE_CHARS_PER_TOKEN);
const counted = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

export interface KnowledgeRouteDeps {
  /** The router's world as it stands (the synced pool, capabilities, quota). */
  world(): Promise<RouterWorld>;
  roles(): readonly RolePolicy[];
  decisions: Pick<RouteDecisionStore, "record">;
  /** The live instance; undefined when it is gone. */
  instance(instanceId: string): OneShotEngine | undefined;
  /** The organisation's refusal of the instance; undefined when allowed. */
  refusal(instance: OneShotEngine): string | undefined;
  /** Throws when the workspace may not spend now (its spend limit). */
  guard(): void;
  book(usage: KnowledgeUsage): void;
}

export interface KnowledgeCall {
  /** The knowledge job the call belongs to, booked with its usage. */
  jobId: string;
  prompt: string;
  signal?: AbortSignal;
  /** Last word before anything is recorded or sent: throws to hold the call
   * (the daily cap on a paid pick, K-03). */
  admit?(paid: boolean): void;
  /** This call's usage, beside the deps' booking (the job's own tally). */
  onUsage?(usage: KnowledgeUsage): void;
}

/** One knowledge call on the router's pick. Throws, sending nothing, when
 * nothing can serve, the pick is no longer allowed or able, or the
 * workspace may not spend. */
export async function knowledgeText(deps: KnowledgeRouteDeps, call: KnowledgeCall): Promise<{ text: string; decision: RouteDecision }> {
  const decided = routeKnowledge(await deps.world(), deps.roles());
  if (!decided.ok) throw new KnowledgeNoModelError(`no model can do knowledge work now: ${decided.error}`);
  const { chosen } = decided.decision;
  const instance = deps.instance(chosen.instanceId);
  if (!instance) throw new KnowledgeNoModelError(`the engine the router picked for knowledge work (${chosen.instanceId}) is gone`);
  const refused = deps.refusal(instance);
  if (refused !== undefined) throw new KnowledgeNoModelError(`the engine the router picked for knowledge work is not allowed: ${refused}`);
  const generate = (instance.generateText ?? instance.generateMemoryText)?.bind(instance);
  if (!generate) throw new KnowledgeNoModelError(`the engine the router picked for knowledge work (${chosen.instanceId}) has no one-shot call`);
  deps.guard();
  const picked = decided.decision.candidates.find((candidate) => candidate.key.instanceId === chosen.instanceId && candidate.key.model === chosen.model && candidate.key.variant === chosen.variant);
  const paid = picked?.priceBasis !== "free";
  call.admit?.(paid);
  const decision = deps.decisions.record(decided.decision);
  const book = (usage: KnowledgeUsage) => {
    deps.book(usage);
    call.onUsage?.(usage);
  };
  const base = { jobId: call.jobId, routeDecisionId: decision.id, instanceId: instance.instanceId, driverKind: instance.driverKind, paid };
  let reported = false;
  // The pick's model by its provider id; a pool variant has no one-shot form.
  let text: string | null = null;
  try {
    text = await generate(call.prompt, {
      model: chosen.model,
      // A short JSON reply: thinking would only add output tokens.
      reasoning: "off",
      ...(call.signal ? { signal: call.signal } : {}),
      onUsage: (usage) => {
        reported = true;
        // A count the engine left out is estimated, never taken as zero.
        const whole = counted(usage.input) && counted(usage.output);
        book({ ...usage, ...base, ...(whole ? {} : {
          input: counted(usage.input) ? usage.input : estimateTokens(call.prompt),
          output: counted(usage.output) ? usage.output : 0,
          estimated: true as const,
        }) });
      },
    });
    return { text, decision };
  } finally {
    // No usage reported (the engine reports none, or the call failed after
    // it was sent): book an estimate from the prompt and the reply.
    if (!reported) book({ model: chosen.model, input: estimateTokens(call.prompt), output: text === null ? 0 : estimateTokens(text), ...base, estimated: true });
  }
}
