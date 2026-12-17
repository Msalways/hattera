import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { cloudHomeConfigured } from "./cloud-home.ts";
import { hostedWorkspaceConfiguration } from "./enterprise.ts";
import type { InstanceConfigMap, ModelSelection, ProviderInstance } from "./contracts.ts";
import type { ModelChangeLedger, RecordedSelection } from "./routing/model-changes.ts";
import type { Store } from "./store.ts";

export const HOSTED_MODEL_POLICY_HEADER = "X-Omb-Hosted-Model-Policy";
export const HOSTED_MODEL_SETUP_ERROR = "No company models are assigned to this workspace. Ask your administrator to enable model access in Admin.";
export const HOSTED_MODEL_SELECTION_ERROR = "This model is not assigned to this workspace. Choose one of its company models.";
export const HOSTED_PROVIDER_SETTINGS_ERROR = "Company models and provider accounts are managed in Admin.";
const nativeModels = z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/)).max(100);
const catalogSchema = z.object({
  anthropic: nativeModels,
  openai: nativeModels,
  openrouter: z.array(z.string().max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:/+-]*$/)).max(100),
}).strict();
type HostedCatalog = z.infer<typeof catalogSchema>;
type CatalogProvider = keyof HostedCatalog;
/** Wiring, not an order: the hosted instance that serves each catalog
 * provider. The order is the admin's (providerOrder). */
const HOSTED_INSTANCE: Record<CatalogProvider, string> = { anthropic: "claude", openai: "codex", openrouter: "opencode" };
const CATALOG_PROVIDERS = Object.keys(HOSTED_INSTANCE) as CatalogProvider[];
/** The workspace-scope ModelChange id of the Claude tier pin (recordTierPin). */
export const HOSTED_TIER_PIN_SCOPE_ID = "hosted-tier-pin";

/** Operator-only policy. An ordinary desktop has neither input and keeps its
 * personal providers. Partial policy configuration must never enable them.
 * A Cloud home never routes to a model gateway: it ignores both inputs
 * (cloud-home.ts), and its person signs in with their own engines. */
export function hostedModelPolicy(dataDirectory: string, env: NodeJS.ProcessEnv = process.env) {
  if (env.OMB_HOSTED_MODELS === undefined && env.OMB_HOSTED_MODEL_TOKEN === undefined) return null;
  if (cloudHomeConfigured(env)) return null;
  const hosted = hostedWorkspaceConfiguration(env);
  if (!hosted?.portalMembership || env.OMB_DESKTOP_PARENT === "1" || !/^omb_workspace_[A-Za-z0-9_-]{43}$/.test(env.OMB_HOSTED_MODEL_TOKEN ?? "")) {
    throw new Error("Hosted model access requires complete portal-managed configuration.");
  }
  let catalog: HostedCatalog;
  let adminOrder: string[];
  try {
    if (!env.OMB_HOSTED_MODELS || env.OMB_HOSTED_MODELS.length > 65536) throw new Error();
    const raw: unknown = JSON.parse(env.OMB_HOSTED_MODELS);
    catalog = catalogSchema.parse(raw);
    adminOrder = Object.keys(raw as object);
  } catch { throw new Error("Invalid hosted model catalog."); }
  for (const key of CATALOG_PROVIDERS) catalog[key] = [...new Set(catalog[key])];
  /** The hosted instances in the admin catalog's own key order: the only
   * provider order (invariant 1). The strict schema makes it every provider. */
  const providerOrder = adminOrder.map((provider) => HOSTED_INSTANCE[provider as CatalogProvider]);
  const providerOf = (id: string) => CATALOG_PROVIDERS.find((provider) => HOSTED_INSTANCE[provider] === id);
  const token = env.OMB_HOSTED_MODEL_TOKEN!;
  const base = `${hosted.admin.origin}/api/gateway/${hosted.workspace}`;
  const assigned = (id: string): string[] => { const provider = providerOf(id); return provider ? catalog[provider] : []; };
  const allows = (selection: ModelSelection) => assigned(selection.instanceId).includes(selection.model);
  const normalized = (selection: ModelSelection): ModelSelection => {
    if (selection.instanceId === "codex" && selection.model.startsWith("omb-managed-openai::")) {
      return { ...selection, model: selection.model.slice("omb-managed-openai::".length) };
    }
    if (["opencode", "opencodeGo"].includes(selection.instanceId) && selection.model.startsWith("omb-managed-openrouter/")) {
      return { instanceId: "opencode", model: selection.model.slice("omb-managed-openrouter/".length) };
    }
    // This stable ID now uses the replay-based OpenAI-compatible driver,
    // which supports neither OpenCode variants nor native effort levels.
    if (selection.instanceId === "opencode") return { instanceId: "opencode", model: selection.model };
    return selection;
  };
  const select = (previous?: ModelSelection): ModelSelection => {
    const current = previous ? normalized(previous) : undefined;
    if (current && allows(current)) return { ...current };
    const id = current && assigned(current.instanceId).length ? current.instanceId
      : providerOrder.find(id => assigned(id).length);
    return id ? { instanceId: id, model: assigned(id)[0] } : { instanceId: "", model: "" };
  };
  const home = (name: string) => {
    let directory = dataDirectory;
    for (const part of ["providers", "hosted", name]) {
      directory = join(directory, part);
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Hosted provider storage must be an owned directory.");
    }
    return directory;
  };
  return {
    allows, select,
    resetTask(previous: ModelSelection, next: ModelSelection) {
      return previous.instanceId !== next.instanceId || previous.model !== next.model
        ? { resumeCursors: {}, lastInstanceId: undefined, rewound: true, lastContextModel: undefined, appliedCompactionId: undefined }
        : {};
    },
    error: () => Object.values(catalog).some(models => models.length) ? HOSTED_MODEL_SELECTION_ERROR : HOSTED_MODEL_SETUP_ERROR,
    /** Every assigned instance, in the admin catalog's order. */
    configs(): InstanceConfigMap {
      const configs: InstanceConfigMap = {};
      // Saved instance commands are tenant-editable personal configuration.
      // Only the operator may replace the bundled executables (also how an
      // isolated verification fixture supplies its synthetic native engines).
      const cli = (name: "CLAUDE" | "CODEX") => env[`OMB_HOSTED_${name}_CLI`]?.trim() || name.toLowerCase();
      if (catalog.anthropic.length) configs.claude = {
        driver: "claudeAgent", displayName: "Company · Claude",
        config: { cli: cli("CLAUDE"), managed: true, managedModels: catalog.anthropic, configDir: home("claude") },
        environment: { ANTHROPIC_API_KEY: token, ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_BASE_URL: `${base}/anthropic`,
          ANTHROPIC_MODEL: catalog.anthropic[0], ANTHROPIC_DEFAULT_HAIKU_MODEL: catalog.anthropic[0],
          ANTHROPIC_DEFAULT_SONNET_MODEL: catalog.anthropic[0], ANTHROPIC_DEFAULT_OPUS_MODEL: catalog.anthropic[0],
          ANTHROPIC_SMALL_FAST_MODEL: catalog.anthropic[0] },
      };
      if (catalog.openai.length) configs.codex = {
        driver: "codex", displayName: "Company · Codex",
        config: { cli: cli("CODEX"), managed: { url: `${base}/openai/v1`, models: catalog.openai } },
        environment: { OPENMAUSBOT_COMPANY_API_KEY: token, CODEX_HOME: home("codex") },
      };
      if (catalog.openrouter.length) configs.opencode = {
        driver: "openai-compat", displayName: "Company · OpenRouter",
        config: { url: `${base}/openrouter/v1`, apiKeyEnv: "OPENMAUSBOT_COMPANY_API_KEY", provider: "", model: catalog.openrouter[0], managedModels: catalog.openrouter },
        environment: { OPENMAUSBOT_COMPANY_API_KEY: token },
      };
      return Object.fromEntries(providerOrder.flatMap((id) => configs[id] ? [[id, configs[id]]] : []));
    },
    /** Claude Code's tiers and its small/fast model all run on the first
     * Anthropic model: the catalog carries no tier of its own to map them
     * to. Records that pin as one `migration` ModelChange of workspace scope
     * HOSTED_TIER_PIN_SCOPE_ID, and again only when it changes. */
    recordTierPin(ledger: Pick<ModelChangeLedger, "list" | "append">) {
      const to: RecordedSelection | null = catalog.anthropic.length ? { instanceId: HOSTED_INSTANCE.anthropic, model: catalog.anthropic[0]! } : null;
      const from = ledger.list({ scope: "workspace", scopeId: HOSTED_TIER_PIN_SCOPE_ID }).at(-1)?.to ?? null;
      if (JSON.stringify(from) === JSON.stringify(to)) return;
      const reason = !to ? "the hosted catalog assigns no Anthropic model, so no Claude tier is pinned"
        : catalog.anthropic.length === 1 ? `the hosted catalog has one Anthropic model; every Claude tier runs on ${to.model}`
        : `the hosted catalog has no tier for its ${catalog.anthropic.length} Anthropic models; every Claude tier runs on the first, ${to.model}`;
      ledger.append([{ scope: "workspace", scopeId: HOSTED_TIER_PIN_SCOPE_ID, from, to, source: "migration", actor: "hosted-tier-pin", reason, runId: null }]);
    },
    decorate(instance: ProviderInstance): ProviderInstance {
      const models = assigned(instance.instanceId);
      // The admin's catalog names the upstream provider each list is served
      // by through the company gateway: that key is the models' vendor.
      const vendor = providerOf(instance.instanceId);
      return {
        ...instance,
        models: { default: models[0], options: models.map(id => ({ id, label: id, ...(vendor ? { vendor } : {}) })) },
        refreshModels: async () => {},
        installRuntime: undefined, startAuthentication: undefined, getAuthentication: undefined,
        completeAuthentication: undefined, cancelAuthentication: undefined, signOut: undefined,
        snapshot: async () => ({ ...await instance.snapshot(), authenticated: true, billing: "metered" }),
        adapter: { ...instance.adapter, sendTurn: async input => {
          if (!input.model || !models.includes(input.model)) throw new Error(HOSTED_MODEL_SELECTION_ERROR);
          return instance.adapter.sendTurn(input);
        } },
      };
    },
    /** A one-time route migration drops only native continuation handles. The
     * canonical conversations and branches remain, and rewind replays them. */
    reconcile(store: Store, setBotModel: (botId: string, selection: ModelSelection) => void) {
      const marker = join(dataDirectory, "hosted-model-policy.json");
      const identity = JSON.stringify({ version: 1, admin: hosted.admin.origin, workspace: hosted.workspace });
      const changedRoute = !existsSync(marker) || readFileSync(marker, "utf8") !== identity;
      for (const bot of store.bots) {
        const previousDefault = bot.modelSelection;
        const nextDefault = select(previousDefault);
        for (const task of store.tasks(bot.id)) {
          // A thread without a model of its own follows the bot onto its
          // assigned model; a thread's own model is moved onto one itself.
          const current = task.modelSelection ?? previousDefault;
          const next = select(current);
          const changed = JSON.stringify(next) !== JSON.stringify(current);
          if (changed || changedRoute) store.patchTask(bot.id, task.threadId, {
            ...(task.modelSelection ? { modelSelection: next } : {}), resumeCursors: {}, lastInstanceId: undefined, rewound: true,
            lastContextModel: undefined, appliedCompactionId: undefined,
          });
        }
        if (JSON.stringify(previousDefault) !== JSON.stringify(nextDefault)) setBotModel(bot.id, nextDefault);
      }
      writeFileAtomic(marker, identity, { mode: 0o600 });
    },
  };
}
