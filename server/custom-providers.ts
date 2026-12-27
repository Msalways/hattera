// The owner's own providers (Settings, Engines, Add provider): how one is
// saved as an instance, shown back for editing, and checked before saving.
//
// An API provider is an isolated `openai-compat` instance: it never takes the
// workspace's key, address or model, and every secret (its key and the value
// of each extra header) lives in the instance environment, where the other
// provider keys live, never in its settings and never shown back. An
// Anthropic-compatible one is the same driver with the Messages API transport
// (drivers/anthropic-messages.ts), so its tools run in Hattera's own loop.
// An own CLI agent is a `customAcp` instance with its command, arguments,
// folder and environment.
import { existsSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";

import {
  checkProviderUrl,
  observedModelSchema,
  type ObservedModel,
  type AcpProviderInput,
  type ApiProviderInput,
  type CustomProviderInput,
  type CustomProviderSettings,
  type CustomProviderTestResult,
} from "../shared/custom-provider.ts";
import type { InstanceConfig, ObservedModelFact } from "./contracts.ts";
import { anthropicBaseUrl, ANTHROPIC_VERSION } from "./drivers/anthropic-messages.ts";
import { checkAcpLaunch } from "./drivers/acp/custom.ts";
import { RedirectRefused } from "./keyed-fetch.ts";
import { plainHttpScope, ProviderAddressError, providerFetch, systemResolver, type HostResolver, type PlainHttpReach } from "./provider-transport.ts";

/** The instance environment variable that holds an API provider's key. */
export const PROVIDER_KEY_ENV = "HATTERA_PROVIDER_KEY";
const headerEnv = (index: number) => `HATTERA_PROVIDER_HEADER_${index}`;

export class CustomProviderError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
    this.name = "CustomProviderError";
  }
}

const URL_ERRORS = {
  invalid: "Enter the provider's base URL, such as https://api.example.com/v1.",
  credentials: "Remove the user name, password, query and fragment from the URL. Put the key in the key field.",
  scheme: "Use an https:// URL, or http:// for a server on this computer or your private network.",
  "public-http": "Plain HTTP is allowed only for this computer and private networks (LAN, Tailscale). Use HTTPS for this host.",
} as const;

/** Where a provider's base address leads, found before its settings are
 * built: `reach` is null for HTTPS, else where plain HTTP to it goes, from
 * every address its host resolves to now (the connection checks them again
 * each time, provider-transport.ts). Resolving waits on the network, so it
 * runs before the settings lock is taken; what it found is checked against
 * the settings inside the lock (customProviderEntryAt). */
export interface ResolvedProviderAddress { url: string; reach: PlainHttpReach | null }

export async function resolveProviderAddress(input: CustomProviderInput, resolve: HostResolver = systemResolver): Promise<ResolvedProviderAddress | null> {
  if (input.kind === "acp") return null;
  const checked = checkProviderUrl(input.url);
  if (!checked.ok) throw new CustomProviderError(URL_ERRORS[checked.error]);
  if (!checked.insecure) return { url: checked.url, reach: null };
  try {
    return { url: checked.url, reach: await plainHttpScope(new URL(checked.url).hostname, resolve) };
  } catch (error) {
    if (error instanceof ProviderAddressError) throw new CustomProviderError(error.message);
    throw error;
  }
}

/** The checked base address. Plain HTTP is refused for a host with any
 * public address; to this computer it needs nothing more, since nothing
 * leaves the machine; to the owner's network it needs the warning
 * confirmed. `insecure`: the owner confirmed plain HTTP on their network. */
function checkedUrl(input: ApiProviderInput, address: ResolvedProviderAddress | null): { url: string; insecure: boolean } {
  const checked = checkProviderUrl(input.url);
  if (!checked.ok) throw new CustomProviderError(URL_ERRORS[checked.error]);
  // What was resolved must be this very address.
  if (!address || address.url !== checked.url || (address.reach === null) !== !checked.insecure) {
    throw new CustomProviderError("The provider's address changed while it was being checked. Save again.");
  }
  if (address.reach === "private" && input.allowInsecureHttp !== true) {
    throw new CustomProviderError("This address uses plain HTTP: the key and every message travel unencrypted on your network. Confirm the warning to use it.");
  }
  return { url: checked.url, insecure: checked.insecure && input.allowInsecureHttp === true };
}

const record = (value: unknown): Record<string, any> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : {};

/** Secret values for an edit: a given value replaces, a missing one keeps
 * what is stored under the same name. */
function keptSecrets(entries: ReadonlyArray<{ name: string; value?: string }>, stored: (name: string) => string | undefined, what: string): Array<{ name: string; value: string }> {
  return entries.map(({ name, value }) => {
    const resolved = value ?? stored(name);
    if (resolved === undefined) throw new CustomProviderError(`Enter a value for ${what} ${name}.`);
    return { name, value: resolved };
  });
}

function storedHeader(previous: InstanceConfig | undefined) {
  const headers: Array<{ name: string; env: string }> = Array.isArray(record(previous?.config).headers) ? record(previous?.config).headers : [];
  return (name: string) => {
    const env = headers.find((header) => header.name.toLowerCase() === name.toLowerCase())?.env;
    return env ? previous?.environment?.[env] : undefined;
  };
}

/** The model facts a saved provider learned, when it still points at `url`. */
function learnedAt(previous: InstanceConfig | undefined, url: string): ObservedModel[] {
  const config = record(previous?.config);
  if (config.url !== url) return [];
  const parsed = observedModelSchema.array().safeParse(config.observedModels ?? []);
  return parsed.success ? parsed.data : [];
}

function apiEntry(input: ApiProviderInput, previous: InstanceConfig | undefined, address: ResolvedProviderAddress | null): InstanceConfig {
  const { url, insecure } = checkedUrl(input, address);
  const headers = keptSecrets(input.headers, storedHeader(previous), "header");
  const key = input.key ?? previous?.environment?.[PROVIDER_KEY_ENV] ?? "";
  const learned = learnedAt(previous, url);
  return {
    driver: "openai-compat",
    customProvider: input.kind,
    displayName: input.displayName,
    ...(input.icon ? { icon: input.icon } : {}),
    accountProfile: "isolated",
    access: "api",
    environment: { [PROVIDER_KEY_ENV]: key, ...Object.fromEntries(headers.map((header, index) => [headerEnv(index), header.value])) },
    config: {
      url, apiKeyEnv: PROVIDER_KEY_ENV, provider: "",
      protocol: input.kind,
      auth: input.auth,
      headers: headers.map((header, index) => ({ name: header.name, env: headerEnv(index) })),
      ownerModels: input.models,
      listModels: input.listModels,
      // What the provider stated about its models stays while the address
      // does: another address may serve other limits.
      ...(learned.length ? { observedModels: learned } : {}),
      ...(insecure ? { insecureHttp: true } : {}),
    },
  };
}

function acpEntry(input: AcpProviderInput, previous: InstanceConfig | undefined): InstanceConfig {
  if (input.cwd.mode === "fixed") {
    const path = input.cwd.path;
    if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isDirectory()) throw new CustomProviderError("The working folder must be a full path to a folder on this server.");
  }
  const env = keptSecrets(input.env, (name) => previous?.environment?.[name], "variable");
  return {
    driver: "customAcp",
    customProvider: "acp",
    displayName: input.displayName,
    ...(input.icon ? { icon: input.icon } : {}),
    access: "custom",
    environment: Object.fromEntries(env.map((entry) => [entry.name, entry.value])),
    config: {
      cli: input.command,
      args: input.args,
      ...(input.cwd.mode === "fixed" ? { workspace: input.cwd.path } : {}),
      ...(input.version ? { version: input.version } : {}),
    },
  };
}

/** The instance a provider's settings save as, with its address already
 * resolved (resolveProviderAddress). `previous` is the stored entry on an
 * edit: its secrets and learned facts are kept where the edit leaves them
 * out, and its kind cannot change. Synchronous, so a caller that reads the
 * stored entries, builds this and writes them back in one step can never
 * write over a change made in between (a learned fact, withObservedModelFact). */
export function customProviderEntryAt(input: CustomProviderInput, previous: InstanceConfig | undefined, address: ResolvedProviderAddress | null): InstanceConfig {
  if (previous && previous.customProvider !== input.kind) throw new CustomProviderError("A provider's kind cannot change. Add a new provider instead.");
  const entry = input.kind === "acp" ? acpEntry(input, previous) : apiEntry(input, previous, address);
  // An icon the owner uploaded through the icon route stays unless replaced.
  if (input.icon === undefined && previous?.icon) entry.icon = previous.icon;
  return entry;
}

/** customProviderEntryAt with the address resolved first: for a check that
 * saves nothing (Test connection). */
export async function customProviderEntry(input: CustomProviderInput, previous?: InstanceConfig, resolve: HostResolver = systemResolver): Promise<InstanceConfig> {
  return customProviderEntryAt(input, previous, await resolveProviderAddress(input, resolve));
}

/** A saved provider's settings for its edit form; a secret only says
 * whether it is stored. */
export function customProviderSettings(entry: InstanceConfig): CustomProviderSettings | undefined {
  const config = record(entry.config);
  const icon = entry.icon?.kind === "preset" ? { icon: entry.icon } : {};
  if (entry.customProvider === "acp") {
    return {
      kind: "acp", displayName: entry.displayName ?? "", ...icon,
      command: String(config.cli ?? ""), args: Array.isArray(config.args) ? config.args : [],
      cwd: typeof config.workspace === "string" ? { mode: "fixed", path: config.workspace } : { mode: "thread" },
      env: Object.keys(entry.environment ?? {}).map((name) => ({ name, stored: true })),
      ...(config.version ? { version: config.version } : {}),
    };
  }
  if (entry.customProvider !== "chat-completions" && entry.customProvider !== "messages") return undefined;
  const headers: Array<{ name: string; env: string }> = Array.isArray(config.headers) ? config.headers : [];
  const learned = learnedAt(entry, String(config.url ?? ""));
  return {
    kind: entry.customProvider, displayName: entry.displayName ?? "", ...icon,
    url: String(config.url ?? ""), insecure: config.insecureHttp === true,
    hasKey: Boolean(entry.environment?.[PROVIDER_KEY_ENV]),
    auth: config.auth, listModels: config.listModels !== false,
    headers: headers.map((header) => ({ name: header.name, stored: Boolean(entry.environment?.[header.env]) })),
    models: Array.isArray(config.ownerModels) ? config.ownerModels : [],
    ...(learned.length ? { learned } : {}),
  };
}

/** A saved provider with one more fact its provider stated about a model
 * (source `observed`), replacing an earlier one for the same model. A fact
 * stated at an address the provider no longer has changes nothing. */
export function withObservedModelFact(entry: InstanceConfig, model: string, fact: ObservedModelFact, now: number = Date.now()): InstanceConfig {
  const config = record(entry.config);
  if (config.url !== fact.address) return entry;
  const kept = learnedAt(entry, String(config.url ?? "")).filter((one) => one.id !== model);
  const next = observedModelSchema.parse({ id: model, maxOutputTokens: fact.maxOutputTokens, observedAt: now });
  return { ...entry, config: { ...config, observedModels: [...kept, next].slice(-200) } };
}

const TEST_TIMEOUT_MS = 10_000;

/** "Test connection" and "Test launch": what the provider answers, with the
 * settings as typed and any secret the edit leaves out taken from the saved
 * provider. Nothing is saved. */
export async function testCustomProvider(input: CustomProviderInput, previous?: InstanceConfig, options: { cwd: string; resolve?: HostResolver } = { cwd: process.cwd() }): Promise<CustomProviderTestResult> {
  const resolve = options.resolve ?? systemResolver;
  let entry: InstanceConfig;
  try {
    entry = await customProviderEntry(input, previous, resolve);
  } catch (error) {
    if (error instanceof CustomProviderError) return { ok: false, error: error.message };
    throw error;
  }
  const config = record(entry.config);
  const environment = entry.environment ?? {};
  if (input.kind === "acp") {
    const launch = await checkAcpLaunch({ command: config.cli, args: config.args ?? [], environment, cwd: config.workspace ?? options.cwd });
    return launch.ok ? { ok: true, kind: "acp", agent: launch.agent, protocolVersion: launch.protocolVersion, authMethods: launch.authMethods } : launch;
  }
  const anthropic = input.kind === "messages";
  const key = environment[PROVIDER_KEY_ENV] ?? "";
  const headers: Record<string, string> = {
    ...Object.fromEntries((config.headers as Array<{ name: string; env: string }>).flatMap((header) => environment[header.env] ? [[header.name, environment[header.env]!]] : [])),
    ...(key && input.auth.scheme === "bearer" ? { authorization: `Bearer ${key}` } : {}),
    ...(key && input.auth.scheme === "header" ? { [input.auth.header]: key } : {}),
    ...(anthropic ? { "anthropic-version": ANTHROPIC_VERSION } : {}),
  };
  const target = anthropic ? `${anthropicBaseUrl(config.url)}/v1/models?limit=1000` : `${config.url}/models`;
  let response: Response;
  try {
    response = await providerFetch(config.url, config.insecureHttp === true ? "private" : "loopback", resolve)(target, { headers, redirect: "error", signal: AbortSignal.timeout(TEST_TIMEOUT_MS) });
  } catch (error) {
    if (error instanceof ProviderAddressError || error instanceof RedirectRefused) return { ok: false, error: error.message };
    const reason = error instanceof Error && error.name === "TimeoutError" ? "did not answer within 10 seconds" : "could not be reached";
    return { ok: false, error: `The provider ${reason} at ${target.replace(/\?.*$/, "")}.` };
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    const error = response.status === 401 || response.status === 403 ? "The provider refused the key or headers."
      : response.status === 404 ? "The provider has no model list at this address. Check the base URL, or enter the models by hand."
      : `The provider answered HTTP ${response.status}.`;
    return { ok: false, error, status: response.status };
  }
  let json: unknown;
  try { json = await response.json(); } catch { return { ok: false, error: "The provider's model list was not JSON." }; }
  const rows = Array.isArray(json) ? json : Array.isArray(record(json).data) ? record(json).data as unknown[] : null;
  if (!rows) return { ok: false, error: "The provider answered, but not with a model list." };
  const models = [...new Set(rows.flatMap((row) => typeof record(row).id === "string" && record(row).id.trim() ? [String(record(row).id).slice(0, 256)] : []))].slice(0, 500);
  return { ok: true, kind: input.kind, models, insecure: config.insecureHttp === true };
}
