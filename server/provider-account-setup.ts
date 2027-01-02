import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { z } from "zod";
import { writeFileAtomic } from "./atomic.ts";
import { userHome, harnessHome } from "./env-path.ts";
import { managedHermesHome } from "./official-engine-install.ts";
import { PROVIDER_KEY_ENV } from "../shared/provider-account-setup.ts";
import { PROVIDER_ACCESS } from "../shared/provider-access.ts";
import { profileAccountForm, publicAccountAccess } from "./provider-profiles.ts";
import type { InstanceConfigMap } from "./contracts.ts";
import { clineProviderSettingsPath } from "./drivers/acp/cline.ts";

export const providerAccountInput = z.object({
  /** Empty only for AWS, signed in on this computer. */
  key: z.string().trim().max(8192),
  awsSignIn: z.boolean().optional(),
  awsProfile: z.string().trim().max(128).regex(/^[\w.@+-]*$/).optional(),
  url: z.string().trim().max(2048).optional(),
  model: z.string().trim().min(1).max(256).regex(/^[^\r\n]+$/).optional(),
  region: z.string().trim().regex(/^[a-z]{2}(?:-[a-z]+)+-\d$/).optional(),
}).strict().refine((input) => input.awsSignIn || input.key !== "");

const line = z.string().trim().max(8192).regex(/^[^\p{Cc}]*$/u);
/** One of the engine's other ways in, or null to go back to its sign-in. */
export const providerAccessInput = z.object({
  route: z.string().max(40).nullable(),
  values: z.record(z.string().max(40), line).default({}),
}).strict();

/** Saves one way in and clears every other one of this account, so two can
 * never be half set up together. */
export function configureProviderAccess(entry: InstanceConfigMap[string], raw: unknown): InstanceConfigMap[string] {
  const routes = publicAccountAccess(entry) ? PROVIDER_ACCESS[entry.driver] : undefined;
  if (!routes) throw new Error("This provider uses its own in-app sign-in or API-key settings.");
  const input = providerAccessInput.parse(raw);
  const next = structuredClone(entry);
  const environment = { ...next.environment };
  for (const route of routes) for (const name of [...Object.keys(route.fixed ?? {}), ...route.fields.map((field) => field.env)]) delete environment[name];
  if (input.route !== null) {
    const route = routes.find((candidate) => candidate.id === input.route);
    if (!route) throw new Error("This provider cannot be connected that way.");
    Object.assign(environment, route.fixed);
    for (const field of route.fields) {
      const value = input.values[field.id] || field.fallback;
      if (!value) {
        if (field.optional) continue;
        throw new Error("Fill in every field that is not optional.");
      }
      if (field.id === "url") checkedProviderUrl(value);
      if (field.id === "credentialsFile" && !isAbsolute(value)) throw new Error("Enter the full path of the credentials file on the computer Hattera runs on.");
      environment[field.env] = value;
    }
  }
  next.environment = environment;
  return next;
}

/** An address a key may be sent to, without its closing slash. */
function checkedProviderUrl(value: string): string {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))) {
    throw new Error("Use an HTTPS provider URL, or HTTP for a local model server.");
  }
  return url.href.replace(/\/+$/, "");
}

function record(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The existing provider settings are malformed. Repair them before changing this account.");
  return value as Record<string, any>;
}

function document(path: string, yaml = false): Record<string, any> {
  if (!existsSync(path)) return {};
  try {
    const text = readFileSync(path, "utf8");
    return record(yaml ? parseYaml(text) : JSON.parse(text));
  } catch { throw new Error("The existing provider settings could not be read. Repair them before changing this account."); }
}

function save(path: string, value: unknown, yaml = false): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileAtomic(path, yaml ? stringifyYaml(value) : JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
}

/** Fixed vendor settings, using the same home as the instance's chat process. */
export function configureProviderAccount(instanceId: string, entry: InstanceConfigMap[string], raw: unknown,
  resolvedEnvironment?: Record<string, string | undefined>): InstanceConfigMap[string] {
  const form = profileAccountForm(instanceId, entry);
  if (!form) throw new Error("This provider uses its own in-app sign-in or API-key settings.");
  const input = providerAccountInput.parse(raw);
  if (input.awsSignIn && form !== "bedrock") throw new Error("Only Amazon Bedrock uses the AWS sign-in.");
  const next = structuredClone(entry);
  if (form === "key") {
    const name = entry.driver === "claudeAgent" ? "ANTHROPIC_API_KEY" : PROVIDER_KEY_ENV[entry.driver];
    if (!name) throw new Error("This provider has no API-key account form.");
    next.environment = { ...next.environment, [name]: input.key };
    return next;
  }
  if (!input.model) throw new Error("Enter the model or inference profile ID.");
  if (form === "bedrock") {
    if (!input.region) throw new Error("Enter the AWS region for this model.");
    const { awsSignIn: _signIn, awsProfile: _profile, ...kept } = (next.config ?? {}) as Record<string, unknown>;
    next.config = { ...kept, key: input.awsSignIn ? "" : input.key, model: input.model, catalog: "bedrock",
      ...(input.awsSignIn ? { awsSignIn: true, ...(input.awsProfile ? { awsProfile: input.awsProfile } : {}) } : {}),
      url: `https://bedrock-runtime.${input.region}.amazonaws.com`, apiKeyEnv: "OMB_BEDROCK_API_KEY" };
    return next;
  }
  const baseUrl = checkedProviderUrl(input.url ?? "");
  if (entry.driver === "openai-compat") {
    next.config = { ...next.config as object, url: baseUrl, model: input.model, key: input.key, provider: "" };
    return next;
  }
  const env = { ...process.env, ...(resolvedEnvironment ?? entry.environment) };
  if (entry.driver === "clineAgent") {
    const config = entry.config as { cli?: string } | undefined;
    const path = clineProviderSettingsPath(env, { cli: config?.cli || "cline", fullAuto: false });
    const settings = document(path);
    if (settings.version !== undefined && settings.version !== 1) throw new Error("This Cline settings version is unsupported. Update Cline before changing this account.");
    settings.version = 1;
    settings.providers = { ...record(settings.providers ?? {}), "openai-compatible": { settings: {
      provider: "openai-compatible", model: input.model, apiKey: input.key, baseUrl,
    } } };
    settings.lastUsedProvider = "openai-compatible";
    save(path, settings);
  } else if (entry.driver === "opencodeGo") {
    const path = join(env.XDG_CONFIG_HOME || join(userHome(env), ".config"), "opencode", "opencode.json");
    const settings = document(path);
    settings.provider = { ...record(settings.provider ?? {}), hattera: {
      npm: "@ai-sdk/openai-compatible", name: "Hattera account", options: { baseURL: baseUrl, apiKey: input.key },
      models: { [input.model]: { name: input.model } },
    } };
    settings.model = `hattera/${input.model}`;
    save(path, settings);
  } else if (entry.driver === "qwenAgent") {
    const path = join(harnessHome("qwen", env), "settings.json");
    const settings = document(path);
    settings.env = { ...settings.env, OPENMAUSBOT_QWEN_HATTERA_API_KEY: input.key };
    const providers = record(settings.modelProviders ?? {});
    const rows = providers.openai ?? [];
    if (!Array.isArray(rows)) throw new Error("The existing Qwen provider list is malformed.");
    providers.openai = [...rows.filter(row => row?.envKey !== "OPENMAUSBOT_QWEN_HATTERA_API_KEY"),
      { id: input.model, name: input.model, baseUrl, envKey: "OPENMAUSBOT_QWEN_HATTERA_API_KEY" }];
    settings.modelProviders = providers;
    settings.security = { ...settings.security, auth: { ...settings.security?.auth, selectedType: "openai" } };
    save(path, settings);
  } else if (entry.driver === "piAgent") {
    const path = join(env.PI_CODING_AGENT_DIR || join(userHome(env), ".pi", "agent"), "models.json");
    const settings = document(path);
    settings.providers = { ...record(settings.providers ?? {}), hattera: { baseUrl, api: "openai-completions", apiKey: input.key,
      models: [{ id: input.model, name: input.model, input: ["text"], contextWindow: 131072, maxTokens: 16384 }] } };
    save(path, settings);
  } else if (entry.driver === "hermesAgent") {
    const path = join(env.HERMES_HOME || managedHermesHome() || harnessHome("hermes", env), "config.yaml");
    const settings = document(path, true);
    settings.providers = { ...record(settings.providers ?? {}), hattera: { base_url: baseUrl, api_key: input.key } };
    settings.model = { provider: "custom:hattera", default: input.model };
    save(path, settings, true);
  }
  return next;
}
