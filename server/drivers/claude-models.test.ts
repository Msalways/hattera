// Claude's model list comes from the installed Claude Code or the Models API,
// never from a list compiled into Hattera (engine-updates S3). Fake CLIs
// only: no test here starts the CLI installed on this machine or reaches a
// remote API.
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../testing/events.ts";
import { ClaudeDriver, claudeModelArgs, setClaudeListedPrices, STATIC_CLAUDE_MODELS, type ClaudeConfig } from "./claude.ts";
import { listAnthropicApiModels, parseClaudeInitializeModels } from "./claude-models.ts";
import { startupModelCachePath } from "../startup-model-catalog.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-claude-cli.ts");

/** What the CLI's control channel lists, in its own shape. */
const cliModels = (...rows: Array<[value: string, displayName: string]>) =>
  JSON.stringify(rows.map(([value, displayName]) => ({ value, displayName, description: `${displayName} (fixture)` })));

describe("parseClaudeInitializeModels", () => {
  it("takes each listed value as the id and its display name as the label", () => {
    expect(parseClaudeInitializeModels({
      models: [
        { value: "default", displayName: "Default (recommended)", description: "x" },
        { value: "fixture-big[1m]", displayName: "Big, long context" },
        { value: "fixture-small", displayName: "" },
        { value: "fixture-small", displayName: "Repeated" },
        { value: "--not-a-model" },
        { value: "has space" },
        { displayName: "No value" },
        "not a row",
      ],
    })).toEqual([
      { id: "default", label: "Default (recommended)", listedAs: "Default (recommended)" },
      { id: "fixture-big[1m]", label: "Big, long context", listedAs: "Big, long context" },
      { id: "fixture-small", label: "fixture-small" },
    ]);
  });

  it("keeps the concrete id Claude Code says an alias resolves to, as given, and nothing it did not give", () => {
    // `resolvedModel` is the CLI's own field ("Canonical wire model id this
    // row's value resolves to"): the only source of a concrete id for an
    // alias. Never read from the alias text.
    expect(parseClaudeInitializeModels({
      models: [
        { value: "default", resolvedModel: "fixture-big-2", displayName: "Default (recommended)" },
        { value: "big", resolvedModel: "fixture-big-2", displayName: "Big" },
        { value: "small", displayName: "Small" },
        { value: "odd", resolvedModel: "has space", displayName: "Odd" },
        { value: "none", resolvedModel: 7, displayName: "None" },
      ],
    })).toEqual([
      { id: "default", label: "Default (recommended)", listedAs: "Default (recommended)", resolvedModel: "fixture-big-2" },
      { id: "big", label: "Big", listedAs: "Big", resolvedModel: "fixture-big-2" },
      { id: "small", label: "Small", listedAs: "Small" },
      { id: "odd", label: "Odd", listedAs: "Odd" },
      { id: "none", label: "None", listedAs: "None" },
    ]);
  });

  it("lists nothing when the answer has no model list", () => {
    expect(parseClaudeInitializeModels({ commands: [] })).toEqual([]);
    expect(parseClaudeInitializeModels(null)).toEqual([]);
  });
});

describe("listAnthropicApiModels", () => {
  it("reads every page with the key, and keeps the stated name and input window", async () => {
    const seen: Array<{ url: string; headers: Record<string, string> }> = [];
    const pages = [
      { data: [{ id: "fixture-new", display_name: "Fixture New", max_input_tokens: 500_000 }, { id: "fixture-mid" }], has_more: true, last_id: "fixture-mid" },
      { data: [{ id: "fixture-old", display_name: "Fixture Old" }, { id: "fixture-new" }], has_more: false },
    ];
    const fetchStub = (async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), headers: init.headers as Record<string, string> });
      return new Response(JSON.stringify(pages[seen.length - 1]), { status: 200 });
    }) as unknown as typeof fetch;
    // The Models API lists the concrete ids the key calls: each is its own
    // resolved id.
    expect(await listAnthropicApiModels({ apiKey: "test-key", baseUrl: "http://127.0.0.1:9/", fetch: fetchStub })).toEqual([
      { id: "fixture-new", label: "Fixture New", listedAs: "Fixture New", contextWindow: 500_000, resolvedModel: "fixture-new" },
      { id: "fixture-mid", label: "fixture-mid", resolvedModel: "fixture-mid" },
      { id: "fixture-old", label: "Fixture Old", listedAs: "Fixture Old", resolvedModel: "fixture-old" },
    ]);
    expect(seen.map((call) => call.url)).toEqual([
      "http://127.0.0.1:9/v1/models?limit=1000",
      "http://127.0.0.1:9/v1/models?limit=1000&after_id=fixture-mid",
    ]);
    expect(seen[0]!.headers).toMatchObject({ "x-api-key": "test-key", "anthropic-version": "2023-06-01" });
  });

  it("fails on a refusal rather than returning a partial list", async () => {
    const fetchStub = (async () => new Response("{}", { status: 401 })) as unknown as typeof fetch;
    await expect(listAnthropicApiModels({ apiKey: "bad", fetch: fetchStub })).rejects.toThrow(/401/);
  });

  it("never reaches Anthropic's own API from a test", async () => {
    await expect(listAnthropicApiModels({ apiKey: "test-key" })).rejects.toThrow(/Tests call no Models API/);
  });
});

describe("claudeModelArgs", () => {
  const listed = { default: "default", source: "provider-listed" as const, options: [{ id: "default", label: "Default" }, { id: "fixture-small", label: "Small" }] };

  it("lets Claude Code pick on its own default row, and names any other model", () => {
    expect(claudeModelArgs("default", listed)).toEqual([]);
    expect(claudeModelArgs("fixture-small", listed)).toEqual(["--model", "fixture-small"]);
    expect(claudeModelArgs(null, listed)).toEqual([]);
  });

  it("passes a model called default when Claude Code did not list it as its own", () => {
    expect(claudeModelArgs("default", STATIC_CLAUDE_MODELS)).toEqual(["--model", "default"]);
    expect(claudeModelArgs("default", { ...listed, options: [{ id: "default", label: "Mine", custom: true }] })).toEqual(["--model", "default"]);
  });
});

describe("ClaudeDriver model list (fake CLI)", () => {
  let scratch: string;
  let instance: ProviderInstance | undefined;
  let recorder: EventRecorder | undefined;
  let server: Server | undefined;

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-claude-models-"));
  });

  afterEach(async () => {
    recorder?.stop();
    recorder = undefined;
    await instance?.dispose();
    instance = undefined;
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    await removeTempDir(scratch);
  });

  /** A Claude Code install at one path: a new build replaces the file, the
   * way `claude update` or a package manager does. */
  const install = (wrapper: string, env: Record<string, string>) => {
    const exports = Object.entries(env).map(([key, value]) => `${key}='${value}'`).join(" ");
    writeFileSync(wrapper, `#!/bin/sh\n# build ${exports.length}\n${exports} exec "${FAKE_CLI}" "$@"\n`, { mode: 0o755 });
  };

  let lastInstanceId = "";
  const instanceIdOf = () => lastInstanceId;
  const create = async (environment: Record<string, string>, config: Partial<ClaudeConfig> = {}) => {
    lastInstanceId = `claude-models-${Math.random().toString(36).slice(2)}`;
    instance = await ClaudeDriver.create({
      instanceId: lastInstanceId,
      displayName: "Claude Models",
      environment: { FAKE_CLAUDE_LIST_LOG: join(scratch, "list.log"), ...environment },
      enabled: true,
      config: { cli: FAKE_CLI, permissionMode: "acceptEdits", ...config },
    });
    recorder = recordEvents(instance.adapter);
    return instance;
  };
  const listings = () => (existsSync(join(scratch, "list.log")) ? readFileSync(join(scratch, "list.log"), "utf8").trim().split("\n").length : 0);
  const ids = () => instance!.models.options.map((option) => option.id);

  it.skipIf(process.platform === "win32")("shows a model Claude Code adds in an update, with no Hattera change", async () => {
    const wrapper = join(scratch, "claude");
    install(wrapper, { FAKE_CLAUDE_MODELS: cliModels(["default", "Default (recommended)"], ["fixture-big", "Big"]) });
    await create({}, { cli: wrapper });
    expect(ids()).toEqual(["default", "fixture-big"]);
    expect(instance!.models.default).toBe("default");
    expect(instance!.models.source).toBe("provider-listed");
    expect(instance!.catalogState?.()).toMatchObject({ source: "provider-listed", state: "ok", reason: null, models: 2 });
    // Nothing the shipped list has leaks in beside what the CLI listed.
    expect(ids().some((id) => STATIC_CLAUDE_MODELS.options.some((option) => option.id === id))).toBe(false);

    // The same binary answers the same way: a refresh does not start it again.
    await instance!.refreshModels!();
    expect(listings()).toBe(1);

    // The owner updates Claude Code, which now offers one more model.
    install(wrapper, { FAKE_CLAUDE_MODELS: cliModels(["default", "Default (recommended)"], ["fixture-big", "Big"], ["fixture-newest", "Newest"]) });
    await instance!.refreshModels!();
    expect(listings()).toBe(2);
    expect(instance!.models.options).toContainEqual(expect.objectContaining({ id: "fixture-newest", label: "Newest" }));
    expect(instance!.models.source).toBe("provider-listed");
  });

  it.skipIf(process.platform === "win32")("lists aliases, full, dated and bracketed ids as Claude Code gives them, and follows an alias that moves on an update", async () => {
    // The shape a real CLI answers with, made-up names: aliases beside full
    // and dated ids, and a bracketed long-context form.
    const wrapper = join(scratch, "claude");
    const listing = (alphaNow: string) => cliModels(
      ["default", "Default (recommended)"],
      ["fam-alpha", alphaNow],
      ["fixture-alpha-9-1", "Alpha 9.1"],
      ["fam-beta[1m]", "Beta 4.1"],
      ["fixture-gamma-3-1-20990101", "Gamma 3.1"],
    );
    install(wrapper, { FAKE_CLAUDE_MODELS: listing("Alpha 9.1") });
    await create({}, { cli: wrapper });
    expect(instance!.models.options.map(({ id, label, listedAs }) => ({ id, label, listedAs }))).toEqual([
      { id: "default", label: "Default (recommended)", listedAs: "Default (recommended)" },
      { id: "fam-alpha", label: "Alpha 9.1", listedAs: "Alpha 9.1" },
      { id: "fixture-alpha-9-1", label: "Alpha 9.1", listedAs: "Alpha 9.1" },
      { id: "fam-beta[1m]", label: "Beta 4.1", listedAs: "Beta 4.1" },
      { id: "fixture-gamma-3-1-20990101", label: "Gamma 3.1", listedAs: "Gamma 3.1" },
    ]);
    // Only the models are read: the account and session fields beside them
    // are never kept.
    const saved = readFileSync(startupModelCachePath(instanceIdOf())!, "utf8");
    expect(saved).not.toContain("fixture-account@example.test");
    expect(saved).not.toContain("fixture-command");

    // An update moves the alias to a newer model under the same id.
    install(wrapper, { FAKE_CLAUDE_MODELS: listing("Alpha 9.2") });
    await instance!.refreshModels!();
    expect(instance!.models.options.find((option) => option.id === "fam-alpha")).toMatchObject({ label: "Alpha 9.2", listedAs: "Alpha 9.2" });
    expect(instance!.models.options.find((option) => option.id === "fixture-alpha-9-1")).toMatchObject({ listedAs: "Alpha 9.1" });
  });

  it.skipIf(process.platform === "win32")("prices each listed row by the concrete id Claude Code resolves it to, and again after the price list is refreshed", async () => {
    // Re-listed after a models.dev refresh (metadata.readsModelCatalog), so
    // the pool sees the new price without starting the CLI again.
    expect(ClaudeDriver.metadata.readsModelCatalog).toBe(true);
    let cost = { input: 3, output: 15 };
    setClaudeListedPrices((vendor, model) => (vendor === "anthropic" && model === "fixture-big-2"
      ? { basis: "metered", usdPerMTok: cost, source: "provider-listed", asOf: 1 } : undefined));
    try {
      const wrapper = join(scratch, "claude");
      install(wrapper, { FAKE_CLAUDE_MODELS: JSON.stringify([
        { value: "default", resolvedModel: "fixture-big-2", displayName: "Default (recommended)", description: "x" },
        { value: "fam-small", displayName: "Small", description: "x" },
      ]) });
      await create({ ANTHROPIC_BASE_URL: "" }, { cli: wrapper });
      expect(instance!.models.options.map(({ id, price }) => ({ id, price }))).toEqual([
        { id: "default", price: { basis: "metered", usdPerMTok: { input: 3, output: 15 }, source: "provider-listed", asOf: 1 } },
        // No concrete id from Claude Code: unknown, never guessed from the alias.
        { id: "fam-small", price: undefined },
      ]);
      // The catalog says what the alias runs, and nothing where the CLI does not.
      expect(instance!.models.options.map((option) => option.resolvesTo)).toEqual(["fixture-big-2", undefined]);
      cost = { input: 4, output: 20 };
      await instance!.refreshModels!();
      expect(listings()).toBe(1);
      expect(instance!.models.options[0]!.price).toMatchObject({ usdPerMTok: { input: 4, output: 20 } });
    } finally {
      setClaudeListedPrices(null);
    }
  });

  it("runs a bracketed id as the one --model argument Claude Code listed", async () => {
    const dump = join(scratch, "bracket.json");
    await create({ FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_MODELS: cliModels(["fam-beta[1m]", "Beta 4.1"]) });
    const turn = await instance!.adapter.sendTurn({ threadId: "t-bracket", text: "hi", model: "fam-beta[1m]" });
    await recorder!.until((event) => event.type === "turn.completed" && event.turnId === turn.turnId);
    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(argv[argv.indexOf("--model") + 1]).toBe("fam-beta[1m]");
  });

  it("labels the shipped list as the fallback when the CLI lists nothing", async () => {
    await create({});
    expect(instance!.models).toMatchObject({ default: STATIC_CLAUDE_MODELS.default, source: "fallback" });
    expect(ids()).toEqual(STATIC_CLAUDE_MODELS.options.map((option) => option.id));
    expect(instance!.catalogState?.()).toMatchObject({
      source: "fallback",
      state: "probe_failed",
      reason: expect.stringMatching(/does not list its models/),
      models: STATIC_CLAUDE_MODELS.options.length,
    });
  });

  it.skipIf(process.platform === "win32")("goes back to the labeled fallback, never a mix, when an older build lists nothing", async () => {
    const wrapper = join(scratch, "claude");
    install(wrapper, { FAKE_CLAUDE_MODELS: cliModels(["fixture-big", "Big"]) });
    await create({}, { cli: wrapper });
    expect(ids()).toEqual(["fixture-big"]);
    install(wrapper, { FAKE_CLAUDE_VERSION: "2.1.100" });
    await instance!.refreshModels!();
    expect(instance!.models.source).toBe("fallback");
    expect(ids()).toEqual(STATIC_CLAUDE_MODELS.options.map((option) => option.id));
  });

  it("runs a turn on Claude Code's own default without naming a model, and names a listed one", async () => {
    const dump = join(scratch, "dump.json");
    await create({ FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_MODELS: cliModels(["default", "Default"], ["fixture-big", "Big"]) });
    const first = await instance!.adapter.sendTurn({ threadId: "t-default-model", text: "hi", model: "default" });
    await recorder!.until((event) => event.type === "turn.completed" && event.turnId === first.turnId);
    expect(JSON.parse(readFileSync(dump, "utf8")).argv).not.toContain("--model");
    const second = await instance!.adapter.sendTurn({ threadId: "t-named-model", text: "hi", model: "fixture-big" });
    await recorder!.until((event) => event.type === "turn.completed" && event.turnId === second.turnId);
    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(argv[argv.indexOf("--model") + 1]).toBe("fixture-big");
  });

  it("runs a saved model the CLI no longer lists exactly as saved", async () => {
    const dump = join(scratch, "saved.json");
    await create({ FAKE_CLAUDE_DUMP: dump, FAKE_CLAUDE_MODELS: cliModels(["fixture-big", "Big"]) });
    const saved = STATIC_CLAUDE_MODELS.default;
    expect(ids()).not.toContain(saved);
    expect(instance!.adapter.capabilities.runsUnlistedModels).toBe(true);
    const turn = await instance!.adapter.sendTurn({ threadId: "t-saved-model", text: "hi", model: saved });
    await recorder!.until((event) => event.type === "turn.completed" && event.turnId === turn.turnId);
    const argv: string[] = JSON.parse(readFileSync(dump, "utf8")).argv;
    expect(argv[argv.indexOf("--model") + 1]).toBe(saved);
    // Still not listed: the catalog does not take it in as if it were.
    expect(ids()).not.toContain(saved);
  });

  /** A local stand-in for the Models API at the base URL the CLI is given. */
  const modelsApi = async (answer: (headers: IncomingHttpHeaders) => { status: number; body: unknown }) => {
    const seen: IncomingHttpHeaders[] = [];
    server = createServer((request, response) => {
      seen.push(request.headers);
      const { status, body } = answer(request.headers);
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
  };

  it("lists an API-key instance's models from the Models API, with that key", async () => {
    const api = await modelsApi(() => ({ status: 200, body: { data: [{ id: "fixture-api-new", display_name: "API New" }, { id: "fixture-api-old", display_name: "API Old" }], has_more: false } }));
    await create({
      ANTHROPIC_API_KEY: "test-workspace-key",
      ANTHROPIC_BASE_URL: api.url,
      // What the CLI would list instead: not used while the API answers.
      FAKE_CLAUDE_MODELS: cliModels(["fixture-cli", "CLI"]),
    }, { requireApiKey: true });
    expect(instance!.models.options).toEqual([
      { id: "fixture-api-new", label: "API New", listedAs: "API New", resolvesTo: "fixture-api-new" },
      { id: "fixture-api-old", label: "API Old", listedAs: "API Old", resolvesTo: "fixture-api-old" },
    ]);
    expect(instance!.models).toMatchObject({ default: "fixture-api-new", source: "provider-listed" });
    expect(api.seen[0]).toMatchObject({ "x-api-key": "test-workspace-key", "anthropic-version": "2023-06-01" });
    expect(listings()).toBe(0);
  });

  it("asks the CLI when the Models API fails, and keeps the API's list through a later outage", async () => {
    let up = false;
    const api = await modelsApi(() => (up
      ? { status: 200, body: { data: [{ id: "fixture-api", display_name: "API" }], has_more: false } }
      : { status: 503, body: { error: "down" } }));
    await create({ ANTHROPIC_API_KEY: "test-workspace-key", ANTHROPIC_BASE_URL: api.url, FAKE_CLAUDE_MODELS: cliModels(["fixture-cli", "CLI"]) }, { requireApiKey: true });
    expect(ids()).toEqual(["fixture-cli"]);
    up = true;
    await instance!.refreshModels!();
    expect(ids()).toEqual(["fixture-api"]);
    up = false;
    await instance!.refreshModels!();
    expect(ids()).toEqual(["fixture-api"]);
    expect(instance!.catalogState?.()).toMatchObject({ source: "provider-listed", state: "probe_failed", reason: expect.stringMatching(/503/) });
  });

  it("reports nothing for a gateway that has no model list, or is down", async () => {
    for (const status of [404, 503]) {
      const api = await modelsApi(() => ({ status, body: {} }));
      await create({ ANTHROPIC_API_KEY: "test-workspace-key", ANTHROPIC_BASE_URL: api.url, FAKE_CLAUDE_MODELS: cliModels(["fixture-cli", "CLI"]) }, { requireApiKey: true });
      expect(ids()).toEqual(["fixture-cli"]);
      const state = instance!.catalogState?.();
      expect(state).toMatchObject({ state: "ok", reason: null });
      expect(state?.redirected).toBeUndefined();
      await new Promise((resolve) => server!.close(resolve));
    }
  });

  it("says why the CLI's list stands in when the Models API sends the key on to another address", async () => {
    const reached: string[] = [];
    server = createServer((request, response) => {
      if (request.url!.startsWith("/elsewhere")) reached.push(request.url!);
      response.writeHead(307, { location: "/elsewhere" }).end();
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await create({ ANTHROPIC_API_KEY: "test-workspace-key", ANTHROPIC_BASE_URL: url, FAKE_CLAUDE_MODELS: cliModels(["fixture-cli", "CLI"]) }, { requireApiKey: true });
    for (const refresh of [false, true]) {
      // The second round answers from the CLI list already read.
      if (refresh) await instance!.refreshModels!();
      expect(ids()).toEqual(["fixture-cli"]);
      expect(instance!.catalogState?.()).toMatchObject({ source: "provider-listed", state: "probe_failed", redirected: true, reason: expect.stringMatching(/redirect.*ANTHROPIC_BASE_URL/) });
    }
    expect(reached).toEqual([]);
  });

  it("never lists an API-key instance through a personal login when it has no key", async () => {
    await create({ FAKE_CLAUDE_MODELS: cliModels(["fixture-cli", "CLI"]) }, { requireApiKey: true });
    expect(listings()).toBe(0);
    expect(instance!.models.source).toBe("fallback");
  });
});
