// The driver contract for model facts (rnd/model-facts.md rule 6). Every
// driver's catalog output is checked the same way:
// - every price and auth a driver reports carries a source;
// - `unknown` (or no fact at all) when the provider said nothing;
// - no fact is derived from the model id's text: renaming the ids leaves
//   every fact where it was.
// A new driver is in BUILT_IN_DRIVERS, so it runs here before it merges.
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FACT_SOURCES, modelAuthOf, modelPriceOf } from "../../shared/routing.ts";
import { ensureDirs } from "../config.ts";
import type { ModelCatalog, ProviderInstance } from "../contracts.ts";
import { discoverOpenCodeModels, openCodeModelAuth, parseOpenCodeModelsOutput, resetOpenCodeModelCache } from "./acp/opencode-go.ts";
import { setOpenCodeModelsDevSource } from "./acp/opencode-listed-prices.ts";
import { BUILT_IN_DRIVERS } from "./builtIn.ts";

type Option = ModelCatalog["options"][number];
const SOURCES: readonly string[] = FACT_SOURCES;

/** The contract for one catalog row: a reported fact is well formed, names
 * one of the defined sources, and is `unknown` only as a whole. */
function expectSourcedFacts(option: Option, where: string): void {
  if (option.price !== undefined) {
    expect(modelPriceOf(option.price), `${where}: price is not a well-formed fact`).toEqual(option.price);
    if (option.price.basis === "unknown") expect(option.price.source, where).toBe("unknown");
    else expect(SOURCES, `${where}: price ${option.price.basis} has no source`).toContain(option.price.source);
  }
  if (option.auth !== undefined) {
    expect(modelAuthOf(option.auth), `${where}: auth is not a well-formed fact`).toEqual(option.auth);
    if (option.auth.value === "unknown") expect(option.auth.source, where).toBe("unknown");
    else expect(SOURCES, `${where}: auth ${option.auth.value} has no source`).toContain(option.auth.source);
  }
}

const facts = (catalog: ModelCatalog | null) => (catalog?.options ?? []).map((option) => ({ price: option.price, auth: option.auth }));

describe("every built-in driver's catalog reports sourced facts", () => {
  const made: ProviderInstance[] = [];
  const homes: string[] = [];
  beforeEach(() => {
    ensureDirs();
    // No driver may reach a provider here: a catalog fetch fails.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
  });
  afterEach(async () => {
    for (const instance of made.splice(0)) await instance.dispose();
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
    vi.unstubAllGlobals();
    resetOpenCodeModelCache();
  });

  it.each(BUILT_IN_DRIVERS.map((driver) => [driver.driverKind, driver] as const))("%s", async (_kind, driver) => {
    const home = mkdtempSync(join(tmpdir(), "omb-catalog-contract-"));
    homes.push(home);
    const instance = await driver.create({
      instanceId: `contract-${driver.driverKind}`, displayName: driver.driverKind, enabled: true,
      // As the registry does: create() takes a decoded config.
      config: driver.decodeConfig(driver.driverKind === "customAcp" ? { cli: "echo" } : {}),
      environment: { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: join(home, "data"), XDG_CACHE_HOME: join(home, "cache") },
    });
    made.push(instance);
    for (const option of instance.models.options) expectSourcedFacts(option, `${driver.driverKind} ${option.id}`);
  });
});

// OpenCode is the driver whose catalog lists prices and per-model sign-in,
// so its real output shapes run through the contract too: OpenCode 1's
// `models --verbose` records (recorded shape, see opencode-go.test.ts) and
// the per-model sign-in Hattera's credential check gives.
describe("OpenCode's catalog facts follow what OpenCode listed, never the id", () => {
  let scratch = "";
  // OpenCode 1 prints no date: its prices are dated by when Hattera read
  // them, so the clock is pinned.
  const READ_AT = Date.parse("2026-12-15T09:00:00.000Z");
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: READ_AT });
    resetOpenCodeModelCache();
    scratch = mkdtempSync(join(tmpdir(), "omb-catalog-contract-opencode-"));
  });
  afterEach(() => {
    vi.useRealTimers();
    resetOpenCodeModelCache();
    rmSync(scratch, { recursive: true, force: true });
  });

  const records = [
    { name: "Listed Free", cost: { input: 0, output: 0 } },
    { name: "Listed Paid", cost: { input: 3, output: 15 } },
    { name: "Says Nothing" },
    { name: "Local", api: { url: "http://127.0.0.1:11434/v1" } },
  ];
  // Pretty-printed, as the CLI prints each record.
  const verbose = (ids: readonly string[]) => ids.flatMap((id, index) => [id, JSON.stringify(records[index], null, 2)]).join("\n");
  const plainIds = ["zen/alpha", "zen/beta", "zen/gamma", "lab/delta"];
  // The same records under ids that carry every name hint a guess could read.
  const hintedIds = ["zen/alpha-paid", "zen/beta-free", "zen/gamma-free", "lab/delta-free"];

  it("prices only listed models, with the provider as source, and leaves the rest unknown", () => {
    const catalog = parseOpenCodeModelsOutput(verbose(plainIds));
    for (const option of catalog?.options ?? []) expectSourcedFacts(option, `opencode ${option.id}`);
    expect(catalog?.options.map((option) => option.price)).toEqual([
      { basis: "free", source: "provider-listed", asOf: READ_AT },
      { basis: "metered", usdPerMTok: { input: 3, output: 15 }, source: "provider-listed", asOf: READ_AT },
      undefined,
      undefined,
    ]);
  });

  it("gives the same price facts whatever the ids say", () => {
    const plain = facts(parseOpenCodeModelsOutput(verbose(plainIds)));
    resetOpenCodeModelCache();
    const hinted = facts(parseOpenCodeModelsOutput(verbose(hintedIds)));
    expect(hinted).toEqual(plain);
  });

  it("gives sign-in facts from credentials only, the same whatever the ids or prices say", () => {
    mkdirSync(join(scratch, "data", "opencode"), { recursive: true });
    writeFileSync(join(scratch, "data", "opencode", "auth.json"), JSON.stringify({ zen: { type: "api", key: "fixture" } }));
    const env = { HOME: scratch, XDG_DATA_HOME: join(scratch, "data"), XDG_CONFIG_HOME: join(scratch, "config") };
    const keyEnv = () => [];
    const signIn = (ids: readonly string[]) => {
      resetOpenCodeModelCache();
      const catalog = parseOpenCodeModelsOutput(verbose(ids));
      const options = openCodeModelAuth(catalog?.options ?? [], env, keyEnv);
      for (const option of options) expectSourcedFacts(option, `opencode ${option.id}`);
      return options.map((option) => option.auth);
    };
    const plain = signIn(plainIds);
    expect(plain).toEqual([
      { value: "present", source: "probed" },
      { value: "present", source: "probed" },
      { value: "present", source: "probed" },
      // No credential for `lab`, and OpenCode does not say whether its
      // models need one: unknown, not `none` and not `missing`.
      { value: "unknown", source: "unknown" },
    ]);
    expect(signIn(hintedIds)).toEqual(plain);
  });
});

// OpenCode 2's ACP list carries no prices: they come from OpenCode's own
// models catalog file (models.dev's shape, under its XDG cache), keyed by the
// same providerID/modelID the list uses. The contract holds there too.
describe("OpenCode 2's price facts come from its catalog file, never the id", () => {
  const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-acp-cli.ts");
  let scratch = "";
  beforeEach(() => {
    resetOpenCodeModelCache();
    scratch = mkdtempSync(join(tmpdir(), "omb-catalog-contract-opencode2-"));
    // Only the file here: Hattera's models.dev catalog has its own tests
    // (opencode-go.test.ts), and the bundled snapshot is not a fixture.
    setOpenCodeModelsDevSource(() => ({ updatedAt: new Date(0).toISOString(), providers: {} }));
  });
  afterEach(() => {
    resetOpenCodeModelCache();
    setOpenCodeModelsDevSource(null);
    rmSync(scratch, { recursive: true, force: true });
  });

  const costs = [{ input: 0, output: 0 }, { input: 3, output: 15 }, undefined];
  /** The ACP list offers every id; the file lists all but the last, whose
   * provider it lacks, with the costs above (the third with none). */
  const discover = async (ids: readonly string[], catalogFile = true) => {
    resetOpenCodeModelCache();
    const cache = join(scratch, ids.join(",").replace(/[^a-z0-9]+/giu, "_"));
    if (catalogFile) {
      const catalog: Record<string, { id: string; models: Record<string, unknown> }> = {};
      ids.slice(0, -1).forEach((id, index) => {
        const provider = id.slice(0, id.indexOf("/"));
        catalog[provider] ??= { id: provider, models: {} };
        catalog[provider].models[id.slice(id.indexOf("/") + 1)] = { name: id, ...(costs[index] ? { cost: costs[index] } : {}) };
      });
      mkdirSync(join(cache, "opencode"), { recursive: true });
      writeFileSync(join(cache, "opencode", "models.json"), JSON.stringify(catalog));
    }
    const catalog = await discoverOpenCodeModels({
      ...process.env, HOME: scratch, XDG_CACHE_HOME: cache, FAKE_ACP_MODELS_LIST: "v2", FAKE_ACP_MODELS: ids.join(","),
    }, FAKE_CLI);
    for (const option of catalog.options) expectSourcedFacts(option, `opencode ${option.id}`);
    return catalog.options.map((option) => option.price && { basis: option.price.basis, source: option.price.source, usdPerMTok: "usdPerMTok" in option.price ? option.price.usdPerMTok : undefined });
  };
  const plainIds = ["zen/alpha", "zen/beta", "zen/gamma", "lab/delta"];
  const hintedIds = ["zen/alpha-paid", "zen/beta-free", "zen/gamma-free", "lab/delta-free"];

  it("prices what the file lists, provider-listed, and leaves the rest unknown", async () => {
    expect(await discover(plainIds)).toEqual([
      { basis: "free", source: "provider-listed", usdPerMTok: undefined },
      { basis: "metered", source: "provider-listed", usdPerMTok: { input: 3, output: 15 } },
      // Listed without a cost, and not listed at all.
      undefined,
      undefined,
    ]);
  });

  it("gives the same facts under renamed ids", async () => {
    expect(await discover(hintedIds)).toEqual(await discover(plainIds));
  });

  it("knows no price without the file, whatever the ids say", async () => {
    expect(await discover(hintedIds, false)).toEqual([undefined, undefined, undefined, undefined]);
  });
});

// The rule the owner asked `rg` to confirm: no driver source reads a price
// or sign-in from a model id's text. A regex over "free" in a driver's own
// code is that guess.
describe("no driver derives a fact from id text", () => {
  const driversDir = dirname(fileURLToPath(import.meta.url));
  const sources = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory()
    ? sources(join(dir, entry.name))
    : entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [join(dir, entry.name)] : []);

  it("has no regex over `free` in driver code", () => {
    const offenders = sources(driversDir).filter((path) => /free[^\n]*\/[a-z]*\.test\(/iu.test(readFileSync(path, "utf8")));
    expect(offenders).toEqual([]);
  });
});
