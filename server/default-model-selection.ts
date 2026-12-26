import type { EffortLevel, EngineAccess, ModelCatalog, ModelSelection, ProviderSnapshot } from "./contracts.ts";
import type { CatalogState, PoolEntryStatus, PoolKey } from "../shared/routing.ts";

export interface SelectableInstance {
  instanceId: string;
  driverKind: string;
  snapshot: ProviderSnapshot;
  models: ModelCatalog;
  capabilities?: { effortLevels?: readonly EffortLevel[]; modelVariants?: boolean; runsUnlistedModels?: boolean };
  access?: EngineAccess;
  enabled?: boolean;
  /** What the last catalog probe gave (P1-19); absent where nobody read it. */
  catalog?: CatalogState | null;
}

/** What an enrolled organisation adds to the choice. Both are omitted (or
 * answer nothing) on a desktop that is not enrolled. */
export interface DefaultSelectionContext {
  /** True for a Company instance the enrolled organisation provides. */
  company?: (instanceId: string) => boolean;
  /** Why the organisation's desktop policy refuses an instance for bots. */
  refusal?: (instance: SelectableInstance) => string | undefined;
  /** The owner's model pool (routing spine on, P1-05). Without it there is no
   * owner order to choose by. */
  pool?: OwnerPool | null;
}

/** What the choice reads from the pool: its tiers in the owner's order and
 * each entry's tier and status. */
export interface OwnerPool {
  tiers(): string[];
  get(key: PoolKey): { tier: string | null; status: PoolEntryStatus } | null;
  /** Whether the model waits for the owner's yes to spending money on its
   * account: Hattera never picks it by itself. */
  waitsForYes(instance: SelectableInstance, model: string): boolean;
}

/** Installed and waiting on a sign-in. A custom endpoint brings its own
 * credential, so its sign-in state does not count. */
export function signedOut(instance: SelectableInstance): boolean {
  return instance.snapshot.state === "available" && instance.access !== "custom" && instance.snapshot.authenticated === false;
}

/** The ready rule: an engine can run a turn now when it is available, the
 * organisation allows it, and it is not signed out (signedOut). */
export function readyToRun(instance: SelectableInstance, context: DefaultSelectionContext = {}): boolean {
  return instance.enabled !== false && instance.snapshot.state === "available" && context.refusal?.(instance) === undefined && !signedOut(instance);
}

const defaultModel = (instance: SelectableInstance) => instance.models.default.trim()
  ? instance.models.default
  : instance.models.options.find((model) => model.id.trim())?.id ?? "";

/** The engine a new bot gets, and the one a bot moved off a removed engine
 * gets (computer-engine-removal.ts): one picker for both.
 *
 * A saved choice is intentional: an unavailable provider or removed model
 * sends new bots to setup instead of silently changing their provider. A
 * model the engine no longer lists is not removed when the engine runs
 * unlisted ids as asked (capabilities.runsUnlistedModels).
 * Without one, the engines that can run a turn now are the candidates, else
 * the available ones (a first run whose one engine waits on its sign-in; a
 * turn on it says so). On an enrolled desktop a working personal engine still
 * beats a Company one, so billing stays the person's explicit choice.
 *
 * No engine is ever ranked by its name (invariant 1). One candidate is the
 * choice. Several are decided by the owner's pool alone (ownersPick); where
 * there is no pool, or it does not decide, setup asks. The configured order
 * is not an owner order: the default fleet's order is the product's own list
 * of engine ids, so choosing by it would rank engines by name. It still
 * settles one tie: engines whose models are in the pool on one tier, all of
 * which can run a turn now. That tier is often the product's suggestion, not
 * the owner's word (ownersPick).
 * "Setup asks" is the empty selection, a state of its own
 * (modelChoiceNeeded in shared/wire.ts): turns refuse it with
 * MODEL_CHOICE_NEEDED and the app asks the owner for a model. */
export function selectDefaultModelSelection(
  instances: readonly SelectableInstance[],
  preferred?: ModelSelection,
  context: DefaultSelectionContext = {},
): ModelSelection {
  if (preferred && (preferred.instanceId || preferred.model)) {
    const instance = instances.find((candidate) => candidate.instanceId === preferred.instanceId);
    if (
      instance?.snapshot.state !== "available" ||
      instance.enabled === false ||
      signedOut(instance) ||
      !preferred.model.trim() ||
      // An organisation that disallows the saved engine makes it unusable,
      // exactly like an unavailable one: setup, never another provider.
      context.refusal?.(instance) !== undefined ||
      (preferred.variant !== undefined && !instance.capabilities?.modelVariants) ||
      // A model the engine no longer lists is gone, unless the engine runs
      // an unlisted id as asked: then the saved choice stands, and the
      // picker shows it as saved, not in the current list.
      !(instance.models.default === preferred.model || instance.models.options.some((model) => model.id === preferred.model)
        || instance.capabilities?.runsUnlistedModels === true)
    ) {
      return { instanceId: "", model: "" };
    }
    const selection = { ...preferred };
    // A saved effort can outlive driver support. Keep the intentional model,
    // but let the provider use its own effort default instead of failing turn 1.
    if (selection.effort && !instance.capabilities?.effortLevels?.includes(selection.effort)) delete selection.effort;
    return selection;
  }
  // The organisation's policy is inert (no refusal) unless this desktop is enrolled.
  const available = instances.filter((instance) => instance.enabled !== false && instance.snapshot.state === "available" && context.refusal?.(instance) === undefined && defaultModel(instance));
  const ready = available.filter((instance) => readyToRun(instance, context));
  const company = context.company;
  const personal = company && instances.some((instance) => company(instance.instanceId))
    ? ready.filter((instance) => !company(instance.instanceId))
    : [];
  const candidates = personal.length ? personal : ready.length ? ready : available;
  const pick = context.pool ? ownersPick(candidates, context.pool, ready.length > 0) : candidates.length === 1 ? candidates[0] : undefined;
  return { instanceId: pick?.instanceId ?? "", model: pick ? defaultModel(pick) : "" };
}

/** The engine the pool decides on: the one whose default model sits on the
 * earliest tier. The tier list is the owner's, but where a model sits on it is
 * often only suggested: from its price when the owner admits all of an
 * account's models at once, or the middle tier for one moved over from before
 * the pool (routing/pool.ts admitAll, addMigrated). An engine whose model is not
 * in the pool (or only offered, not admitted) comes after those that are, and
 * one the owner removed, or whose account waits for their yes to spending
 * money, is left out. Undefined when the pool does not decide:
 * several engines share the first place and the pool places none of them, or
 * none of them can run a turn now (`ready` false). */
function ownersPick(instances: readonly SelectableInstance[], pool: OwnerPool, ready: boolean): SelectableInstance | undefined {
  const tiers = pool.tiers();
  const placed = instances.flatMap((instance) => {
    const entry = pool.get({ instanceId: instance.instanceId, model: defaultModel(instance), variant: "" });
    if (entry?.status === "removed_by_owner" || pool.waitsForYes(instance, defaultModel(instance))) return [];
    const position = entry?.status === "in_pool" && entry.tier !== null ? tiers.indexOf(entry.tier) : -1;
    return [{ instance, position: position < 0 ? tiers.length : position }];
  });
  const first = Math.min(...placed.map(({ position }) => position));
  const leading = placed.filter(({ position }) => position === first);
  return leading.length === 1 || (ready && first < tiers.length) ? leading[0]?.instance : undefined;
}

/** Complete a new bot's selection with the workspace's new-bot effort. An
 * explicit effort or model variant is the caller's choice and wins; an engine
 * that does not offer the level keeps sending none rather than failing turn 1. */
export function withNewBotEffort(
  selection: ModelSelection,
  effort: EffortLevel | undefined,
  offered: readonly EffortLevel[] | undefined,
): ModelSelection {
  if (!effort || selection.effort !== undefined || selection.variant !== undefined || !offered?.includes(effort)) {
    return selection;
  }
  return { ...selection, effort };
}
