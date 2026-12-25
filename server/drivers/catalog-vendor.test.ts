// A2: the first-party API drivers report the upstream provider serving
// their models only while they talk to their own default address, and the
// OpenAI-compatible driver only from its own config (the built-in OpenAI and
// Bedrock instances, or OpenRouter's address). Every instance here is made
// from the driver's real config shape, with no key, so nothing is fetched.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AnyProviderDriver, ProviderInstance } from "../contracts.ts";
import { firstPartyVendor, withCatalogVendor } from "./catalog-vendor.ts";
import { openCodeOwnAddresses } from "./acp/opencode-listed-prices.ts";
import { piOwnAddresses } from "./pi.ts";
import { CerebrasDriver } from "./cerebras.ts";
import { GrokDriver } from "./grok.ts";
import { GroqDriver } from "./groq.ts";
import { MinimaxDriver } from "./minimax.ts";
import { MistralDriver } from "./mistral.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

const made: ProviderInstance[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const instance of made.splice(0)) await instance.dispose();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function vendorsOf(driver: AnyProviderDriver, config: unknown): Promise<Array<string | undefined>> {
  const fetcher = vi.fn(async () => new Response("{}", { status: 500 }));
  vi.stubGlobal("fetch", fetcher);
  const home = mkdtempSync(join(tmpdir(), "omb-catalog-vendor-"));
  homes.push(home);
  const instance = await driver.create({
    instanceId: `${driver.driverKind}-vendor`, displayName: driver.driverKind, enabled: true,
    config: driver.decodeConfig(config), environment: { HOME: home, USERPROFILE: home },
  });
  made.push(instance);
  expect(instance.models.options.length).toBeGreaterThan(0);
  return [...new Set(instance.models.options.map((option) => option.vendor))];
}

describe("catalog vendor helpers", () => {
  it("tags rows that name no vendor and leaves the catalog alone when the vendor is unknown", () => {
    const catalog = { default: "a", options: [{ id: "a", label: "A" }, { id: "b", label: "B", vendor: "own" }] };
    expect(withCatalogVendor(catalog, "served-by").options.map((option) => option.vendor)).toEqual(["served-by", "own"]);
    expect(withCatalogVendor(catalog, undefined)).toBe(catalog);
  });

  it("knows a first-party address with or without a trailing slash, and nothing else", () => {
    const endpoints = { "https://api.example.test/v1": "example" };
    expect(firstPartyVendor("https://api.example.test/v1/", endpoints)).toBe("example");
    expect(firstPartyVendor("https://gateway.example.test/v1", endpoints)).toBeUndefined();
  });
});

describe("first-party API drivers report their own vendor (A2)", () => {
  beforeEachUnsetKeys();

  it.each([
    [MistralDriver, "mistral"],
    [CerebrasDriver, "cerebras"],
    [GroqDriver, "groq"],
    [GrokDriver, "xai"],
    [MinimaxDriver, "minimax"],
  ] as const)("%s on its default address", async (driver, vendor) => {
    expect(await vendorsOf(driver, {})).toEqual([vendor]);
  });

  it("MiniMax on its China address", async () => {
    expect(await vendorsOf(MinimaxDriver, { url: "https://api.minimaxi.com/v1" })).toEqual(["minimax-cn"]);
  });

  it.each([MistralDriver, CerebrasDriver, GroqDriver, GrokDriver, MinimaxDriver])("%s pointed at another address reports none", async (driver) => {
    expect(await vendorsOf(driver, { url: "https://gateway.example.test/v1" })).toEqual([undefined]);
  });
});

describe("OpenAI-compatible driver reports a vendor only from its own config (A2)", () => {
  beforeEachUnsetKeys();

  it.each([
    // The built-in instances (server/config.ts) and OpenRouter by address.
    [{ url: "https://api.openai.com/v1", apiKeyEnv: "OMB_OPENAI_API_KEY", catalog: "openai" }, ["openai"]],
    [{ url: "https://bedrock-runtime.us-east-1.amazonaws.com", apiKeyEnv: "OMB_BEDROCK_API_KEY", catalog: "bedrock", model: "fixture-profile" }, ["amazon-bedrock"]],
    [{ url: "https://openrouter.ai/api/v1", apiKeyEnv: "OMB_OPENROUTER_API_KEY" }, ["openrouter"]],
    // Any other compatible server, and a company gateway, can serve anything.
    [{ url: "https://compatible.example.test/v1", model: "fixture-model" }, [undefined]],
    [{ url: "https://gateway.example.test/v1", managedModels: ["fixture-model"] }, [undefined]],
  ])("%j", async (config, vendors) => {
    expect(await vendorsOf(OpenAICompatDriver, config)).toEqual(vendors);
  });
});

/** No key from the machine running the tests reaches a driver. */
function beforeEachUnsetKeys() {
  beforeEach(() => {
    for (const key of ["MISTRAL_API_KEY", "CEREBRAS_API_KEY", "GROQ_API_KEY", "XAI_API_KEY", "MINIMAX_API_KEY", "MINIMAX_BASE_URL",
      "OPENAI_COMPAT_API_KEY", "OPENAI_COMPAT_URL", "OPENAI_COMPAT_MODEL", "OMB_OPENAI_API_KEY", "OMB_OPENROUTER_API_KEY", "OMB_BEDROCK_API_KEY"]) {
      vi.stubEnv(key, "");
    }
  });
}

describe("a provider whose address the person set is their own endpoint, whatever it is called", () => {
  let home: string;
  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "omb-own-address-")); });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  it("OpenCode: by its config, or by the environment", () => {
    mkdirSync(join(home, ".config", "opencode"), { recursive: true });
    writeFileSync(join(home, ".config", "opencode", "opencode.json"), JSON.stringify({ provider: {
      "by-option": { options: { baseURL: "https://proxy.example.test/v1" } }, "by-api": { api: "https://proxy.example.test" }, "only-a-key": { options: { apiKey: "x" } },
    } }));
    const own = openCodeOwnAddresses({ HOME: home, IN_ENV_BASE_URL: "https://proxy.example.test" }, home, false);
    expect(["by-option", "by-api", "only-a-key", "in-env", "other"].filter(own)).toEqual(["by-option", "by-api", "in-env"]);
  });

  it("Pi: by its models.json, or by the environment; no file changes nothing", () => {
    expect(piOwnAddresses({ HOME: home })("one")).toBe(false);
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "models.json"), JSON.stringify({ providers: { one: { baseUrl: "https://proxy.example.test" }, two: { models: [] } } }));
    expect(["one", "two", "three"].filter(piOwnAddresses({ HOME: home, THREE_BASE_URL: "https://proxy.example.test" }))).toEqual(["one", "three"]);
  });
});
