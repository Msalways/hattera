import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EngineAccess, ModelCatalog, ModelSelection, ProviderSnapshot } from "./contracts.ts";
import { readyToRun, selectDefaultModelSelection, withNewBotEffort, type SelectableInstance } from "./default-model-selection.ts";
import { ManagedDesktopPolicy } from "./managed-policy.ts";
import { openHdb, type Hdb } from "./hdb/open.ts";
import { createPoolStore, type PoolStore } from "./routing/pool.ts";
import { modelChoiceNeeded } from "../shared/wire.ts";
import { admitOfferedInStore } from "./testing/pool-admission.ts";

const codex = {
  instanceId: "codex",
  driverKind: "codex",
  snapshot: { state: "available", authenticated: true, billing: "subscription" } satisfies ProviderSnapshot,
  models: {
    default: "codex-default",
    options: [{ id: "codex-default", label: "Default" }, { id: "selected-model", label: "Selected" }],
  } satisfies ModelCatalog,
  capabilities: { effortLevels: ["low", "high"] as const },
};
const claude = {
  instanceId: "claude",
  driverKind: "claudeAgent",
  snapshot: { state: "available", authenticated: true, billing: "subscription" } satisfies ProviderSnapshot,
  models: { default: "claude-default", options: [{ id: "claude-default", label: "Claude" }] },
};

describe("new bot default model selection", () => {
  it("accepts a configured API-key provider", () => {
    const instance = { ...codex, instanceId: "mistral", driverKind: "mistral", access: "api" as const };
    const preferred = { instanceId: "mistral", model: "selected-model" };
    expect(selectDefaultModelSelection([instance], preferred)).toEqual(preferred);
  });
  it("keeps a saved custom endpoint even when its account sign-in is false", () => {
    const instance = { ...codex, access: "custom" as const, snapshot: { state: "available", authenticated: false } satisfies ProviderSnapshot };
    const preferred = { instanceId: "codex", model: "selected-model" };
    expect(selectDefaultModelSelection([claude, instance], preferred)).toEqual(preferred);
  });
  it("preserves an intentional variant for ACP validation, including variants absent from the preview catalog", () => {
    const preferred = { instanceId: "codex", model: "selected-model", variant: "default" };
    expect(selectDefaultModelSelection([{ ...codex, capabilities: { modelVariants: true } }], preferred))
      .toEqual(preferred);
    expect(selectDefaultModelSelection([codex], preferred)).toEqual({ instanceId: "", model: "" });
    expect(preferred.variant).toBe("default");
  });
  it.each(["low", "high"] as const)("honors the configured provider, model, and supported %s effort ahead of the Claude preference", (effort) => {
    const preferred = { instanceId: "codex", model: "selected-model", effort };
    const selection = selectDefaultModelSelection([claude, codex], preferred);
    expect(selection).toEqual(preferred);
    expect(selection).not.toBe(preferred);
  });

  it.each([
    { label: "missing capabilities", capabilities: undefined },
    { label: "no effort control", capabilities: {} },
    { label: "empty effort list", capabilities: { effortLevels: [] } },
    { label: "changed effort support", capabilities: { effortLevels: ["low"] as const } },
  ])("omits stale effort for $label without changing the provider, model, or saved preference", ({ capabilities }) => {
    const preferred = { instanceId: "codex", model: "selected-model", effort: "high" as const };
    const selection = selectDefaultModelSelection([
      { ...claude, capabilities: { effortLevels: ["high"] } },
      { ...codex, capabilities },
    ], preferred);
    expect(selection).toEqual({ instanceId: "codex", model: "selected-model" });
    expect(selection).not.toHaveProperty("effort");
    expect(preferred.effort).toBe("high");
  });

  it("accepts the provider default even when it is not repeated in its options", () => {
    expect(selectDefaultModelSelection(
      [{ ...codex, models: { default: "codex-default", options: [] } }],
      { instanceId: "codex", model: "codex-default" },
    )).toEqual({ instanceId: "codex", model: "codex-default" });
  });

  it.each([
    { label: "missing provider", instances: [claude] },
    { label: "unavailable provider", instances: [claude, { ...codex, snapshot: { state: "unavailable" as const } }] },
    { label: "signed-out provider", instances: [claude, { ...codex, snapshot: { state: "available" as const, authenticated: false } }] },
    { label: "disabled provider", instances: [claude, { ...codex, enabled: false }] },
    { label: "removed model", instances: [claude, { ...codex, models: { default: "new-model", options: [] } }] },
  ])("returns setup for a saved $label without changing provider", ({ instances }) => {
    expect(selectDefaultModelSelection(instances, { instanceId: "codex", model: "selected-model" }))
      .toEqual({ instanceId: "", model: "" });
  });

  it("keeps a saved model the engine no longer lists when the engine runs unlisted ids as asked", () => {
    // The engine's list changed under the saved default (it now lists its
    // own models, not the ones shipped before): the choice still runs.
    const relisted = { ...codex, models: { default: "new-model", source: "provider-listed" as const, options: [{ id: "new-model", label: "New" }] } };
    const preferred = { instanceId: "codex", model: "selected-model" };
    expect(selectDefaultModelSelection([claude, { ...relisted, capabilities: { ...relisted.capabilities, runsUnlistedModels: true } }], preferred)).toEqual(preferred);
    // Not on an engine that would run something else instead.
    expect(selectDefaultModelSelection([claude, relisted], preferred)).toEqual({ instanceId: "", model: "" });
    // Nor when the engine cannot run a turn now.
    expect(selectDefaultModelSelection([claude, { ...relisted, capabilities: { runsUnlistedModels: true }, snapshot: { state: "unavailable" as const } }], preferred))
      .toEqual({ instanceId: "", model: "" });
  });

  it("picks the one ready engine when no default was saved, and asks when several could run", () => {
    expect(selectDefaultModelSelection([codex])).toEqual({ instanceId: "codex", model: "codex-default" });
    expect(selectDefaultModelSelection([])).toEqual({ instanceId: "", model: "" });
    // No owner order without the pool: setup asks instead of ranking engines.
    expect(selectDefaultModelSelection([codex, claude])).toEqual({ instanceId: "", model: "" });
    expect(selectDefaultModelSelection([claude, codex])).toEqual({ instanceId: "", model: "" });
  });

  it("leaves a bot in the choose-a-model state, never an engine picked by its place in the list", () => {
    // The state turns refuse with MODEL_CHOICE_NEEDED and the app asks about.
    expect(modelChoiceNeeded(selectDefaultModelSelection([codex, claude]))).toBe(true);
    expect(modelChoiceNeeded(selectDefaultModelSelection([]))).toBe(true);
    expect(modelChoiceNeeded(selectDefaultModelSelection([codex]))).toBe(false);
    // A model id without an engine cannot route either.
    expect(modelChoiceNeeded({ instanceId: " ", model: "codex-default" })).toBe(true);
    expect(modelChoiceNeeded(undefined)).toBe(true);
  });

  it("treats a fully empty saved default as unset, but keeps incomplete choices intentional", () => {
    expect(selectDefaultModelSelection([codex], { instanceId: "", model: "" }))
      .toEqual({ instanceId: "codex", model: "codex-default" });
    for (const preferred of [{ instanceId: "codex", model: "" }, { instanceId: "", model: "selected-model" }]) {
      expect(selectDefaultModelSelection([claude, codex], preferred)).toEqual({ instanceId: "", model: "" });
    }
  });

  it("skips empty model catalogs instead of choosing an unusable preferred provider", () => {
    const empty = { ...claude, models: { default: "", options: [] } };
    expect(selectDefaultModelSelection([empty, codex])).toEqual({ instanceId: "codex", model: "codex-default" });
    expect(selectDefaultModelSelection([empty])).toEqual({ instanceId: "", model: "" });
    expect(selectDefaultModelSelection([{ ...empty, models: { default: " ", options: [{ id: "", label: "Empty" }] } }]))
      .toEqual({ instanceId: "", model: "" });
  });

  it("uses the first nonempty model when a configured catalog has no default", () => {
    const models = { default: "", options: [{ id: "", label: "Empty" }, { id: " ", label: "Blank" }, { id: "usable-model", label: "Usable" }] };
    expect(selectDefaultModelSelection([{ ...claude, models }]))
      .toEqual({ instanceId: "claude", model: "usable-model" });
    expect(selectDefaultModelSelection([{ ...codex, models: { default: "catalog-default", options: [] } }]))
      .toEqual({ instanceId: "codex", model: "catalog-default" });
  });

  it("never automatically chooses a disabled engine, even for signed-out setup", () => {
    const disabled = { ...claude, enabled: false };
    expect(readyToRun(disabled)).toBe(false);
    expect(selectDefaultModelSelection([disabled, codex])).toEqual({ instanceId: "codex", model: "codex-default" });
    expect(selectDefaultModelSelection([disabled])).toEqual({ instanceId: "", model: "" });
    const signedOutCodex = { ...codex, snapshot: { state: "available", authenticated: false } satisfies ProviderSnapshot };
    expect(selectDefaultModelSelection([disabled, signedOutCodex])).toEqual({ instanceId: "codex", model: "codex-default" });
  });

  // One rule for every server, enrolled or not: an engine that can run a turn
  // now wins, then an available one, and never by its name. A bot moved off a
  // removed engine gets exactly this choice too (computer-engine-removal.ts).
  it("prefers an engine that can run a turn now over a signed-out Claude", () => {
    const signedOut = { ...claude, snapshot: { state: "available", authenticated: false } satisfies ProviderSnapshot };
    expect(selectDefaultModelSelection([signedOut, codex])).toEqual({ instanceId: "codex", model: "codex-default" });
    expect(selectDefaultModelSelection([codex, signedOut])).toEqual({ instanceId: "codex", model: "codex-default" });
    // Nothing can run yet: the one available engine, or setup when several are.
    const codexOut = { ...codex, snapshot: { state: "available", authenticated: false } satisfies ProviderSnapshot };
    expect(selectDefaultModelSelection([signedOut])).toEqual({ instanceId: "claude", model: "claude-default" });
    expect(selectDefaultModelSelection([codexOut, signedOut])).toEqual({ instanceId: "", model: "" });
    // A custom endpoint brings its own credential, so its sign-in does not count.
    const custom = { ...codexOut, instanceId: "router", access: "custom" as const };
    expect(selectDefaultModelSelection([signedOut, custom])).toEqual({ instanceId: "router", model: "codex-default" });
  });
});

describe("new bot default model selection while enrolled in an organisation", () => {
  const signedOut = { ...claude, instanceId: "personal-claude", snapshot: { state: "available", authenticated: false } satisfies ProviderSnapshot };
  const companyClaude = { ...claude, instanceId: "company.fixture.anthropic", models: { default: "company-claude", options: [{ id: "company-claude", label: "Company" }] } };
  const companyRouter = {
    instanceId: "company.fixture.openrouter", driverKind: "openai-compat",
    snapshot: { state: "available", authenticated: true } satisfies ProviderSnapshot,
    models: { default: "company/router", options: [{ id: "company/router", label: "Router" }] },
  };
  const company = (instanceId: string) => instanceId.startsWith("company.");

  it("picks a Company model that can run over an installed but signed-out personal Claude", () => {
    expect(selectDefaultModelSelection([signedOut, companyClaude], undefined, { company }))
      .toEqual({ instanceId: "company.fixture.anthropic", model: "company-claude" });
    // Several Company models could run and nothing orders them: setup asks.
    expect(selectDefaultModelSelection([signedOut, companyRouter, companyClaude], undefined, { company }))
      .toEqual({ instanceId: "", model: "" });
    expect(selectDefaultModelSelection([signedOut, companyRouter], undefined, { company }))
      .toEqual({ instanceId: "company.fixture.openrouter", model: "company/router" });
  });

  it("keeps a signed-in personal engine, so billing stays the person's choice", () => {
    expect(selectDefaultModelSelection([companyClaude, claude], undefined, { company }))
      .toEqual({ instanceId: "claude", model: "claude-default" });
    expect(selectDefaultModelSelection([signedOut, companyClaude, codex], undefined, { company }))
      .toEqual({ instanceId: "codex", model: "codex-default" });
  });

  it("falls back to today's choice when nothing can run yet", () => {
    const companyMissingCli = { ...companyClaude, snapshot: { state: "unavailable", reason: "claude CLI not found" } satisfies ProviderSnapshot };
    expect(selectDefaultModelSelection([signedOut, companyMissingCli], undefined, { company }))
      .toEqual({ instanceId: "personal-claude", model: "claude-default" });
  });

  it("is the same choice as without an enrolment when no Company model exists", () => {
    for (const instances of [[signedOut, codex], [codex, signedOut], [codex], [signedOut], []]) {
      expect(selectDefaultModelSelection(instances, undefined, {})).toEqual(selectDefaultModelSelection(instances));
      expect(selectDefaultModelSelection(instances, undefined, { company, refusal: () => undefined })).toEqual(selectDefaultModelSelection(instances));
    }
    expect(selectDefaultModelSelection([codex, signedOut], undefined, { company })).toEqual({ instanceId: "codex", model: "codex-default" });
  });

  it("never picks an engine the organisation's policy refuses", () => {
    // companyModelsOnly: every personal instance is refused.
    const companyOnly = (instance: { instanceId: string }) => company(instance.instanceId) ? undefined : "Fixture Company allows only company models on this computer.";
    expect(selectDefaultModelSelection([claude, codex, companyRouter], undefined, { company, refusal: companyOnly }))
      .toEqual({ instanceId: "company.fixture.openrouter", model: "company/router" });
    expect(selectDefaultModelSelection([claude, codex], undefined, { company, refusal: companyOnly }))
      .toEqual({ instanceId: "", model: "" });
    // An allow-list without Claude skips Claude, personal or Company.
    const noClaude = (instance: { driverKind: string }) => instance.driverKind === "claudeAgent" ? "Fixture Company does not allow the Claude engine on this computer." : undefined;
    expect(selectDefaultModelSelection([claude, companyClaude, companyRouter], undefined, { company, refusal: noClaude }))
      .toEqual({ instanceId: "company.fixture.openrouter", model: "company/router" });
    // A saved choice the organisation refuses sends new bots to setup, never elsewhere.
    expect(selectDefaultModelSelection([claude, companyRouter], { instanceId: "claude", model: "claude-default" }, { company, refusal: companyOnly }))
      .toEqual({ instanceId: "", model: "" });
  });
});

// P1-10 (invariant 1): no code path ranks engines by name. With the routing
// spine on, the owner's pool orders the engines (its tiers, in the owner's
// order). The configured instance order breaks a tie only between engines
// pooled on one tier that can all run a turn now.
describe("new bot default model selection from the owner's pool (P1-10)", () => {
  const opened: Hdb[] = [];
  afterEach(() => { for (const hdb of opened.splice(0)) hdb.close(); });
  function openPool(engines: readonly SelectableInstance[]): PoolStore {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-default-pool-")), appVersion: "9.9.9" });
    opened.push(hdb);
    const pool = createPoolStore(hdb);
    pool.sync(engines);
    admitOfferedInStore(pool, engines);
    return pool;
  }
  const opencode = {
    instanceId: "opencodeGo", driverKind: "opencodeGo",
    snapshot: { state: "available", authenticated: true, billing: "subscription" } satisfies ProviderSnapshot,
    models: { default: "opencode-default", options: [{ id: "opencode-default", label: "OpenCode" }] },
  };
  const all = [claude, codex, opencode];
  const atTier = (pool: PoolStore, instanceId: string, model: string, tier: string) =>
    pool.patch({ entries: [{ instanceId, model, variant: "", tier }] });

  it("follows pool order with Claude, Codex and OpenCode all ready and no saved default; reordering the pool changes it", () => {
    const pool = openPool(all);
    const [cheapest, middle, top] = pool.tiers();
    atTier(pool, "claude", "claude-default", top!);
    atTier(pool, "codex", "codex-default", middle!);
    atTier(pool, "opencodeGo", "opencode-default", cheapest!);
    expect(selectDefaultModelSelection(all, undefined, { pool })).toEqual({ instanceId: "opencodeGo", model: "opencode-default" });
    atTier(pool, "opencodeGo", "opencode-default", top!);
    expect(selectDefaultModelSelection(all, undefined, { pool })).toEqual({ instanceId: "codex", model: "codex-default" });
    atTier(pool, "claude", "claude-default", cheapest!);
    expect(selectDefaultModelSelection(all, undefined, { pool })).toEqual({ instanceId: "claude", model: "claude-default" });
  });

  it("breaks a tie in the pool by the configured instance order, never by a driver name", () => {
    const pool = openPool(all);
    for (const instance of all) atTier(pool, instance.instanceId, instance.models.default, pool.tiers()[1]!);
    expect(selectDefaultModelSelection([codex, opencode, claude], undefined, { pool }).instanceId).toBe("codex");
    expect(selectDefaultModelSelection([opencode, claude, codex], undefined, { pool }).instanceId).toBe("opencodeGo");
    expect(selectDefaultModelSelection([claude, codex, opencode], undefined, { pool }).instanceId).toBe("claude");
    // Swapping which instance carries which driver kind changes nothing: the
    // driver name never decides.
    const swapped = [{ ...codex, driverKind: "claudeAgent" }, { ...claude, driverKind: "codex" }, opencode];
    expect(selectDefaultModelSelection(swapped, undefined, { pool }).instanceId).toBe("codex");
  });

  it("never picks by itself an engine whose account waits for the owner's yes to spending money", () => {
    const paid = { ...codex, snapshot: { ...codex.snapshot, billing: "metered" as const } };
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-default-pool-")), appVersion: "9.9.9" });
    opened.push(hdb);
    const pool = createPoolStore(hdb);
    pool.sync([paid, claude]);
    expect(selectDefaultModelSelection([paid, claude], undefined, { pool }).instanceId).toBe("claude");
    expect(selectDefaultModelSelection([paid], undefined, { pool })).toEqual({ instanceId: "", model: "" });
    pool.patch({ accountYes: { instanceId: "codex", yes: true } }, [paid]);
    expect(selectDefaultModelSelection([paid], undefined, { pool }).instanceId).toBe("codex");
    // The owner's own choice is theirs, with or without that yes.
    pool.patch({ accountYes: { instanceId: "codex", yes: false } }, [paid]);
    expect(selectDefaultModelSelection([paid], { instanceId: "codex", model: "codex-default" }, { pool }).instanceId).toBe("codex");
  });

  it("skips an engine whose default model the owner removed from the pool, and ranks unpooled ones last", () => {
    const pool = openPool([claude, codex]);
    pool.patch({ entries: [{ instanceId: "codex", model: "codex-default", variant: "", status: "removed_by_owner" }] });
    expect(selectDefaultModelSelection([codex, claude], undefined, { pool }).instanceId).toBe("claude");
    // OpenCode is not in the pool yet (not synced): pooled engines come first.
    expect(selectDefaultModelSelection([opencode, claude], undefined, { pool }).instanceId).toBe("claude");
    pool.patch({ entries: [{ instanceId: "claude", model: "claude-default", variant: "", status: "removed_by_owner" }] });
    expect(selectDefaultModelSelection([codex, claude], undefined, { pool })).toEqual({ instanceId: "", model: "" });
  });

  const out = <T extends SelectableInstance>(instance: T): T => ({ ...instance, snapshot: { ...instance.snapshot, authenticated: false } });
  /** Nobody admitted anything: every model is only offered. */
  function offeredPool(engines: readonly SelectableInstance[]): PoolStore {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-default-pool-")), appVersion: "9.9.9" });
    opened.push(hdb);
    const pool = createPoolStore(hdb);
    pool.sync(engines);
    return pool;
  }

  it("asks when several engines are signed out and the pool places none of their default models", () => {
    // Seen live: the only signed-in engine had signed out, and a new bot got
    // the other signed-out one because it comes first in the engine list.
    const pool = offeredPool([claude, codex]);
    for (const instances of [[out(claude), out(codex)], [out(codex), out(claude)]]) {
      expect(selectDefaultModelSelection(instances, undefined, { pool })).toEqual({ instanceId: "", model: "" });
    }
    // The one that can run again is the choice, so an unset bot gets filled.
    expect(selectDefaultModelSelection([out(codex), claude], undefined, { pool })).toEqual({ instanceId: "claude", model: "claude-default" });
    // A single installed engine stays the choice while it waits on a sign-in.
    expect(selectDefaultModelSelection([out(codex)], undefined, { pool })).toEqual({ instanceId: "codex", model: "codex-default" });
  });

  it("asks when several engines can run and the pool places none of their default models", () => {
    const pool = offeredPool([claude, codex]);
    expect(selectDefaultModelSelection([claude, codex], undefined, { pool })).toEqual({ instanceId: "", model: "" });
    expect(selectDefaultModelSelection([codex, claude], undefined, { pool })).toEqual({ instanceId: "", model: "" });
  });

  it("follows the owner's order between signed-out engines, but never the list's", () => {
    const pool = openPool([claude, codex]);
    const [first, second] = pool.tiers();
    atTier(pool, "claude", "claude-default", second!);
    atTier(pool, "codex", "codex-default", first!);
    expect(selectDefaultModelSelection([out(claude), out(codex)], undefined, { pool })).toEqual({ instanceId: "codex", model: "codex-default" });
    atTier(pool, "claude", "claude-default", first!);
    expect(selectDefaultModelSelection([out(claude), out(codex)], undefined, { pool })).toEqual({ instanceId: "", model: "" });
  });

  it("still honours a saved default over the pool", () => {
    const pool = openPool(all);
    atTier(pool, "codex", "codex-default", pool.tiers()[0]!);
    expect(selectDefaultModelSelection(all, { instanceId: "claude", model: "claude-default" }, { pool }))
      .toEqual({ instanceId: "claude", model: "claude-default" });
  });

  it("names no engine, vendor or model in the selection code", () => {
    const source = readFileSync(new URL("./default-model-selection.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/claudeFirst|"claudeAgent"|"codex"|"opencode/);
  });
});

// The server's own wiring, not a copy: run runtime.ts's actual defaultSelection
// and policyModelRefusal against a synthetic registry, enrolment and policy.
describe("new bot default model selection wiring in runtime.ts", () => {
  // Windows checkouts may use CRLF; match on normalised line endings.
  const source = readFileSync(new URL("./runtime.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const extract = (signature: string) => {
    const start = source.indexOf(`\n${signature}`), end = source.indexOf("\n}\n", start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    return source.slice(start + 1, end + 2);
  };
  const code = ts.transpileModule(`${extract("function policyModelRefusal(")}\n${extract("function selectableInstances<")}\n${extract("async function defaultSelection(")}`,
    { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  const companyRouter = {
    instanceId: "company.fixture.openrouter", driverKind: "openai-compat",
    snapshot: { state: "available", authenticated: true } satisfies ProviderSnapshot,
    models: { default: "company/router", options: [{ id: "company/router", label: "Router" }] },
  };
  const companyClaude = { ...claude, instanceId: "company.fixture.anthropic", models: { default: "company-claude", options: [{ id: "company-claude", label: "Company" }] } };
  const signedOut = { ...claude, snapshot: { state: "available", authenticated: false } satisfies ProviderSnapshot };
  function server(instances: unknown[], { enrolled = false, companyModelsOnly = false, saved, credit = null, configs = {}, pool = null }: { enrolled?: boolean; companyModelsOnly?: boolean; saved?: ModelSelection; credit?: string | null; configs?: Record<string, { enabled?: boolean; access?: EngineAccess }>; pool?: Pick<PoolStore, "get" | "tiers"> | null } = {}) {
    const managedPolicy = new ManagedDesktopPolicy();
    if (companyModelsOnly) managedPolicy.apply({ organizationId: "11111111-1111-4111-8111-111111111111", organizationName: "Fixture Company", expiresAt: Date.now() + 60_000,
      version: 1, companyModelsOnly: true, allowedEngines: "all", mcp: { allowCustom: true, allowlist: [] },
      computers: { thisComputer: true, localVm: true, box: true, vps: true }, remoteAccess: true });
    const managedDesktop = { owns: (instanceId: string) => enrolled && instanceId.startsWith("company.") };
    // A Cloud home's trial Claude credit (cloud-credit-provider.ts), when there is one.
    const cloudCredit = credit ? { owns: (instanceId: string) => instanceId === credit } : null;
    const describe = vi.fn(async () => instances);
    const defaultSelection = new Function("hostedModels", "cfg", "registry", "managedDesktop", "managedPolicy", "BUILT_IN_DRIVERS", "selectDefaultModelSelection", "cloudCredit", "providerConfigs", "currentRoutingSpine",
      `${code}; return defaultSelection;`)(undefined, { defaultModelSelection: saved }, { describe }, managedDesktop, managedPolicy,
      [{ driverKind: "claudeAgent", metadata: { displayName: "Claude" } }], selectDefaultModelSelection, cloudCredit, () => configs, () => (pool ? { pool } : null)) as (saved?: ModelSelection | null, instances?: readonly SelectableInstance[]) => Promise<ModelSelection>;
    return { defaultSelection, describe, close: () => managedPolicy.close() };
  }

  it("honors a disabled configured provider in both automatic and saved selection", async () => {
    const fixture = server([claude, codex], { configs: { claude: { enabled: false } } });
    await expect(fixture.defaultSelection()).resolves.toEqual({ instanceId: "codex", model: "codex-default" });
    await expect(fixture.defaultSelection({ instanceId: "claude", model: "claude-default" })).resolves.toEqual({ instanceId: "", model: "" });
    fixture.close();
  });

  it("uses configured custom credentials instead of an unrelated account's sign-in state", async () => {
    const fixture = server([signedOut], { configs: { claude: { access: "custom" } } });
    await expect(fixture.defaultSelection({ instanceId: "claude", model: "claude-default" })).resolves.toEqual({ instanceId: "claude", model: "claude-default" });
    fixture.close();
  });

  it("uses a supplied inventory without probing the provider a second time", async () => {
    const fixture = server([claude]);
    await expect(fixture.defaultSelection(null, [codex])).resolves.toEqual({ instanceId: "codex", model: "codex-default" });
    expect(fixture.describe).not.toHaveBeenCalled();
    fixture.close();
  });

  it("on a Cloud home, the trial's Claude credit runs a new bot only while nothing of the person's own can", async () => {
    const credit = { instanceId: "trial-credit", driverKind: "openai-compat", snapshot: { state: "available", authenticated: true } satisfies ProviderSnapshot,
      models: { default: "claude-haiku-4-5", options: [{ id: "claude-haiku-4-5", label: "Claude Haiku 4.5" }] } };
    // Their Claude is signed out: the credit, not a sign-in screen.
    await expect(server([signedOut, credit], { credit: "trial-credit" }).defaultSelection()).resolves.toEqual({ instanceId: "trial-credit", model: "claude-haiku-4-5" });
    // Their own engine can run: it wins, wherever the credit is listed.
    await expect(server([credit, claude], { credit: "trial-credit" }).defaultSelection()).resolves.toEqual({ instanceId: "claude", model: "claude-default" });
    await expect(server([credit, codex], { credit: "trial-credit" }).defaultSelection()).resolves.toMatchObject({ instanceId: "codex" });
  });

  it("passes the enrolment into the choice, and is the plain choice without one", async () => {
    // Not enrolled, the Company id is an ordinary engine that can run.
    const notEnrolled = server([signedOut, companyClaude]);
    await expect(notEnrolled.defaultSelection()).resolves.toEqual({ instanceId: "company.fixture.anthropic", model: "company-claude" });
    const nothingReady = server([signedOut]);
    await expect(nothingReady.defaultSelection()).resolves.toEqual({ instanceId: "claude", model: "claude-default" });
    const enrolled = server([signedOut, companyClaude], { enrolled: true });
    await expect(enrolled.defaultSelection()).resolves.toEqual({ instanceId: "company.fixture.anthropic", model: "company-claude" });
  });

  it("leaves the saved default out only when asked, for a bot moved off a removed engine", async () => {
    const saved = server([claude, codex], { saved: { instanceId: "computer", model: "claude-fable-5" } });
    await expect(saved.defaultSelection()).resolves.toEqual({ instanceId: "", model: "" });
    await expect(saved.defaultSelection(null)).resolves.toEqual({ instanceId: "", model: "" });
    await expect(server([codex], { saved: { instanceId: "computer", model: "claude-fable-5" } }).defaultSelection(null))
      .resolves.toEqual({ instanceId: "codex", model: "codex-default" });
    saved.close();
  });

  it("orders the choice by the routing spine's pool while the spine is on", async () => {
    const tiers = ["cheap", "strong"];
    const pool = { tiers: () => tiers, get: ({ instanceId }: { instanceId: string }) =>
      ({ tier: instanceId === "codex" ? "cheap" : "strong", status: "in_pool" as const }), waitsForYes: () => false } as unknown as Pick<PoolStore, "get" | "tiers">;
    await expect(server([claude, codex], { pool }).defaultSelection()).resolves.toEqual({ instanceId: "codex", model: "codex-default" });
    await expect(server([claude, codex]).defaultSelection()).resolves.toEqual({ instanceId: "", model: "" });
  });

  it("passes the organisation's policy into the choice", async () => {
    const policy = server([claude, companyRouter], { enrolled: true, companyModelsOnly: true });
    await expect(policy.defaultSelection()).resolves.toEqual({ instanceId: "company.fixture.openrouter", model: "company/router" });
    const saved = server([claude, companyRouter], { enrolled: true, companyModelsOnly: true, saved: { instanceId: "claude", model: "claude-default" } });
    await expect(saved.defaultSelection()).resolves.toEqual({ instanceId: "", model: "" });
    policy.close(); saved.close();
  });
});

// A bot imported or made while nothing decides has no model. The server's own
// refreshUnsetModelSelections fills it once an engine can run.
describe("filling a bot that has no model yet, wired in runtime.ts", () => {
  const source = readFileSync(new URL("./runtime.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = source.indexOf("\nasync function refreshUnsetModelSelections("), end = source.indexOf("\n}\n", start);
  const code = ts.transpileModule(source.slice(start + 1, end + 2), { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  const out = <T extends SelectableInstance>(instance: T): T => ({ ...instance, snapshot: { ...instance.snapshot, authenticated: false } });
  const pool = { tiers: () => ["cheap", "strong"], get: () => ({ tier: null, status: "offered" as const }), waitsForYes: () => false };

  it("leaves it unset while every engine is signed out, then fills it and no other bot", async () => {
    expect(start).toBeGreaterThan(0);
    const imported = { id: "imported", modelSelection: { instanceId: "", model: "" } as ModelSelection };
    const chosen = { id: "chosen", modelSelection: { instanceId: "codex", model: "selected-model" } as ModelSelection };
    const store = { bots: [imported, chosen], applyModelDefault: (id: string, selection: ModelSelection) => {
      store.bots.find((bot) => bot.id === id)!.modelSelection = selection;
    } };
    const refresh = new Function("selectableInstances", "defaultSelection", "readyToRun", "selectionContext", "hostedModels", "withNewBotEffort", "cfg", "registry", "store", "modelChanges",
      `let bootSelection; ${code}; return refreshUnsetModelSelections;`)(
      (instances: unknown) => instances,
      async (_saved: undefined, instances: readonly SelectableInstance[]) => selectDefaultModelSelection(instances, undefined, { pool }),
      readyToRun, {}, undefined, withNewBotEffort, {}, { get: () => null }, store,
      { change: (_source: unknown, apply: () => void) => apply() }) as (instances: readonly SelectableInstance[]) => Promise<void>;

    imported.modelSelection = selectDefaultModelSelection([out(codex), out(claude)], undefined, { pool });
    expect(modelChoiceNeeded(imported.modelSelection)).toBe(true);
    await refresh([out(codex), out(claude)]);
    expect(modelChoiceNeeded(imported.modelSelection)).toBe(true);
    await refresh([out(codex), claude]);
    expect(imported.modelSelection).toEqual({ instanceId: "claude", model: "claude-default" });
    expect(chosen.modelSelection).toEqual({ instanceId: "codex", model: "selected-model" });
  });
});

describe("new bot effort default", () => {
  const selection: ModelSelection = { instanceId: "codex", model: "codex-default" };

  it("adds the workspace effort when the engine offers it", () => {
    expect(withNewBotEffort(selection, "high", ["low", "high"])).toEqual({ ...selection, effort: "high" });
  });

  it("keeps the caller's explicit effort or model variant", () => {
    expect(withNewBotEffort({ ...selection, effort: "low" }, "high", ["low", "high"])).toEqual({ ...selection, effort: "low" });
    const variant = { instanceId: "opencodeGo", model: "provider/model", variant: "minimal" };
    expect(withNewBotEffort(variant, "high", ["high"])).toEqual(variant);
  });

  it("sends no level when none is configured or the engine does not offer it", () => {
    expect(withNewBotEffort(selection, undefined, ["high"])).toEqual(selection);
    expect(withNewBotEffort(selection, "max", ["low", "high"])).toEqual(selection);
    expect(withNewBotEffort(selection, "high", undefined)).toEqual(selection);
  });
});
