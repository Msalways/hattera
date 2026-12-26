import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import { readStartupModelCache, startupModelCachePath, writeStartupModelCache } from "../startup-model-catalog.ts";
import { claudeServingVendor, ClaudeDriver, readClaudeModelCatalog, STATIC_CLAUDE_MODELS } from "./claude.ts";
import { ANTHROPIC_API_ORIGIN } from "./claude-models.ts";
import { catalogPriceLookup, type ModelCatalog as ModelsDevCatalog } from "../model-catalog/catalog.ts";

/** Never the CLI installed on this machine: creating an instance asks its CLI
 * for the models it lists. */
const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");

const scratchDirs: string[] = [];
/** The shipped rows as Claude Code serves them from Anthropic's own API,
 * labeled as the fallback they are when nothing listed models. */
const OFFICIAL = { default: STATIC_CLAUDE_MODELS.default, source: "fallback", options: STATIC_CLAUDE_MODELS.options.map((option) => ({ ...option, vendor: "anthropic" })) };

afterEach(() => {
  for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("readClaudeModelCatalog", () => {
  it("returns the official models when settings are missing", () => {
    expect(readClaudeModelCatalog({ HOME: join(tmpdir(), "omb-claude-missing-home") })).toEqual(OFFICIAL);
    expect(STATIC_CLAUDE_MODELS.options.slice(0, 2)).toEqual([
      { id: "claude-fable-5-1", label: "Claude Fable 5.1" },
      { id: "claude-fable-5", label: "Claude Fable 5" },
    ]);
    const ids = STATIC_CLAUDE_MODELS.options.map((option) => option.id);
    expect(STATIC_CLAUDE_MODELS.options[ids.indexOf("claude-opus-5-5")]).toEqual({
      id: "claude-opus-5-5",
      label: "Claude Opus 5.5",
      contextWindow: 1_000_000,
    });
    expect(ids.indexOf("claude-opus-5-5")).toBe(ids.indexOf("claude-opus-5") - 1);
    expect(STATIC_CLAUDE_MODELS.options[ids.indexOf("claude-sonnet-5-5")]).toEqual({
      id: "claude-sonnet-5-5",
      label: "Claude Sonnet 5.5",
      contextWindow: 1_000_000,
    });
    expect(ids.indexOf("claude-sonnet-5-5")).toBe(ids.indexOf("claude-sonnet-5") - 1);
    expect(STATIC_CLAUDE_MODELS.default).toBe("claude-sonnet-5");
  });

  it("lists ANTHROPIC_MODEL from the instance environment when settings are missing", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-missing-home-"));
    scratchDirs.push(home);
    const catalog = readClaudeModelCatalog({ HOME: join(home, "missing"), ANTHROPIC_MODEL: "MiniMax-M3" });
    // A model override is the person's own: no vendor. The official rows
    // keep Anthropic, as nothing points Claude Code elsewhere.
    expect(catalog.options).toEqual([...OFFICIAL.options, { id: "MiniMax-M3", label: "MiniMax-M3", custom: true }]);
  });

  it("tags extra settings models as custom and leaves official rows untagged", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-catalog-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({
        model: "claude-sonnet-5",
        availableModels: [{ id: "my-local-opus", name: "Local Opus" }],
        env: { ANTHROPIC_MODEL: "hosted-qwen" },
      }),
    );

    expect(readClaudeModelCatalog({ HOME: home })).toEqual({
      default: "claude-sonnet-5",
      source: "fallback",
      options: [
        ...OFFICIAL.options,
        { id: "my-local-opus", label: "Local Opus", custom: true },
        { id: "hosted-qwen", label: "hosted-qwen", custom: true },
      ],
    });
  });

  it("lists a newer Anthropic model from extraModels with the official rows, not as custom", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-catalog-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ extraModels: [{ id: "claude-sonnet-future-test", label: "Future Claude Sonnet" }, "omlx::local-qwen"] }),
    );

    expect(readClaudeModelCatalog({ HOME: home }).options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: "claude-sonnet-future-test", label: "Future Claude Sonnet", vendor: "anthropic" },
      { id: "omlx::local-qwen", label: "omlx::local-qwen", custom: true },
    ]);
  });

  it.each(["settings", "instance"])("keeps an official-looking model override custom for a compatible endpoint in %s", (source) => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-compatible-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    const override = {
      ANTHROPIC_BASE_URL: "https://compatible.example.test/anthropic",
      ANTHROPIC_AUTH_TOKEN: "fake-compatible-key",
      ANTHROPIC_MODEL: "claude-compatible-test",
    };
    writeFileSync(join(dir, "settings.json"), JSON.stringify({
      extraModels: [override.ANTHROPIC_MODEL],
      ...(source === "settings" ? { env: override } : {}),
    }));

    const catalog = readClaudeModelCatalog({ HOME: home, ...(source === "instance" ? override : {}) });
    expect(catalog.options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: override.ANTHROPIC_MODEL, label: override.ANTHROPIC_MODEL, custom: true },
    ]);
    // A compatible endpoint can serve anything: no row claims a vendor.
    expect(catalog.options.filter((option) => option.vendor)).toEqual([]);
  });

  it("keeps official-looking availableModels and customModels custom", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-custom-catalog-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({
      availableModels: ["claude-available-test"], customModels: ["claude-custom-test"],
    }));
    expect(readClaudeModelCatalog({ HOME: home }).options.slice(STATIC_CLAUDE_MODELS.options.length)).toEqual([
      { id: "claude-available-test", label: "claude-available-test", custom: true },
      { id: "claude-custom-test", label: "claude-custom-test", custom: true },
    ]);
  });

  it("does not list settings.model as a Custom leftover", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-leftover-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "settings.json"),
      JSON.stringify({ model: "orcarouter/Qwen3.8-27B-Uncensored-GGUF" }),
    );

    expect(readClaudeModelCatalog({ HOME: home })).toEqual(OFFICIAL);
  });

  // A2: the vendor comes from the settings Claude Code itself reads.
  it.each([
    [{}, "anthropic"],
    [{ CLAUDE_CODE_USE_BEDROCK: "1" }, "amazon-bedrock"],
    [{ CLAUDE_CODE_USE_VERTEX: "1" }, "google-vertex-anthropic"],
    [{ CLAUDE_CODE_USE_BEDROCK: "0" }, "anthropic"],
    [{ CLAUDE_CODE_USE_FOUNDRY: "1" }, undefined],
    [{ ANTHROPIC_BASE_URL: "https://gateway.example.test" }, undefined],
    // Anthropic's own default endpoint, set explicitly, is still Anthropic.
    [{ ANTHROPIC_BASE_URL: ANTHROPIC_API_ORIGIN }, "anthropic"],
    [{ ANTHROPIC_BASE_URL: `${ANTHROPIC_API_ORIGIN}/` }, "anthropic"],
    [{ ANTHROPIC_BASE_URL: `${ANTHROPIC_API_ORIGIN}/gateway` }, undefined],
    [{ ANTHROPIC_BASE_URL: ANTHROPIC_API_ORIGIN, CLAUDE_CODE_USE_BEDROCK: "1" }, undefined],
  ] as const)("reports the official rows' vendor from Claude Code's settings env %j", (settingsEnv, vendor) => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-vendor-"));
    scratchDirs.push(home);
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ env: settingsEnv }));
    const vendors = new Set(readClaudeModelCatalog({ HOME: home }).options.map((option) => option.vendor));
    expect([...vendors]).toEqual([vendor]);
  });

  it("prices a listed row by the concrete id Claude Code says it resolves to, from models.dev under the serving vendor", () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-price-"));
    scratchDirs.push(home);
    const catalog = { origin: "cache", updatedAt: "2026-01-01T00:00:00Z", providers: {
      anthropic: { id: "anthropic", name: "Anthropic", env: [], models: { "fixture-big-2": { id: "fixture-big-2", name: "Big 2", cost: { input: 5, output: 25 } } } },
    } } as unknown as ModelsDevCatalog;
    const prices = catalogPriceLookup({ get: () => catalog });
    const listed = { options: [
      { id: "default", label: "Default", resolvedModel: "fixture-big-2" },
      { id: "big", label: "Big", resolvedModel: "fixture-big-2" },
      // Claude Code gave no concrete id: the price stays unknown, whatever the alias says.
      { id: "fixture-big-2", label: "Big 2 by name" },
      { id: "other", label: "Other", resolvedModel: "fixture-unlisted" },
    ] };
    const asOf = Date.parse("2026-01-01T00:00:00Z");
    const price = { basis: "metered", usdPerMTok: { input: 5, output: 25 }, source: "provider-listed", asOf };
    expect(readClaudeModelCatalog({ HOME: home }, listed, prices).options).toEqual([
      { id: "default", label: "Default", ownChoice: true, vendor: "anthropic", resolvesTo: "fixture-big-2", price },
      { id: "big", label: "Big", vendor: "anthropic", resolvesTo: "fixture-big-2", price },
      { id: "fixture-big-2", label: "Big 2 by name", vendor: "anthropic" },
      { id: "other", label: "Other", vendor: "anthropic", resolvesTo: "fixture-unlisted" },
    ]);
    // A longer context is a way to run the model: the row says which model
    // that is without it.
    expect(readClaudeModelCatalog({ HOME: home }, { options: [{ id: "big[1m]", label: "Big, long", resolvedModel: "fixture-big-2[1m]" }] }, prices).options[0])
      .toMatchObject({ id: "big[1m]", resolvesTo: "fixture-big-2[1m]", withoutMode: "fixture-big-2" });
    // An unknown serving vendor prices nothing: a gateway's prices are its own.
    expect(readClaudeModelCatalog({ HOME: home, ANTHROPIC_BASE_URL: "https://gateway.example.test" }, listed, prices).options.filter((option) => option.price)).toEqual([]);
    // The shipped fallback list carries no engine-given ids, so no price.
    expect(readClaudeModelCatalog({ HOME: home }, null, prices).options.filter((option) => option.price)).toEqual([]);
  });

  it("takes the instance environment when settings.json sets nothing", () => {
    const catalog = readClaudeModelCatalog({ HOME: join(tmpdir(), "omb-claude-missing-home"), CLAUDE_CODE_USE_VERTEX: "true" });
    expect(new Set(catalog.options.map((option) => option.vendor))).toEqual(new Set(["google-vertex-anthropic"]));
  });
});

describe("ClaudeDriver catalog", () => {
  it.each([false, true])("offers Haiku 5.5 after discovery (existing installation: %s)", async (existing) => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-haiku-"));
    scratchDirs.push(home);
    const instanceId = "claude-haiku-catalog";
    if (existing) {
      mkdirSync(DATA_DIR, { recursive: true });
      writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify([{ id: "existing-bot" }]));
      writeStartupModelCache(instanceId, {
        default: "claude-sonnet-5",
        options: [{ id: "claude-haiku-4-5", label: "Claude Haiku 4.5" }],
      });
    }
    const instance = await ClaudeDriver.create({
      instanceId,
      displayName: "Claude",
      environment: { HOME: home },
      enabled: true,
      config: { ...ClaudeDriver.defaultConfig(), cli: FAKE_CLI },
    });
    try {
      await instance.startupModelRefresh;
      const haiku = instance.models.options.filter((option) => option.id === "claude-haiku-5-5");
      const vendor = claudeServingVendor(process.env);
      expect(haiku).toEqual([{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5", contextWindow: 1_000_000, ...(vendor ? { vendor } : {}) }]);
      expect(instance.models.options.some((option) => option.id === "claude-haiku-4-5")).toBe(true);
      expect(instance.models.default).toBe("claude-sonnet-5");
      expect(readStartupModelCache(instanceId)?.options).toContainEqual(haiku[0]);
      // The fake CLI lists nothing here, so this is the shipped list, and
      // it says so.
      expect(instance.models.source).toBe("fallback");
      expect(readStartupModelCache(instanceId)?.source).toBe("fallback");
    } finally {
      await instance.dispose();
      rmSync(join(DATA_DIR, "bots.json"), { force: true });
      rmSync(startupModelCachePath(instanceId)!, { force: true });
    }
  });

  it("loads extras when the instance is created", async () => {
    const home = mkdtempSync(join(tmpdir(), "omb-claude-instance-"));
    scratchDirs.push(home);
    const dir = join(home, ".claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ customModels: ["local-glm"] }));
    const instance = await ClaudeDriver.create({
      instanceId: "claude-catalog",
      displayName: "Claude",
      environment: { HOME: home },
      enabled: true,
      config: { ...ClaudeDriver.defaultConfig(), cli: FAKE_CLI },
    });
    try {
      expect(instance.models.options.some((option) => option.id === "local-glm" && option.custom)).toBe(true);
      expect(instance.refreshModels).toEqual(expect.any(Function));
    } finally {
      await instance.dispose();
    }
  });
});
