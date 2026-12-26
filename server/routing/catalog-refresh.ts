// Catalog re-probe (P1-19). An engine's model list used to be probed once,
// when its driver was created; a probe that timed out left it empty until a
// restart or a manual refresh, and an engine with no models is never a
// candidate. This scheduler probes again:
//
// - in the detection pass that first sees an engine available (installed,
//   repaired, or back after a failure);
// - in the pass that sees it report another version: an update may have
//   brought models;
// - every CATALOG_REFRESH_MS while its catalog is healthy;
// - after a failed or empty probe, with backoff: PROBE_BACKOFF_BASE_MS, then
//   doubling, never more than CATALOG_REFRESH_MS apart.
//
// One probe per engine at a time: a probe can start a process, and a pass
// that finds one still running leaves it be. Each pass is also a detection
// pass (P1-18): it re-reads which engines are available.
import type { CatalogState } from "../../shared/routing.ts";

/** A healthy catalog is probed again this often. */
export const CATALOG_REFRESH_MS = 30 * 60_000;
/** The first retry after a failed or empty probe; each further failure doubles it. */
export const PROBE_BACKOFF_BASE_MS = 60_000;
/** How often a detection pass runs. */
export const DETECTION_PASS_MS = 2 * 60_000;

/** One engine as a detection pass sees it. */
export interface CatalogEngine {
  instanceId: string;
  /** Its binary answers and it is turned on. */
  available: boolean;
  /** The version it reports; null or absent when it reports none. */
  version?: string | null;
  catalog: CatalogState | null;
}

export interface CatalogSource {
  /** One detection pass: every engine whose catalog can be probed. */
  engines(): Promise<readonly CatalogEngine[]>;
  /** Probe one engine's catalog; the catalog it left. */
  probe(instanceId: string): Promise<CatalogState | null>;
}

export interface CatalogRefreshOptions {
  now?: () => number;
  /** After every probe, with what it left: the pool syncs here. */
  onProbed?: (instanceId: string, catalog: CatalogState | null) => void | Promise<void>;
}

export interface CatalogRefresher {
  /** One detection pass, and the probes it is due; resolves when they end. */
  pass(): Promise<void>;
  /** Run a pass every DETECTION_PASS_MS (and one now) until stop(). */
  start(): void;
  stop(): void;
}

interface Schedule {
  available: boolean;
  /** The last version it reported. */
  version: string | null;
  /** Probes in a row that left no models. */
  failures: number;
  nextAt: number;
}

const healthy = (catalog: CatalogState | null) => catalog?.state === "ok";

/** When the next probe is due after one that ended at `at`. */
function nextProbe(at: number, failures: number): number {
  if (!failures) return at + CATALOG_REFRESH_MS;
  return at + Math.min(PROBE_BACKOFF_BASE_MS * 2 ** (failures - 1), CATALOG_REFRESH_MS);
}

export function createCatalogRefresher(source: CatalogSource, options: CatalogRefreshOptions = {}): CatalogRefresher {
  const now = options.now ?? Date.now;
  const schedules = new Map<string, Schedule>();
  const inflight = new Map<string, Promise<void>>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const probe = (instanceId: string): Promise<void> => {
    const running = (async () => {
      let catalog: CatalogState | null;
      try {
        catalog = await source.probe(instanceId);
      } catch (error) {
        // The driver records its own probe failures; this is a failure to
        // ask at all, which counts the same for the schedule.
        catalog = { state: "probe_failed", reason: error instanceof Error ? error.message : String(error), observedAt: now(), models: 0 };
      }
      const schedule = schedules.get(instanceId);
      if (schedule) {
        schedule.failures = healthy(catalog) ? 0 : schedule.failures + 1;
        schedule.nextAt = nextProbe(now(), schedule.failures);
      }
      await options.onProbed?.(instanceId, catalog);
    })().finally(() => inflight.delete(instanceId));
    inflight.set(instanceId, running);
    return running;
  };

  const pass = async () => {
    const engines = await source.engines();
    const at = now();
    const due: Promise<void>[] = [];
    for (const engine of engines) {
      const known = schedules.get(engine.instanceId);
      if (!engine.available) {
        schedules.set(engine.instanceId, { available: false, version: engine.version ?? known?.version ?? null, failures: known?.failures ?? 0, nextAt: Infinity });
        continue;
      }
      if (!known) {
        // First sight of an available engine: its driver probed when it was
        // created, so the schedule starts from that probe.
        const failures = healthy(engine.catalog) ? 0 : 1;
        schedules.set(engine.instanceId, { available: true, version: engine.version ?? null, failures, nextAt: nextProbe(engine.catalog?.observedAt ?? at, failures) });
      } else {
        // Became available in this pass, or was updated: probe now. A pass
        // that read no version says nothing about one.
        const updated = !!engine.version && known.version !== null && engine.version !== known.version;
        if (!known.available || updated) known.nextAt = at;
        known.available = true;
        // A probe still running may have asked the old version: look again.
        if (!inflight.has(engine.instanceId)) known.version = engine.version ?? known.version;
      }
      const schedule = schedules.get(engine.instanceId)!;
      if (at >= schedule.nextAt && !inflight.has(engine.instanceId)) due.push(probe(engine.instanceId));
    }
    // An engine no longer configured has no schedule to keep.
    const present = new Set(engines.map((engine) => engine.instanceId));
    for (const id of schedules.keys()) if (!present.has(id)) schedules.delete(id);
    await Promise.all(due);
  };

  return {
    pass,
    start() {
      if (timer) return;
      const run = () => { void pass().catch((error) => console.warn(`[catalog-refresh] detection pass failed: ${error instanceof Error ? error.message : String(error)}`)); };
      timer = setInterval(run, DETECTION_PASS_MS);
      timer.unref?.();
      run();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

/** What the scheduler reads of the provider registry. */
export interface CatalogRegistry {
  detect(): Promise<void>;
  instances(): ReadonlyArray<{ instanceId: string; enabled: boolean; refreshModels?: unknown }>;
  snapshot(instanceId: string): Promise<{ state: "available" | "unavailable"; version?: string | null }>;
  catalogState(instanceId: string): CatalogState | null;
  refreshModels(instanceId: string): Promise<boolean>;
}

/** The registry as a catalog source: each pass runs a detection pass and
 * checks every engine that can re-probe its catalog. */
export function registryCatalogSource(registry: CatalogRegistry): CatalogSource {
  return {
    async engines() {
      await registry.detect();
      const probeable = registry.instances().filter((instance) => typeof instance.refreshModels === "function");
      return Promise.all(probeable.map(async (instance) => {
        const snapshot = instance.enabled ? await registry.snapshot(instance.instanceId) : null;
        return { instanceId: instance.instanceId, available: snapshot?.state === "available", version: snapshot?.version ?? null, catalog: registry.catalogState(instance.instanceId) };
      }));
    },
    async probe(instanceId) {
      await registry.refreshModels(instanceId);
      return registry.catalogState(instanceId);
    },
  };
}
