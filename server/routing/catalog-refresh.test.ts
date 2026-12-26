// P1-19 acceptance: an engine's model catalog is re-probed when the engine
// becomes available and on a schedule, with backoff after failures, and an
// available engine without models is a visible state the router excludes.
// The engine here is the ACP driver with an injected catalog loader (the
// probe's answer) and a fake binary under the test's own folder (its
// version check), so nothing on this machine takes part.
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ModelCatalog } from "../contracts.ts";
import { createOpenCodeDriver } from "../drivers/acp/opencode-go.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import type { CatalogState } from "../../shared/routing.ts";
import {
  CATALOG_REFRESH_MS,
  PROBE_BACKOFF_BASE_MS,
  createCatalogRefresher,
  registryCatalogSource,
  type CatalogEngine,
} from "./catalog-refresh.ts";
import { routerWorld } from "./lead-routing.ts";
import { noMatchFacts } from "./match-record.ts";
import { createPoolStore } from "./pool.ts";
import { candidates, UNKNOWN_HEADROOM } from "./router.ts";
import { DOING_ASSURANCE } from "./assurance.ts";

const posix = describe.skipIf(process.platform === "win32");
const MODELS: ModelCatalog = { default: "fixture/one", options: [{ id: "fixture/one", label: "One" }, { id: "fixture/two", label: "Two" }] };
const timeout = () => Object.assign(new Error("OpenCode did not list its models in time"), { timedOut: true });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "omb-catalog-refresh-"));
}

function fakeBinary(dir: string, name = "engine"): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, "#!/bin/sh\necho fixture 1.0.0\n");
  chmodSync(file, 0o755);
  return file;
}

/** A loader that answers each probe with the next scripted outcome. */
function scriptedLoader(outcomes: Array<ModelCatalog | Error>) {
  const calls = { count: 0 };
  const loader = async (): Promise<ModelCatalog> => {
    const outcome = outcomes[Math.min(calls.count, outcomes.length - 1)]!;
    calls.count += 1;
    if (outcome instanceof Error) throw outcome;
    return structuredClone(outcome);
  };
  return { loader, calls };
}

let engines = 0;
/** A fresh instance id each time: drivers keep a per-instance startup cache. */
async function engineFixture(outcomes: Array<ModelCatalog | Error>, cli: string) {
  const id = `engine-${++engines}`;
  const { loader, calls } = scriptedLoader(outcomes);
  const driver = createOpenCodeDriver(loader);
  const registry = new ProviderRegistry([driver]);
  cleanups.push(() => registry.disposeAll());
  await registry.load({ [id]: { driver: driver.driverKind, config: { cli } } });
  return { registry, calls, id };
}

function poolFixture() {
  const hdb: Hdb = openHdb({ dataDir: scratch(), appVersion: "9.9.9" });
  cleanups.push(() => hdb.close());
  return createPoolStore(hdb);
}

posix("catalog re-probe against a live registry (P1-19)", () => {
  it("fills a catalog whose first probe timed out on the next probe, without a restart, and the pool gains its models", async () => {
    const { registry, calls, id } = await engineFixture([timeout(), MODELS], fakeBinary(scratch()));
    // The boot probe (driver create) timed out: available, no models, with the reason.
    expect(calls.count).toBe(1);
    const [boot] = await registry.describe();
    expect(boot!.snapshot.state).toBe("available");
    expect(boot!.catalog).toMatchObject({ state: "probe_failed", models: 0, reason: expect.stringContaining("did not list its models") });

    const pool = poolFixture();
    const selectable = async () => (await registry.describe()).map((row) => ({ ...row, enabled: true }));
    pool.sync(await selectable());
    expect(pool.list(await selectable()).entries).toEqual([]);

    let clock = Date.now();
    const refresher = createCatalogRefresher(registryCatalogSource(registry), {
      now: () => clock,
      onProbed: async () => { pool.sync(await selectable()); },
    });
    await refresher.pass();
    expect(calls.count).toBe(1); // backing off from the failed boot probe
    clock += PROBE_BACKOFF_BASE_MS;
    await refresher.pass();
    expect(calls.count).toBe(2);

    expect(registry.get(id)!.models.options.map((option) => option.id)).toEqual(["fixture/one", "fixture/two"]);
    expect(registry.catalogState(id)).toMatchObject({ state: "ok", reason: null, models: 2 });
    expect(pool.list(await selectable()).entries.map((entry) => entry.model)).toEqual(["fixture/one", "fixture/two"]);
  });

  it("probes an engine within the detection pass that first finds it available", async () => {
    const dir = scratch();
    const cli = join(dir, "engine");
    const { registry, calls, id } = await engineFixture([MODELS], cli);
    const refresher = createCatalogRefresher(registryCatalogSource(registry));
    await refresher.pass();
    expect(calls.count).toBe(1); // only the boot probe: the binary is not there

    fakeBinary(dir);
    await refresher.pass();
    expect(calls.count).toBe(2);
    expect(registry.catalogState(id)).toMatchObject({ state: "ok", models: 2 });
  });

  it("shows an available engine with an empty catalog as available, no models, and the router excludes it as no-models", async () => {
    const { registry, id } = await engineFixture([{ default: "", options: [] }], fakeBinary(scratch()));
    const rows = (await registry.describe()).map((row) => ({ ...row, enabled: true }));
    expect(rows[0]!.snapshot.state).toBe("available");
    expect(rows[0]!.catalog).toMatchObject({ state: "empty", models: 0, reason: expect.stringContaining("no models") });

    const pool = poolFixture();
    pool.sync(rows);
    const world = routerWorld({ engines: rows, declared: (id) => registry.get(id)?.adapter.capabilities ?? null, context: {},
      pool: pool.list(rows), runs: [], matchFacts: noMatchFacts, quota: UNKNOWN_HEADROOM, now: Date.now() });
    expect(world.engines[0]!.catalog).toMatchObject({ state: "empty", models: 0 });
    const tier = pool.tiers()[0]!;
    const list = candidates(world, { roleId: "worker", defaultTier: tier, writerClass: "none", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE, allowedTiers: pool.tiers(), highRiskTiers: [], diversity: [],
      required: {}, bots: [], botsSource: "none", source: "seed", updatedAt: 1 });
    expect(list.candidates).toEqual([]);
    expect(list.excluded).toEqual([expect.objectContaining({ key: { instanceId: id, model: "", variant: "" }, code: "no-models",
      detail: expect.stringContaining("no models") })]);
  });
});

describe("catalog re-probe schedule (P1-19)", () => {
  const failed = (at: number): CatalogState => ({ state: "probe_failed", reason: "no answer", observedAt: at, models: 0 });

  /** One engine the scheduler sees; each probe fails and is recorded. */
  function failingEngine(start: number) {
    let clock = start;
    let available = true;
    let catalog: CatalogState = failed(start);
    const probes: number[] = [];
    const refresher = createCatalogRefresher({
      engines: async (): Promise<CatalogEngine[]> => [{ instanceId: "engine", available, catalog }],
      probe: async () => {
        probes.push(clock - start);
        catalog = failed(clock);
        return catalog;
      },
    }, { now: () => clock });
    return {
      refresher, probes,
      advance: (ms: number) => { clock += ms; },
      setAvailable: (value: boolean) => { available = value; },
    };
  }

  it("backs off after failed probes: three failures in a row probe no more often than the schedule allows", async () => {
    // Seen available at boot with a failed probe: retries at 1, 2, 4, 8 ... minutes.
    const engine = failingEngine(1_000_000);
    for (let elapsed = 0; elapsed <= 10 * 60_000; elapsed += 10_000) {
      await engine.refresher.pass();
      engine.advance(10_000);
    }
    const base = PROBE_BACKOFF_BASE_MS;
    expect(engine.probes).toEqual([base, base + 2 * base, base + 2 * base + 4 * base]);
  });

  it("never waits longer than the refresh period between probes", async () => {
    const engine = failingEngine(0);
    for (let elapsed = 0; elapsed <= 3 * CATALOG_REFRESH_MS; elapsed += 60_000) {
      await engine.refresher.pass();
      engine.advance(60_000);
    }
    const gaps = engine.probes.slice(1).map((at, index) => at - engine.probes[index]!);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(CATALOG_REFRESH_MS);
  });

  it("re-probes a healthy catalog every refresh period", async () => {
    let clock = 0;
    const probes: number[] = [];
    const ok = (): CatalogState => ({ state: "ok", reason: null, observedAt: clock, models: 3 });
    let catalog = ok();
    const refresher = createCatalogRefresher({
      engines: async () => [{ instanceId: "engine", available: true, catalog }],
      probe: async () => { probes.push(clock); catalog = ok(); return catalog; },
    }, { now: () => clock });
    for (; clock <= 2 * CATALOG_REFRESH_MS; clock += 60_000) await refresher.pass();
    expect(probes).toEqual([CATALOG_REFRESH_MS, 2 * CATALOG_REFRESH_MS]);
  });

  it("lists again in the pass that sees an engine report another version, each engine by itself", async () => {
    const versions: Record<string, string | null> = { one: "1.0.0", two: "5.0.0" };
    let clock = 0;
    let gate: Promise<void> | null = null;
    const probes: string[] = [];
    const refresher = createCatalogRefresher({
      engines: async () => Object.entries(versions).map(([instanceId, version]) => ({ instanceId, available: true, version, catalog: { state: "ok", reason: null, observedAt: 0, models: 1 } })),
      probe: async (instanceId) => { probes.push(`${instanceId} ${versions[instanceId]}`); await gate; return { state: "ok", reason: null, observedAt: clock, models: 2 }; },
    }, { now: () => clock });
    const pass = async () => { clock += 60_000; await refresher.pass(); };
    await pass();
    // A pass that could not read a version says nothing about one.
    versions.one = null;
    await pass();
    versions.one = "1.0.0";
    await pass();
    expect(probes).toEqual([]);
    versions.one = "1.1.0";
    await pass();
    await pass();
    expect(probes).toEqual(["one 1.1.0"]);
    // Updated again while that listing still runs: it is listed once more.
    let release!: () => void;
    gate = new Promise((resolve) => { release = resolve; });
    versions.two = "5.1.0";
    const slow = pass();
    await new Promise((resolve) => setTimeout(resolve, 0));
    versions.two = "5.2.0";
    await pass();
    release();
    await slow;
    await pass();
    expect(probes).toEqual(["one 1.1.0", "two 5.1.0", "two 5.2.0"]);
  });

  it("probes at once when an engine comes back, and runs one probe per engine at a time", async () => {
    let clock = 0;
    let available = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let running = 0;
    let most = 0;
    const refresher = createCatalogRefresher({
      engines: async () => [{ instanceId: "engine", available, catalog: { state: "empty", reason: "none yet", observedAt: 0, models: 0 } }],
      probe: async () => {
        running += 1;
        most = Math.max(most, running);
        await gate;
        running -= 1;
        return { state: "ok", reason: null, observedAt: clock, models: 1 };
      },
    }, { now: () => clock });
    await refresher.pass();
    expect(running).toBe(0);
    available = true;
    const first = refresher.pass();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(running).toBe(1);
    // A pass while the probe is still out does not start another.
    clock += CATALOG_REFRESH_MS * 2;
    const second = refresher.pass();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(most).toBe(1);
    release();
    await Promise.all([first, second]);
    expect(most).toBe(1);
  });
});
