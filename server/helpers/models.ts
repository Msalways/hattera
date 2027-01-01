// The model a helper runs on: one of the owner's levels, chosen by the router
// as for any work, on whatever provider it finds there. What a helper needs of
// an engine is one plain text call, so no session, tool or permission of the
// engine comes into it. Names no engine, vendor or model.
import type { ProviderInstance } from "../contracts.ts";
import { KNOWLEDGE_ROLE } from "../knowledge/extract-route.ts";
import { namedTextCall, oneTextCall, type BookedUsage } from "../one-text-call.ts";
import type { RouteDecisionStore } from "../routing/route-decisions.ts";
import { decide, type RouterWorld } from "../routing/router.ts";
import type { Level, RolePolicy } from "../../shared/routing.ts";

/** The system component named on its route decisions. */
export const HELPERS_ACTOR = "helpers";
/** One call of a helper: a hard question thinks longer than a title. */
const CALL_MS = 180_000;

export interface HelperModel {
  instanceId: string;
  driverKind: string;
  model: string;
  variant?: string;
  call(prompt: string, signal: AbortSignal, book: (usage: BookedUsage) => void): Promise<string>;
}

export interface HelperModelDeps {
  world(): Promise<RouterWorld>;
  roles(): readonly RolePolicy[];
  decisions: Pick<RouteDecisionStore, "record">;
  instance(instanceId: string): ProviderInstance | undefined;
  /** The organisation's refusal of the instance; undefined when allowed. */
  refusal(instance: ProviderInstance): string | undefined;
  /** Throws when the workspace may not spend now. */
  guard(): void;
}

/** The router's first choice for one helper at a level. Throws in plain words
 * when nothing can do it; nothing was sent then. */
export async function helperModel(deps: HelperModelDeps, level: Level): Promise<HelperModel> {
  const role = deps.roles().find((candidate) => candidate.roleId === KNOWLEDGE_ROLE);
  if (!role) throw new Error("there is no role to choose a helper's model by");
  const world = await deps.world();
  const able = (instanceId: string) => { const found = deps.instance(instanceId); return Boolean(found && namedTextCall(found) && deps.refusal(found) === undefined); };
  const decided = decide({ ...world, pool: { ...world.pool, entries: world.pool.entries.filter((entry) => able(entry.instanceId)) } }, {
    // The bot that asked reads the answer before it uses it.
    role: { ...role, level: null, required: {} }, profile: { level, judged: true }, requestedBy: { kind: "system", component: HELPERS_ACTOR }, requesterVendor: null,
  });
  if (!decided.ok) throw new Error(`no model can do it now: ${decided.error}`);
  const { chosen } = deps.decisions.record(decided.decision);
  const instance = deps.instance(chosen.instanceId)!;
  const generate = namedTextCall(instance)!;
  return {
    instanceId: chosen.instanceId, driverKind: instance.driverKind, model: chosen.model, ...(chosen.variant ? { variant: chosen.variant } : {}),
    call(prompt, signal, book) {
      deps.guard();
      return oneTextCall(generate, prompt, { model: chosen.model, signal, timeoutMs: CALL_MS }, book);
    },
  };
}
