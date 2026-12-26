// When the per-call enforcement check runs, and what Settings and routing
// read of it (model facts, rule 5).
//
// - At startup, for every engine that can run a turn and has no result for
//   the engine it runs now, or whose last check could not tell (`error`).
// - When an engine is first set up or its version changes, or, for an
//   engine that reports no version, when Hattera's does: a new identity
//   (driver kind, command, version, Hattera's version for an engine with
//   none) has no result, so the next time its state is read it is queued.
// - On demand, from Settings ("Check again").
// - When the owner says yes to spending money on an engine's account: until
//   then no check runs there by itself, as it is a paid turn.
//
// One check runs at a time; a check costs one short model turn. Automatic
// checks can be turned off (features.enforcementAutoCheck false); then only
// "Check again" runs one. Until an engine passes, or the owner vouches for
// it, routing reads its fact as unknown or false, so the router's
// `no-enforcement` rule keeps its models out of writer roles.
import { readyToRun, type DefaultSelectionContext, type SelectableInstance } from "../default-model-selection.ts";
import type { EngineEnforcementView, EnforcementResponse } from "../../shared/routing.ts";
import { enforcementFact, type EngineIdentity, type EnforcementStore } from "./enforcement.ts";
import { runEnforcementProbe, type ProbeAdapter, type ProbeOutcome } from "./enforcement-probe.ts";

export interface EnforcementCheckDeps {
  /** The store, or null while the routing spine is off. */
  store(): EnforcementStore | null;
  /** The registry's describe(), with the owner's enabled setting applied. */
  describe(): Promise<readonly (SelectableInstance & { displayName?: string })[]>;
  /** The engine an instance runs now. */
  identityOf(engine: SelectableInstance): EngineIdentity;
  /** The live adapter of an instance, or null. */
  adapter(instanceId: string): ProbeAdapter | null;
  context: Pick<DefaultSelectionContext, "refusal">;
  /** False when the owner turned automatic checks off. */
  automatic(): boolean;
  /** Whether the engine's model waits for the owner's yes to spending money:
   * then only the owner's own "Check again" runs a check. */
  waitsForYes?(engine: SelectableInstance, model: string): boolean;
  /** Something a Settings view shows changed. */
  changed?(): void;
  probe?: (input: { adapter: ProbeAdapter; model?: string }) => Promise<ProbeOutcome>;
  now?: () => number;
}

export interface EnforcementChecks {
  /** The fact routing reads for an engine as it stands. */
  fact(engine: SelectableInstance): boolean | null;
  /** Queue every ready engine with no result (startup: errors too). */
  sweep(options?: { retryErrors?: boolean }): Promise<void>;
  /** An engine's state was read: queue it when the engine it runs now has
   * no result. A no-op while automatic checks are off. */
  noted(engine: SelectableInstance): void;
  /** Run the check on this instance now (after any queued one). Null when
   * the instance is not live or the spine is off. */
  check(instanceId: string): Promise<EngineEnforcementView | null>;
  setOwner(instanceId: string, enforces: boolean | null): Promise<EngineEnforcementView | null>;
  view(): Promise<EnforcementResponse>;
  /** Each engine's view, from engines the caller already holds. */
  views(engines: readonly (SelectableInstance & { displayName?: string })[]): EngineEnforcementView[];
  /** Resolves when nothing is queued or running. */
  idle(): Promise<void>;
}

/** The instance cannot run a turn now, so a check would say nothing. */
export class EnforcementCheckRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnforcementCheckRefused";
  }
}

const keyString = (identity: EngineIdentity) => `${identity.driverKind}\u0000${identity.cli}\u0000${identity.version}\u0000${identity.harness}\u0000${identity.instance}`;

export function createEnforcementChecks(deps: EnforcementCheckDeps): EnforcementChecks {
  const now = deps.now ?? Date.now;
  const probe = deps.probe ?? runEnforcementProbe;
  /** Identities queued or running, and the instances being checked. */
  const pending = new Set<string>();
  const checking = new Set<string>();
  /** Queued checks the owner asked for: those run without the yes. */
  const asked = new Set<string>();
  let queue: Promise<void> = Promise.resolve();

  const viewOf = (engine: SelectableInstance & { displayName?: string }): EngineEnforcementView => {
    const identity = deps.identityOf(engine);
    const record = deps.store()?.get(identity) ?? null;
    const fact = enforcementFact(record);
    return {
      instanceId: engine.instanceId,
      driverKind: engine.driverKind,
      displayName: engine.displayName ?? engine.driverKind,
      engineVersion: identity.version || null,
      ready: readyToRun(engine, deps.context),
      checking: checking.has(engine.instanceId),
      probe: record?.probe ? { result: record.probe.result, detail: record.probe.detail, checkedAt: record.probe.checkedAt } : null,
      owner: record?.owner ?? null,
      perCallEnforcement: fact.enforces,
      source: fact.source,
      // A vouch for the version the engine ran before does not carry over;
      // until the owner decides for this one it is reported, not dropped.
      recheck: record?.owner ? null : deps.store()?.ownerOnOtherVersion(identity) ?? null,
    };
  };

  /** Queue one check; resolves when it has run. */
  const enqueue = (engine: SelectableInstance): Promise<void> => {
    const identity = deps.identityOf(engine);
    const key = keyString(identity);
    pending.add(key);
    checking.add(engine.instanceId);
    deps.changed?.();
    const run = queue.then(async () => {
      try {
        const store = deps.store();
        const adapter = deps.adapter(engine.instanceId);
        if (!store) return;
        // The account may have started to charge while the check was queued.
        if (!asked.has(key) && deps.waitsForYes?.(engine, engine.models.default)) return;
        const model = engine.models.default.trim() || undefined;
        const outcome: ProbeOutcome = adapter
          ? await probe({ adapter, ...(model ? { model } : {}) }).catch((error: unknown) => ({
            result: "error" as const, detail: `The check could not run: ${error instanceof Error ? error.message : String(error)}`,
          }))
          : { result: "error", detail: "The engine is not running in Hattera." };
        store.recordProbe(identity, { ...outcome, checkedAt: now(), instanceId: engine.instanceId });
        console.log(`[enforcement] ${engine.instanceId} (${identity.driverKind} ${identity.version || `no version, on Hattera ${identity.harness}`}): ${outcome.result}`);
      } catch (error) {
        console.error(`[enforcement] could not record the check of ${engine.instanceId}: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        pending.delete(key);
        asked.delete(key);
        checking.delete(engine.instanceId);
        deps.changed?.();
      }
    });
    queue = run;
    return run;
  };

  const due = (engine: SelectableInstance, retryErrors: boolean): boolean => {
    const store = deps.store();
    if (!store || !readyToRun(engine, deps.context) || !deps.adapter(engine.instanceId) || deps.waitsForYes?.(engine, engine.models.default)) return false;
    const identity = deps.identityOf(engine);
    if (pending.has(keyString(identity))) return false;
    const record = store.get(identity);
    if (!record || (!record.probe && !record.owner)) return true;
    return retryErrors && !record.owner && record.probe?.result === "error";
  };

  const live = async (instanceId: string) => (await deps.describe()).find((engine) => engine.instanceId === instanceId) ?? null;

  return {
    fact(engine) {
      return enforcementFact(deps.store()?.get(deps.identityOf(engine)) ?? null).enforces;
    },
    async sweep(options = {}) {
      if (!deps.automatic() || !deps.store()) return;
      for (const engine of await deps.describe()) {
        if (due(engine, options.retryErrors === true)) void enqueue(engine);
      }
    },
    noted(engine) {
      if (deps.automatic() && due(engine, false)) void enqueue(engine);
    },
    async check(instanceId) {
      if (!deps.store()) return null;
      const engine = await live(instanceId);
      if (!engine || !deps.adapter(instanceId)) return null;
      if (!readyToRun(engine, deps.context)) {
        throw new EnforcementCheckRefused(`${instanceId} cannot run a turn now (${engine.snapshot.reason ?? engine.snapshot.state}), so it cannot be checked. Sign it in or turn it on first.`);
      }
      asked.add(keyString(deps.identityOf(engine)));
      if (!pending.has(keyString(deps.identityOf(engine)))) await enqueue(engine);
      else await queue;
      const after = await live(instanceId);
      return after ? viewOf(after) : null;
    },
    async setOwner(instanceId, enforces) {
      const store = deps.store();
      if (!store) return null;
      const engine = await live(instanceId);
      if (!engine) return null;
      store.setOwner(deps.identityOf(engine), enforces, now());
      deps.changed?.();
      return viewOf(engine);
    },
    async view() {
      return { automatic: deps.automatic(), engines: (await deps.describe()).map(viewOf) };
    },
    views: (engines) => engines.map(viewOf),
    async idle() {
      let last: Promise<void>;
      do {
        last = queue;
        await last;
      } while (last !== queue);
    },
  };
}
