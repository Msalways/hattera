// A later start must not wait out engine model discovery before listen.
// The first run still does, so the seeded bot's default model stays the one
// discovery would have chosen. A turn that needs the list waits for the
// refresh already in flight instead of reading the saved catalog early.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR } from "./config.ts";
import type { ModelCatalog, ProviderDriver, ProviderInstance, SendTurnInput } from "./contracts.ts";
import { createAcpDriver, type AcpSupport } from "./drivers/acp/core.ts";
import { ProviderRegistry } from "./harness/registry.ts";
import * as procs from "./procs.ts";
import { openStartupModelCatalog, readStartupModelCache, writeStartupModelCache } from "./startup-model-catalog.ts";
import { routingRowSchema } from "../shared/provider-policy.ts";

const CACHED: ModelCatalog = {
  default: "cached-model",
  options: [{ id: "cached-model", label: "Cached" }],
};
const FRESH: ModelCatalog = {
  default: "fresh-model",
  options: [{ id: "fresh-model", label: "Fresh" }],
};

function seedBots(): void {
  mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "bot-1" }]));
}

function deferredCatalog(): { promise: Promise<ModelCatalog>; release: (catalog: ModelCatalog) => void } {
  let release: (catalog: ModelCatalog) => void = () => {};
  const promise = new Promise<ModelCatalog>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function slowDriver(gate: Promise<ModelCatalog>): {
  driver: ProviderDriver<Record<string, unknown>>;
  seenByTurn: () => ModelCatalog | null;
} {
  let seen: ModelCatalog | null = null;
  const driver: ProviderDriver<Record<string, unknown>> = {
    driverKind: "slow-catalog",
    metadata: { displayName: "Slow catalog" },
    models: { default: "static-model", options: [{ id: "static-model", label: "Static" }] },
    decodeConfig: (raw) => (raw ?? {}) as Record<string, unknown>,
    defaultConfig: () => ({}),
    async create(input): Promise<ProviderInstance> {
      let models = driver.models;
      const opened = await openStartupModelCatalog({
        instanceId: input.instanceId,
        use: (catalog) => { models = catalog; },
        current: () => models,
        refresh: async () => { models = await gate; },
      });
      const startupModelRefresh = opened?.pending;
      return {
        instanceId: input.instanceId,
        driverKind: "slow-catalog",
        displayName: input.displayName,
        enabled: input.enabled,
        get models() { return models; },
        ...(startupModelRefresh ? { startupModelRefresh } : {}),
        snapshot: async () => ({ state: "available", version: "0" }),
        adapter: {
          provider: "slow-catalog",
          capabilities: { sessionModelSwitch: "unsupported" },
          sendTurn: async () => {
            if (startupModelRefresh) await startupModelRefresh;
            seen = models;
            return { turnId: "turn-1" };
          },
          interruptTurn: async () => {},
          respondToRequest: async () => "unavailable" as const,
          hasSession: () => false,
          stopAll: async () => {},
          onEvent: () => () => {},
        },
        dispose: async () => {},
      };
    },
  };
  return { driver, seenByTurn: () => seen };
}

const acpSupport = (resolveModels: () => Promise<ModelCatalog>): AcpSupport => ({
  driverKind: "startup-catalog-test",
  displayName: "Startup catalog",
  models: { default: "static-model", options: [{ id: "static-model", label: "Static" }] },
  defaultCli: "startup-catalog-test",
  nativeSource: "startup-catalog-test.acp",
  loginNote: "not signed in",
  spawnArgs: () => [],
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
  resolveModels,
});

async function settledSoon(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(() => { settled = true; }, () => { settled = true; });
  // create() and registry.load() queue a handful of already-resolved awaits
  // (file cache, dispose, Promise.all). A refresh still sitting on the gate
  // never becomes settled inside this drain.
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
  return settled;
}

describe("startup model catalogs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(join(DATA_DIR, "bots.json"), { force: true });
    rmSync(join(DATA_DIR, "providers", "engine-models"), { recursive: true, force: true });
  });

  it("round-trips legacy catalogs and retains validated routing metadata", () => {
    writeStartupModelCache("legacy", CACHED);
    expect(readStartupModelCache("legacy")).toEqual(CACHED);
    const unknown = { value: null, evidenceRef: null, basis: "unreported", observedAt: null, validUntil: null, confidence: "unknown", sourceKind: null, sourceIdentity: null, catalogBinding: null };
    const facts = Object.fromEntries(["upstream", "billingRoute", "costClass", "accountPrices", "advertisedPrices", "toolUse", "imageInput", "contextTokens", "maturity", "hierarchy", "providerHierarchy", "taskSuitability"].map((key) => [key, unknown]));
    const routing = routingRowSchema.parse({
      identity: { workspaceId: "fixture", instanceId: "legacy", instanceGeneration: 1, driverKind: "fake", selector: "cached-model", upstreamId: null, billingRouteId: null, routeScope: "workspace" },
      origin: "cached", reportedModelFields: { id: "cached-model", provider: null, contextWindow: null, variants: [] }, facts, excludedClaims: [],
    });
    const withRouting: ModelCatalog = { default: CACHED.default, options: [{ ...CACHED.options[0]!, routing }] };
    writeStartupModelCache("legacy", withRouting);
    expect(readStartupModelCache("legacy")).toEqual(withRouting);
  });

  // A2: an engine's vendor survives a restart served from the saved catalog.
  it("keeps which row is the program's own choice through the saved catalog", () => {
    writeStartupModelCache("own-choice", { default: "auto", options: [{ id: "auto", label: "Auto", ownChoice: true }, { id: "big", label: "Big" }] });
    expect(readStartupModelCache("own-choice")!.options).toEqual([{ id: "auto", label: "Auto", ownChoice: true }, { id: "big", label: "Big" }]);
  });

  it("marks the program's own choice in a list saved before rows said so, and never a model of that name the person added", () => {
    seedBots();
    const used: ModelCatalog[] = [];
    const open = () => openStartupModelCatalog({ instanceId: "before-own-choice", ownChoice: "auto", use: (catalog) => { used.push(catalog); }, current: () => used.at(-1)!, refresh: async () => {} });
    writeStartupModelCache("before-own-choice", { default: "auto", options: [{ id: "auto", label: "Auto" }, { id: "big", label: "Big" }] });
    void open();
    writeStartupModelCache("before-own-choice", { default: "auto", options: [{ id: "auto", label: "Mine", custom: true }] });
    void open();
    expect(used.map((catalog) => catalog.options.map((option) => option.ownChoice))).toEqual([[true, undefined], [undefined]]);
  });

  it("keeps each model's vendor through the saved catalog", () => {
    writeStartupModelCache("vendor", { default: "m-one", options: [{ id: "m-one", label: "One", vendor: "vendor-a" }, { id: "m-two", label: "Two" }] });
    expect(readStartupModelCache("vendor")?.options).toEqual([{ id: "m-one", label: "One", vendor: "vendor-a" }, { id: "m-two", label: "Two" }]);
  });

  it("does not wait for a slow refresh when a later start already has a catalog", async () => {
    seedBots();
    writeStartupModelCache("slow", CACHED);
    const gate = deferredCatalog();
    const { driver } = slowDriver(gate.promise);
    const registry = new ProviderRegistry([driver]);
    const loading = registry.load({ slow: { driver: "slow-catalog" } });
    expect(await settledSoon(loading)).toBe(true);
    await loading;
    expect(registry.get("slow")!.models).toEqual(CACHED);
    expect(registry.get("slow")!.startupModelRefresh).toEqual(expect.any(Promise));
    gate.release(FRESH);
    await registry.get("slow")!.startupModelRefresh;
    expect(registry.get("slow")!.models).toEqual(FRESH);
  });

  it("still waits for discovery on the first run, when nothing is cached", async () => {
    const gate = deferredCatalog();
    const { driver } = slowDriver(gate.promise);
    const registry = new ProviderRegistry([driver]);
    const loading = registry.load({ slow: { driver: "slow-catalog" } });
    expect(await settledSoon(loading)).toBe(false);
    gate.release(FRESH);
    await loading;
    expect(registry.get("slow")!.models).toEqual(FRESH);
    expect(registry.get("slow")!.startupModelRefresh).toBeUndefined();
  });

  it("a turn waits for the in-flight refresh instead of the saved catalog", async () => {
    seedBots();
    writeStartupModelCache("slow", CACHED);
    const gate = deferredCatalog();
    const { driver, seenByTurn } = slowDriver(gate.promise);
    const registry = new ProviderRegistry([driver]);
    await registry.load({ slow: { driver: "slow-catalog" } });
    const instance = registry.get("slow")!;
    let finished = false;
    const turn = instance.adapter.sendTurn({ threadId: "thread-1", text: "hello" } satisfies SendTurnInput)
      .then(() => { finished = true; });
    expect(await settledSoon(turn)).toBe(false);
    expect(seenByTurn()).toBeNull();
    gate.release(FRESH);
    await turn;
    expect(finished).toBe(true);
    expect(seenByTurn()).toEqual(FRESH);
  });

  it("an ACP engine serves a saved catalog and lets the turn wait for the refresh", async () => {
    seedBots();
    writeStartupModelCache("cursor", CACHED);
    const gate = deferredCatalog();
    const spawn = vi.spyOn(procs, "spawnCli").mockImplementation(() => {
      throw new Error("spawned");
    });
    const driver = createAcpDriver(acpSupport(() => gate.promise));
    const creating = driver.create({
      instanceId: "cursor",
      displayName: "Cursor",
      environment: {},
      enabled: true,
      config: driver.defaultConfig(),
    });
    expect(await settledSoon(creating)).toBe(true);
    const instance = await creating;
    expect(instance.models).toEqual(CACHED);
    const turn = instance.adapter.sendTurn({ threadId: "thread-1", text: "hello", cwd: DATA_DIR });
    expect(await settledSoon(turn)).toBe(false);
    expect(spawn).not.toHaveBeenCalled();
    gate.release(FRESH);
    await expect(turn).rejects.toThrow("spawned");
    expect(instance.models).toEqual(FRESH);
    expect(spawn).toHaveBeenCalled();
    await instance.dispose();
  });
});
