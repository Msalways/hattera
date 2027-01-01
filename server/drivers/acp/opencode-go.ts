// The maintained OpenCode CLI through its ACP stdio interface. OpenCode is
// the harness; Zen, Go, OpenRouter, and user-configured/local providers are
// models discovered from that harness rather than separate OpenMaus drivers.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";

import { openCodeHasOwnHelpers } from "../own-helpers.ts";
import { childEnv, DIRECT } from "../../child-env.ts";
import { ATTACHMENTS_DIR } from "../../attachments.ts";
import { cloudHomeConfigured } from "../../cloud-home.ts";
import { DATA_DIR, OPENCODE_PROVIDER_ENV } from "../../config.ts";
import { hostedWorkspaceConfigured } from "../../enterprise.ts";
import { decodeInjectId, hostApiKey, localHost, mergeLocalInject } from "../local-inject.ts";
import { createAcpDriver, offeredModels, type AccountErrorCode, type AcpSupport } from "./core.ts";
import { opencodeConfigDir, openCodeConfigs, parseJsonc, readText } from "./opencode-config.ts";
import { hatteraModelsDevCatalog, openCodeListedPrices, openCodeOwnAddresses, openCodeOwnerPrices, resetOpenCodeListedPrices, type OpenCodeListedPrice } from "./opencode-listed-prices.ts";
import { modelPriceOf, type ModelPrice } from "../../../shared/routing.ts";
import type { ModelCatalog, ProviderErrorCode } from "../../contracts.ts";
import { titleCaseModelId } from "../../contracts.ts";
import { execCli, killCliTree, spawnCli } from "../../procs.ts";

/** Nothing is offered until OpenCode itself answers. An invented default is
 * exactly what broke bots when Zen retired `x-preview-f-free`. */
const NO_MODELS: ModelCatalog = { default: "", options: [] };

/** Prices from `models --verbose` (V1), per model: input and output in US
 * dollars per million tokens (both 0 is free), and `asOf`, when Hattera
 * read them. OpenCode prints no date, so the read time dates them: a free
 * price expires FREE_PRICE_MAX_AGE_MS after the last read, like any other
 * dated price, unless a later refresh reads it again. V2 prints no metadata:
 * its models' prices come from OpenCode's own catalog file
 * (opencode-listed-prices.ts), and are unknown when that file does not list
 * them. Nothing is read from ids. */
const verbosePrices = new Map<string, { input: number; output: number; asOf: number }>();

/** A model's price as `models --verbose` last printed it. */
function verbosePrice(id: string): ModelPrice | undefined {
  const cost = verbosePrices.get(id);
  if (!cost) return undefined;
  const { input, output, asOf } = cost;
  return input === 0 && output === 0
    ? { basis: "free", source: "provider-listed", asOf }
    : { basis: "metered", usdPerMTok: { input, output }, source: "provider-listed", asOf };
}

/** OpenCode's own listing of a model's price: the fresher of its V1
 * `models --verbose` record and its catalog data (`listed`), the verbose
 * record on a tie. Undefined when neither lists it. */
function openCodePrice(id: string, listed: OpenCodeListedPrice): ModelPrice | undefined {
  const verbose = verbosePrice(id);
  const catalog = listed(id);
  if (!verbose || !catalog) return verbose ?? catalog;
  return datedAt(catalog) > datedAt(verbose) ? catalog : verbose;
}

const datedAt = (price: ModelPrice) => (price.basis !== "unknown" && price.asOf !== undefined ? price.asOf : -Infinity);

// OpenCode's first ACP session can take over a minute on a 0.1 CPU host.
const DISCOVERY_TIMEOUT_MS = 180_000;

export type OpenCodeCatalogLoader = (
  environment: Record<string, string | undefined>,
  cli: string,
) => Promise<ModelCatalog>;

function labelForModel(id: string): string {
  return titleCaseModelId(id, /[-_.]+/);
}

function providerLabel(id: string): string {
  if (id === "opencode") return "Zen";
  if (id === "opencode-go") return "Go";
  if (id === "openrouter") return "OpenRouter";
  return labelForModel(id);
}

function validModelSlug(value: string): boolean {
  const separator = value.indexOf("/");
  if (separator <= 0 || separator >= value.length - 1 || /\s/u.test(value)) return false;
  return [...value].every((character) => (character.codePointAt(0) ?? 0) > 0x1f);
}

function localModelRecord(record: Record<string, unknown>): boolean {
  const api = record.api && typeof record.api === "object" && !Array.isArray(record.api)
    ? record.api as Record<string, unknown>
    : {};
  if (typeof api.url !== "string") return false;
  try {
    const host = new URL(api.url).hostname.replace(/^\[|\]$/gu, "");
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

/** Whether OpenCode itself listed the model as costing nothing: Zen's own
 * zero price in `models --verbose`, read within FREE_PRICE_MAX_AGE_MS. A
 * model it listed as neither free nor paid is not free here: its price is
 * unknown, whatever its id says. */
export function isFreeOpenCodeModel(id: string): boolean {
  return modelPriceOf(verbosePrice(id)).basis === "free";
}

/** Whether a model is free: the owner's own price in their OpenCode config
 * (`owner`) when they set one, else as OpenCode lists it, from either
 * listing: its V1 `models --verbose` record, or its catalog file (`listed`),
 * whose free price expires with the file's age (modelPriceOf). */
function freeCheck(listed: OpenCodeListedPrice, owner: OpenCodeListedPrice = () => undefined): (id: string) => boolean {
  return (id) => {
    const own = owner(id);
    if (own) return own.basis === "free";
    return modelPriceOf(openCodePrice(id, listed)).basis === "free";
  };
}

/** A model OpenCode listed free among `offered`, OpenCode's own pick
 * (`current`) first; undefined when none is known free. */
function freeOpenCodeModel(offered: readonly string[], current: string | null | undefined, isFree: (id: string) => boolean): string | undefined {
  // OpenCode 2 still advertises exo-free, but its prompt endpoint rejects it
  // as deprecated. Prefer the free model verified through the current ACP route.
  if (current && current !== "opencode/exo-free" && offered.includes(current) && isFree(current)) return current;
  const free = offered.filter((id) => id !== "opencode/exo-free" && isFree(id));
  return free.find((id) => id === "opencode/space-bunny-free")
    ?? free.find((id) => id.startsWith("opencode/"))
    ?? free[0];
}

/** The model OpenMaus runs when nobody chose one, or when the chosen one is
 * gone. OpenCode's own pick (`current`) wins when it is free. Otherwise a
 * free model does: OpenCode 2 with a key picks a paid model on its own, and
 * a silent switch to per-token billing is not ours to make. Free means
 * OpenCode listed it free (`isFree`: its V1 listing by default; discovery
 * and turns add its catalog file). A catalog with no model known free (all
 * paid, or no price listed at all) falls back to OpenCode's pick. */
export function preferredOpenCodeModel(
  offered: readonly string[],
  current?: string | null,
  isFree: (id: string) => boolean = isFreeOpenCodeModel,
): string {
  return freeOpenCodeModel(offered, current, isFree)
    ?? (current && offered.includes(current) ? current : offered[0] ?? "");
}

interface ParsedModels {
  options: ModelCatalog["options"];
  free: string[];
  paid: string[];
  prices: Map<string, { input: number; output: number }>;
}

/** Parse the metadata printed by `opencode models --verbose` (V1 only).
 *
 * The output is a sequence of `provider/model` header lines, each followed
 * by one JSON object. Model IDs can themselves contain `/` (OpenRouter), so
 * only the first separator identifies the provider. Older CLIs may print just
 * the headers; those still produce a usable catalog without metadata. */
function parseOpenCodeModels(stdout: string): ParsedModels {
  const options: ModelCatalog["options"] = [];
  const free: string[] = [];
  const paid: string[] = [];
  const prices = new Map<string, { input: number; output: number }>();
  const seen = new Set<string>();
  let slug: string | null = null;
  let jsonLines: string[] = [];

  const flush = () => {
    if (!slug || seen.has(slug)) return;
    const separator = slug.indexOf("/");
    const provider = slug.slice(0, separator);
    const model = slug.slice(separator + 1);
    let record: Record<string, unknown> = {};
    const raw = jsonLines.join("\n").trim();
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          record = parsed as Record<string, unknown>;
        }
      } catch {
        // A header-only/older CLI remains useful; fall back to the model id.
      }
    }
    if (record.status === "deprecated") return;
    const cost = record.cost && typeof record.cost === "object" && !Array.isArray(record.cost)
      ? record.cost as Record<string, unknown>
      : null;
    if (cost && typeof cost.input === "number" && typeof cost.output === "number") {
      (cost.input === 0 && cost.output === 0 ? free : paid).push(slug);
      if (cost.input > 0 || cost.output > 0) prices.set(slug, { input: cost.input, output: cost.output });
    }
    const name = typeof record.name === "string" && record.name.trim()
      ? record.name.trim()
      : labelForModel(model);
    const limit = record.limit && typeof record.limit === "object" && !Array.isArray(record.limit)
      ? record.limit as Record<string, unknown>
      : {};
    const contextWindow = typeof limit.context === "number" && Number.isFinite(limit.context) && limit.context > 0
      ? Math.floor(limit.context)
      : undefined;
    const variants = record.variants && typeof record.variants === "object" && !Array.isArray(record.variants)
      ? Object.entries(record.variants).filter(([, settings]) => (
          settings && typeof settings === "object" && !Array.isArray(settings)
          && (settings as Record<string, unknown>).disabled !== true
        )).map(([id]) => ({ id, label: labelForModel(id) }))
      : undefined;
    seen.add(slug);
    const local = localModelRecord(record);
    // OpenCode names the provider serving each model: the record's
    // providerID, and the header's `providerID/modelID` form itself. A
    // model on this machine is the person's own setup, so no vendor.
    const vendor = local ? "" : typeof record.providerID === "string" && record.providerID.trim() ? record.providerID.trim() : provider;
    options.push({
      id: slug,
      label: `${providerLabel(provider)} · ${name}`,
      ...(local ? { custom: true, loaded: true } : {}),
      ...(vendor ? { vendor } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(variants ? { variants } : {}),
    });
  };

  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (line === trimmed && validModelSlug(trimmed)) {
      flush();
      slug = trimmed;
      jsonLines = [];
      continue;
    }
    if (slug) jsonLines.push(line);
  }
  flush();
  return { options, free, paid, prices };
}

/** Keep what `models --verbose` printed, dated `asOf` (when it was read). */
function rememberPrices(parsed: Pick<ParsedModels, "free" | "paid" | "prices">, asOf: number) {
  for (const id of parsed.free) verbosePrices.set(id, { input: 0, output: 0, asOf });
  for (const id of parsed.paid) {
    const price = parsed.prices.get(id);
    if (price) verbosePrices.set(id, { ...price, asOf });
  }
}

/** What each model costs: the owner's own price in their OpenCode config
 * (`owner`, source `owner`) when they set one; else as OpenCode listed it
 * (provider-listed): its V1 `models --verbose` record (free, or metered with
 * Zen's price when it printed one), else its catalog data (`listed`, dated;
 * a free price already too old to count is left off). A model nothing says
 * anything about carries no price, so its price is unknown. */
function withPrices(
  options: ModelCatalog["options"],
  listed: OpenCodeListedPrice = () => undefined,
  owner: OpenCodeListedPrice = () => undefined,
): ModelCatalog["options"] {
  return options.map((option) => {
    const own = owner(option.id);
    if (own) return { ...option, price: own };
    const price = openCodePrice(option.id, listed);
    return price && modelPriceOf(price).basis !== "unknown" ? { ...option, price } : option;
  });
}

/** The `models --verbose` inventory as a catalog (V1). Discovery prefers the
 * ACP session's own list and uses this only for metadata; it remains the
 * catalog when the ACP probe cannot answer. */
export function parseOpenCodeModelsOutput(stdout: string, owner: OpenCodeListedPrice = () => undefined): ModelCatalog | null {
  const parsed = parseOpenCodeModels(stdout);
  if (!parsed.options.length) return null;
  // Read now: the time dates these prices, as OpenCode prints none.
  rememberPrices(parsed, Date.now());
  return {
    default: preferredOpenCodeModel(parsed.options.map((option) => option.id), null, freeCheck(() => undefined, owner)),
    options: withPrices(parsed.options, () => undefined, owner),
  };
}

/** The catalog OpenCode itself offers a session, from the `model` select in
 * session/new's configOptions: the exact ids `session/set_config_option`
 * accepts, in the exact environment of the process. Same list as `opencode
 * models` on V1 and the only reliable one on V2. */
export function catalogFromOpenCodeSession(result: unknown): { options: ModelCatalog["options"]; current: string | null } | null {
  const configOptions = (result as { configOptions?: unknown } | null)?.configOptions;
  const model = Array.isArray(configOptions)
    ? configOptions.find((option: any) => option?.id === "model" && option?.type === "select")
    : null;
  const ids = offeredModels(result, "model");
  if (!model || !ids.length) return null;
  const names = new Map<string, string>();
  const visit = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      if (typeof entry?.value === "string" && typeof entry.name === "string") names.set(entry.value, entry.name);
      else if (Array.isArray(entry?.options)) visit(entry.options);
    }
  };
  visit(model.options);
  const options = [...new Set(ids)].filter(validModelSlug).map((id) => {
    const separator = id.indexOf("/");
    // V1 names "OpenCode Zen/Big Pickle", V2 "opencode/Big Pickle": the
    // provider comes from the id either way.
    const raw = names.get(id)?.trim() ?? "";
    const name = (raw.includes("/") ? raw.slice(raw.indexOf("/") + 1) : raw).trim() || labelForModel(id.slice(separator + 1));
    // The value is OpenCode's own `providerID/modelID` reference.
    const vendor = id.slice(0, separator);
    return { id, label: `${providerLabel(vendor)} · ${name}`, ...(vendor ? { vendor } : {}) };
  });
  return options.length
    ? { options, current: typeof (model as any).currentValue === "string" ? (model as any).currentValue : null }
    : null;
}

function runOpenCodeModelsVerbose(
  cli: string,
  environment: Record<string, string | undefined>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execCli(
      cli,
      ["models", "--verbose"],
      { timeout: DISCOVERY_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: environment },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(new Error(stderr?.trim() || error.message, { cause: error }), {
            timedOut: (error as { killed?: boolean }).killed === true,
          }));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function runGit(directory: string, args: string[]): Promise<void> {
  // The person's git settings stay out: no signing prompt, no hooks, no
  // repository named by a GIT_* variable.
  return new Promise((resolveRun, rejectRun) => {
    execFile("git", [
      "-c", "user.name=OpenMaus", "-c", "user.email=model-discovery@openmaus.invalid",
      "-c", "commit.gpgsign=false", "-c", `core.hooksPath=${join(directory, ".git", "no-hooks")}`,
      ...args,
    ], { cwd: directory, env: childEnv({ pass: DIRECT, set: { GIT_TERMINAL_PROMPT: "0" } }), timeout: 10_000, windowsHide: true }, (error) => {
      if (error) rejectRun(error);
      else resolveRun();
    });
  });
}

let discoveryFolder: Promise<string> | null = null;

/** A folder OpenMaus owns for catalog probes, made its own git project once.
 * OpenCode records every session, empty ones included, under the project of
 * its working folder, and every folder outside git shares one global project:
 * `opencode run --continue` in any of them would resume OpenMaus's empty probe
 * instead of the person's last session. Without git the probe still works and
 * its session lands in the global list, as before. */
function discoveryDirectory(): Promise<string> {
  discoveryFolder ??= (async () => {
    const directory = join(DATA_DIR, "providers", "opencode", "discovery");
    mkdirSync(directory, { recursive: true });
    const marker = join(directory, ".openmaus-project");
    if (!existsSync(marker)) {
      try {
        await runGit(directory, ["init", "-q"]);
        await runGit(directory, ["commit", "-q", "--allow-empty", "--no-verify", "-m", "OpenMaus model discovery"]);
        writeFileSync(marker, "OpenCode files this folder's sessions under its own project.\n");
      } catch {
        // No git: probes run here all the same.
      }
    }
    return directory;
  })();
  return discoveryFolder;
}

/** Open one ACP session on the binary and environment a turn uses, and
 * return what session/new answered. No prompt is sent and the process is
 * stopped as soon as the answer arrives. */
export async function probeOpenCodeSession(
  cli: string,
  environment: Record<string, string | undefined>,
  folder?: string,
  timeoutMs = DISCOVERY_TIMEOUT_MS,
): Promise<unknown> {
  const cwd = folder ?? await discoveryDirectory();
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawnCli>;
    try {
      child = spawnCli(cli, ["acp"], { cwd, env: environment, stdio: ["pipe", "pipe", "pipe"] });
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    let buffer = "";
    let nextId = 0;
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    const write = (message: unknown) => {
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`);
      } catch {}
    };
    const finish = (error: Error | null, value?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.stdin.end();
      } catch {}
      void killCliTree(child);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(
      () => finish(Object.assign(new Error("OpenCode did not list its models in time"), { timedOut: true })),
      timeoutMs,
    );
    timer.unref?.();
    child.on("error", (error) => finish(error));
    child.on("close", (code) => finish(new Error(`OpenCode exited ${code} while listing its models`)));
    child.stderr.resume();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let newline: number;
      while ((newline = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message?.id !== undefined && typeof message.method === "string") {
          // A probe answers no request: refuse rather than leave it hanging.
          write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
          continue;
        }
        const waiter = typeof message?.id === "number" ? pending.get(message.id) : undefined;
        if (!waiter) continue;
        pending.delete(message.id);
        if (message.error) {
          waiter.reject(Object.assign(new Error(String(message.error.message ?? "ACP request failed")), {
            code: message.error.code,
            data: message.error.data,
          }));
        } else waiter.resolve(message.result);
      }
    });
    const request = (method: string, params: unknown) => new Promise<unknown>((resolveRequest, rejectRequest) => {
      const id = ++nextId;
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest });
      write({ jsonrpc: "2.0", id, method, params });
    });
    void (async () => {
      await request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "openmausbot", version: "0.0.0" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      return request("session/new", { cwd, mcpServers: [] });
    })().then((result) => finish(null, result), (error: Error) => finish(error));
  });
}

/** Ask the same OpenCode binary that will run ACP for its effective catalog.
 * The ACP session lists the models this environment actually offers. Throws
 * with a reason when OpenCode gives no list at all. Run
 * only one OpenCode process at a time: simultaneous probes compete for the
 * tiny CPU on free hosts and can both time out. OpenCode 1's verbose listing
 * is a fallback when ACP cannot answer; OpenCode 2 rejects that flag. */
export async function discoverOpenCodeModels(
  environment: Record<string, string | undefined>,
  cli = "opencode",
): Promise<ModelCatalog> {
  let live: ReturnType<typeof catalogFromOpenCodeSession> = null;
  let timedOut = false;
  const folder = await discoveryDirectory();
  try {
    live = catalogFromOpenCodeSession(await probeOpenCodeSession(cli, environment, folder));
  } catch (error) {
    timedOut = (error as { timedOut?: boolean } | null)?.timedOut === true;
  }
  // The owner's own prices, from the configs OpenCode read for this session.
  const owner = openCodeOwnerPrices(environment, folder, environment.OPENCODE_DISABLE_PROJECT_CONFIG !== "1");
  // The ACP list has no prices: OpenCode's catalog file and Hattera's
  // models.dev catalog, read again on every refresh, say them.
  const listed = live ? openCodeListedPrices(environment) : () => undefined;
  let catalog: ModelCatalog | null = live && {
    default: preferredOpenCodeModel(live.options.map((option) => option.id), live.current, freeCheck(listed, owner)),
    options: withPrices(live.options, listed, owner),
  };
  if (!catalog && !timedOut) {
    try { catalog = parseOpenCodeModelsOutput(await runOpenCodeModelsVerbose(cli, environment), owner); } catch { /* reported below */ }
  }
  // No answer is a failed probe, said as such (P1-19): the driver keeps the
  // instance's last usable list and shows why it could not refresh it. The
  // CLI's own output is never echoed into Settings.
  if (!catalog) {
    throw new Error(timedOut
      ? `OpenCode did not list its models within ${DISCOVERY_TIMEOUT_MS / 1000} seconds.`
      : `OpenCode could not list its models. Run \`${cli} models\` on the server to see why.`);
  }
  const own = openCodeOwnAddresses(environment, folder, environment.OPENCODE_DISABLE_PROJECT_CONFIG !== "1");
  return { ...catalog, options: catalog.options.map((option) => (option.vendor && own(option.vendor) ? { ...option, ownAddress: true as const } : option)) };
}

export function resetOpenCodeModelCache() {
  discoveryFolder = null;
  resetOpenCodeListedPrices();
  verbosePrices.clear();
}

/** Compatibility export for older tests/imports while the product migrates
 * from the Go-only name. */
export const resetOpenCodeGoModelCache = resetOpenCodeModelCache;

/** Whether OpenCode may read provider keys from the server's own
 * environment. Only when that environment is the person's own shell: not on a
 * Cloud home, a hosted team workspace or an organisation-managed desktop, and
 * not on a server whose sign-in list lets other people in, where every
 * member's bot would otherwise run on, and bill, the operator's key. */
export function openCodeProviderKeysAllowed(state: {
  cloudHome: boolean;
  hostedWorkspace: boolean;
  organisationManaged: boolean;
  sharedSignIn: boolean;
}): boolean {
  return !state.cloudHome && !state.hostedWorkspace && !state.organisationManaged && !state.sharedSignIn;
}

let providerKeysAllowed = (): boolean => openCodeProviderKeysAllowed({
  cloudHome: cloudHomeConfigured(),
  hostedWorkspace: hostedWorkspaceConfigured(),
  organisationManaged: false,
  sharedSignIn: false,
});

/** The server sets this before any driver is created, and narrows it with
 * Company enrollment and its sign-in list. */
export function setOpenCodeProviderKeyPolicy(allowed: () => boolean): void {
  providerKeysAllowed = allowed;
}

/** Where OpenCode may not read the server's own environment, a provider key
 * reaches it only through its instance environment: a key the owner saved
 * in Settings (config.ts injectedEnvironment), which is theirs on any
 * server. The same name riding along in the server's env stays out. */
function withholdProviderKeysWhenManaged(
  env: Record<string, string | undefined>,
  _config: unknown,
  _instanceId: string,
  instanceEnvironment: Readonly<Record<string, string>>,
): void {
  if (providerKeysAllowed()) return;
  for (const key of OPENCODE_PROVIDER_ENV) {
    if (!Object.hasOwn(instanceEnvironment, key)) delete env[key];
  }
}

/** Upsert an openai-compatible provider so OpenCode can select host/model. */
export function ensureOpenCodeInjectModel(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const inject = decodeInjectId(modelId);
  if (!inject) return modelId;
  const host = localHost(inject.host);
  if (!host) return modelId;

  const native = `${inject.host}/${inject.model}`;
  const dir = opencodeConfigDir(env);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "opencode.json");
  let config: Record<string, unknown> = { $schema: "https://opencode.ai/config.json" };
  if (existsSync(path)) {
    try {
      config = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {
      // Malformed user config — inject into a fresh object rather than fail the turn.
    }
  }
  const providers =
    config.provider && typeof config.provider === "object" && !Array.isArray(config.provider)
      ? { ...(config.provider as Record<string, unknown>) }
      : {};
  const previous = providers[inject.host];
  const existing =
    previous && typeof previous === "object" && !Array.isArray(previous)
      ? { ...(previous as Record<string, unknown>) }
      : {
          npm: "@ai-sdk/openai-compatible",
          name: host.label,
          options: {},
          models: {},
        };
  const options =
    existing.options && typeof existing.options === "object" && !Array.isArray(existing.options)
      ? { ...(existing.options as Record<string, unknown>) }
      : {};
  options.baseURL = host.baseUrl;
  if (!options.apiKey) options.apiKey = hostApiKey(host, env);
  const models =
    existing.models && typeof existing.models === "object" && !Array.isArray(existing.models)
      ? { ...(existing.models as Record<string, unknown>) }
      : {};
  if (!models[inject.model]) {
    models[inject.model] = { name: `${inject.model} (${host.label})` };
  }
  providers[inject.host] = {
    ...existing,
    npm: existing.npm || "@ai-sdk/openai-compatible",
    name: existing.name || host.label,
    options,
    models,
  };
  config.provider = providers;
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
  return native;
}

/** Every path the OpenCode CLI may keep auth.json at.
 *
 * The CLI is xdg-flavoured on EVERY platform — `opencode auth list` on macOS
 * prints `~/.local/share/opencode/auth.json`, and that is where real logins
 * land. The platform-conventional locations are kept as fallbacks in case a
 * future CLI moves there, but the xdg path must come first: checking only
 * Library/Application Support on macOS is exactly the bug that made the app
 * demand a sign-in from users who were already signed in. */
function storedAuthPaths(env: Record<string, string | undefined>): string[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  const roots = [
    env.XDG_DATA_HOME || join(home, ".local", "share"),
    process.platform === "darwin"
      ? join(home, "Library", "Application Support")
      : process.platform === "win32"
        ? env.LOCALAPPDATA || join(home, "AppData", "Local")
        : "",
  ].filter(Boolean);
  return [...new Set(roots)].map((root) => join(root, "opencode", "auth.json"));
}

/** The key variables OpenCode reads for a provider (models.dev's `env`),
 * from the catalog Hattera ships or has cached. Never fetched here. */
function providerKeyEnv(provider: string): readonly string[] {
  return hatteraModelsDevCatalog().providers[provider]?.env ?? [];
}

/** A config `apiKey` OpenCode can use: a literal, or `{env:NAME}` with NAME set. */
function usableApiKey(value: unknown, env: Record<string, string | undefined>): boolean {
  if (typeof value !== "string" || !value.trim()) return false;
  const reference = /^\{env:([^}]+)\}$/u.exec(value.trim());
  return reference ? Boolean(env[reference[1]!]?.trim()) : true;
}

/** Which providers this OpenCode environment holds a credential for, found
 * where OpenCode itself looks: a login in auth.json (`opencode auth login`),
 * an `apiKey` in its global config, OPENCODE_CONFIG or
 * OPENCODE_CONFIG_CONTENT, or one of the provider's key variables
 * (`keyEnv`, models.dev's `env`). Reads only; never writes OpenCode's files. */
export function openCodeCredentials(
  env: Record<string, string | undefined>,
  keyEnv: (provider: string) => readonly string[] = providerKeyEnv,
): (provider: string) => boolean {
  const found = new Set<string>();
  for (const path of storedAuthPaths(env)) {
    const stored = parseJsonc(readText(path) ?? "");
    if (stored && typeof stored === "object" && !Array.isArray(stored)) {
      for (const [provider, value] of Object.entries(stored)) if (value && typeof value === "object") found.add(provider);
    }
  }
  const fromConfig = (raw: string | undefined) => {
    const config = raw ? parseJsonc(raw) as { provider?: unknown } | undefined : undefined;
    const providers = config && typeof config === "object" ? config.provider : undefined;
    if (!providers || typeof providers !== "object" || Array.isArray(providers)) return;
    for (const [provider, value] of Object.entries(providers as Record<string, unknown>)) {
      const options = value && typeof value === "object" ? (value as { options?: unknown }).options : undefined;
      if (options && typeof options === "object" && usableApiKey((options as { apiKey?: unknown }).apiKey, env)) found.add(provider);
    }
  };
  const global = opencodeConfigDir(env);
  for (const name of ["config.json", "opencode.json", "opencode.jsonc"]) fromConfig(readText(join(global, name)));
  if (env.OPENCODE_CONFIG) fromConfig(readText(env.OPENCODE_CONFIG));
  fromConfig(env.OPENCODE_CONFIG_CONTENT);
  return (provider) => found.has(provider) || keyEnv(provider).some((name) => Boolean(env[name]?.trim()));
}

/** Each model's sign-in fact (ModelAuth), from evidence only: Hattera's own
 * check finds a credential for the model's provider where OpenCode looks
 * (`present`, probed). OpenCode's catalog does not say which models need
 * one, and its price says nothing about sign-in, so every other model is
 * `unknown` until a run shows otherwise (server/routing/model-auth.ts). The
 * provider is the part of OpenCode's `providerID/modelID` before the first
 * slash. */
export function openCodeModelAuth(
  options: ModelCatalog["options"],
  env: Record<string, string | undefined>,
  keyEnv?: (provider: string) => readonly string[],
): ModelCatalog["options"] {
  const has = openCodeCredentials(env, keyEnv);
  return options.map((option) => {
    const separator = option.id.indexOf("/");
    return { ...option, auth: separator > 0 && has(option.id.slice(0, separator))
      ? { value: "present" as const, source: "probed" as const }
      : { value: "unknown" as const, source: "unknown" as const } };
  });
}

/** Whether `path` is `folder` itself or somewhere inside it. */
function withinFolder(path: string, folder: string): boolean {
  const rest = relative(resolvePath(folder), resolvePath(path));
  return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
}

/** Whether a turn works in one of OpenMaus's own folders: a bot's shared
 * folder or a conversation's private one (server/workspace.ts). Everything in
 * them was written by bots, so none of it may become OpenCode configuration. */
export function openMausOwnsWorkingFolder(cwd: string): boolean {
  return [join(DATA_DIR, "workspaces"), join(DATA_DIR, "task-workspaces")].some((root) =>
    withinFolder(cwd, root) && resolvePath(cwd) !== resolvePath(root));
}

/** Folders OpenMaus owns that an OpenCode bot may use outside its working
 * folder without an approval card: the attachments people send (every turn
 * that read one stalled on a card) and this bot's own shared folder, which
 * holds the memory its prompt points at.
 *
 * Never a folder at or above the turn's working folder. OpenCode reads
 * opencode.json, .opencode/ and AGENTS.md from every folder above its working
 * folder, so a file planted there would configure the bot's later
 * conversations: one prompt-injected turn could allow every folder for good.
 * That is also why earlier conversations (task-workspaces/<bot>, the parent of
 * every conversation's folder) still ask.
 *
 * Accepted: OpenCode's folder rule covers writes as well as reads, and it
 * allows edits and shell by default, so a bot can also change or delete files
 * in the attachments folder, which holds every conversation's uploads under
 * random names. Its edit rules match paths relative to the project and its
 * shell rules match command text, so neither can fence one folder reliably. */
export function openCodeOwnedDirectories(botId?: string, cwd?: string): string[] {
  const directories = [ATTACHMENTS_DIR];
  // One path segment only: a bot id never names a folder outside its own.
  if (botId && /^[\w-][\w.-]*$/u.test(botId) && botId !== "..") directories.push(join(DATA_DIR, "workspaces", botId));
  return cwd ? directories.filter((directory) => !withinFolder(cwd, directory)) : directories;
}

/** The folder rule the person's own OpenCode config ends with, when it is a
 * single action ("deny", "ask" or "allow") rather than a folder map.
 * OPENCODE_PERMISSION is merged over the config and an object replaces a
 * string, so without this OpenMaus's folder list would quietly turn a "deny"
 * into OpenCode's default "ask". A folder map needs nothing: the two maps
 * merge. Sources in OpenCode's own order: global config, OPENCODE_CONFIG,
 * project files from the root down (unless project config is off), the
 * .opencode folders, then OPENCODE_CONFIG_CONTENT. */
export function configuredOpenCodeFolderAction(
  env: Record<string, string | undefined>,
  cwd: string,
  projectConfig: boolean,
): string | undefined {
  let rule: unknown;
  for (const config of openCodeConfigs(env, cwd, projectConfig)) {
    const permission = config && typeof config === "object" ? (config as { permission?: unknown }).permission : undefined;
    if (!permission || typeof permission !== "object" || Array.isArray(permission)) continue;
    const value = (permission as Record<string, unknown>).external_directory;
    if (typeof value === "string") rule = value;
    else if (value && typeof value === "object" && !Array.isArray(value)) {
      rule = rule && typeof rule === "object" ? { ...rule as object, ...value } : value;
    }
  }
  return typeof rule === "string" ? rule : undefined;
}

/** OpenCode asks before a tool touches a folder outside the session's
 * working folder (its `external_directory` permission), which stalled every
 * turn that read an attachment on an approval card. Allow exactly the
 * folders OpenMaus owns for this bot; every other folder keeps the person's
 * rule, or OpenCode's default "ask". The rules depend only on the bot and the
 * working folder, so a conversation keeps one process. */
function allowOwnedDirectories(env: Record<string, string | undefined>, botId: string | undefined, cwd: string): void {
  let permission: Record<string, unknown> = {};
  if (env.OPENCODE_PERMISSION) {
    try {
      const parsed = JSON.parse(env.OPENCODE_PERMISSION) as unknown;
      // A policy the person set that is not an object is theirs to keep.
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      permission = parsed as Record<string, unknown>;
    } catch {
      return;
    }
  }
  const directories = openCodeOwnedDirectories(botId, cwd);
  if (!directories.length) return;
  const existing = permission.external_directory;
  // OpenCode evaluates rules in order and the last match wins, so these go
  // after anything already there: the person's single action first as "*",
  // then OpenMaus's folders.
  let rules: Record<string, unknown>;
  if (typeof existing === "string") rules = { "*": existing };
  else if (existing && typeof existing === "object" && !Array.isArray(existing)) rules = { ...(existing as Record<string, unknown>) };
  else {
    const configured = configuredOpenCodeFolderAction(env, cwd, env.OPENCODE_DISABLE_PROJECT_CONFIG !== "1");
    rules = configured ? { "*": configured } : {};
  }
  for (const directory of directories) {
    rules[directory] = "allow";
    rules[join(directory, "*")] = "allow";
  }
  permission.external_directory = rules;
  env.OPENCODE_PERMISSION = JSON.stringify(permission);
}

/** OpenCode does not list a tool that is denied outright. A policy the person
 * set that is not an object is theirs to keep, as above. */
function denyOpenCodeHelpers(env: Record<string, string | undefined>): void {
  let permission: unknown = {};
  try { permission = JSON.parse(env.OPENCODE_PERMISSION || "{}"); } catch { return; }
  if (!permission || typeof permission !== "object" || Array.isArray(permission)) return;
  env.OPENCODE_PERMISSION = JSON.stringify({ ...permission, task: "deny" });
}

/** Account failures in plain words, with the fix, naming the provider that
 * refused: with provider keys and `opencode auth login` a model may be
 * OpenRouter's or Anthropic's, not Zen's. Each stays under the 160
 * characters a chat error row shows. Zen and Go take the key saved in
 * Settings. On a Cloud the owner has no terminal for `opencode auth login`:
 * another provider's key is saved under Keys for other OpenCode providers. */
export function describeOpenCodeAccountError(
  code: AccountErrorCode,
  model?: string,
  where: { cloudHome: boolean } = { cloudHome: cloudHomeConfigured() },
): string {
  const provider = model && model.includes("/") ? model.slice(0, model.indexOf("/")) : "";
  const zen = provider === "opencode";
  const go = provider === "opencode-go";
  const label = providerLabel(provider);
  const name = zen ? "OpenCode Zen" : go ? "OpenCode Go" : provider ? (label.length > 24 ? provider.slice(0, 24) : label) : "OpenCode";
  switch (code) {
    case "invalid_credentials":
      return zen || go || !provider
        ? "OpenCode rejected its key, or has none for this model. Add or replace the OpenCode key in Settings → API keys."
        : where.cloudHome
          ? `OpenCode's ${name} key for this model is missing or was rejected. Save it under Keys for other OpenCode providers in Settings → API keys.`
          : `OpenCode's ${name} key for this model is missing or was rejected. Fix it with \`opencode auth login\`, or choose another model.`;
    case "insufficient_funds":
      return zen || !provider
        ? "Your OpenCode Zen balance has run out. Add credit at opencode.ai, or choose one of Zen's free models for this bot."
        : `Your ${name} account has run out of credit. Add credit there, or choose another model for this bot.`;
    case "inactive_subscription":
      return go || !provider
        ? "This model needs an active OpenCode Go subscription. Subscribe at opencode.ai, or choose a Zen model for this bot."
        : `This model needs an active ${name} subscription. Renew it there, or choose another model for this bot.`;
    case "quota_or_region_restriction":
      return `${name} says this account's usage limit has been reached. Wait for it to reset, or choose another model for this bot.`;
  }
}

/** OpenCode's logins, as one value that changes when `opencode auth login`
 * adds or replaces one. A running `opencode acp` never reads auth.json again,
 * so a conversation's process must be replaced once it changes. */
function openCodeLoginsFingerprint(env: Record<string, string | undefined>): string {
  return storedAuthPaths(env).map((path) => {
    try {
      const stat = statSync(path);
      return `${stat.size}:${stat.mtimeMs}`;
    } catch {
      return "-";
    }
  }).join("|");
}

const support = (loadCatalog: OpenCodeCatalogLoader): AcpSupport => ({
  driverKind: "opencodeGo",
  // Version 2 keeps the tools of MCP servers in its Code Mode, with a search
  // of its own (`codemode`, on by default). Version 1 lists every one.
  searchesTools: [2, 0, 0],
  // Keep the historical driver kind so existing bots and instance config do
  // not break; only the product name/catalog expand from Go to OpenCode.
  displayName: "OpenCode",
  models: NO_MODELS,
  defaultCli: "opencode",
  // Its prices come from the fresher of OpenCode's file and Hattera's copy.
  readsModelCatalog: true,
  versionProbeTimeoutMs: 30_000,
  nativeSource: "opencode.acp",
  loginNote: "OpenCode returned no models. Refresh its model list in Settings.",
  install: {
    command: {
      darwin: "npm install -g opencode-ai",
      linux: "npm install -g opencode-ai",
      win32: "npm install -g opencode-ai",
    },
    docsUrl: "https://opencode.ai/docs/",
    signInCommand: "opencode auth login",
    needsNode: true,
  },
  spawnArgs: () => ["acp"],
  credentialEnv: ["OPENCODE_API_KEY", ...OPENCODE_PROVIDER_ENV],
  selectModel: { configId: "model" },
  // A retired id (x-preview-f-free, the Ox Alpha preview) or none at all: a
  // model free now (the owner's own price in the OpenCode config this
  // session reads, else as OpenCode lists it in its catalog file as this
  // process reads it), else the catalog default when this session offers it, else the
  // session's own. The catalog default may be older than the prices.
  fallbackModel: (sessionConfig, catalogDefault, environment, cwd) => {
    const offered = offeredModels(sessionConfig, "model");
    const current = catalogFromOpenCodeSession(sessionConfig)?.current;
    const owner = openCodeOwnerPrices(environment, cwd, environment.OPENCODE_DISABLE_PROJECT_CONFIG !== "1");
    const free = freeOpenCodeModel(offered, current, freeCheck(openCodeListedPrices(environment), owner));
    if (free) return free;
    if (catalogDefault && offered.includes(catalogDefault)) return catalogDefault;
    return preferredOpenCodeModel(offered, current) || null;
  },
  modelVariants: true,
  resolveTurnModel: (model, env) => model ? ensureOpenCodeInjectModel(model, env) : model,
  transformEnv: withholdProviderKeysWhenManaged,
  spawnFingerprint: openCodeLoginsFingerprint,
  applyTurnEnv: (env, { fullAuto, botId, cwd, hatteraHelpers }) => {
    // In OpenMaus's own folders nothing is the person's project: a bot wrote
    // it, and OpenCode would otherwise take it as configuration.
    if (openMausOwnsWorkingFolder(cwd)) env.OPENCODE_DISABLE_PROJECT_CONFIG = "1";
    // Hattera's own helpers instead of OpenCode's (own-helpers.ts).
    const helpersOff = hatteraHelpers === true && !openCodeHasOwnHelpers(env, cwd, env.OPENCODE_DISABLE_PROJECT_CONFIG !== "1");
    if (!fullAuto) {
      allowOwnedDirectories(env, botId, cwd);
      if (helpersOff) denyOpenCodeHelpers(env);
      return;
    }
    // Scope native permissions to this child, not the user's OpenCode config.
    // A wildcard alone leaves OpenCode's more-specific external-directory and
    // read rules in place. Replace the built-in rules as well, including path
    // maps, so Full means the same thing inside the provider and in OMB.
    env.OPENCODE_PERMISSION = JSON.stringify(Object.fromEntries([
      "*", "external_directory", "read", "edit", "bash", "glob", "grep",
      "list", "task", "lsp", "skill", "webfetch", "websearch", "codesearch",
      "todoread", "todowrite", "doom_loop",
    ].map((permission) => [permission, "allow"])));
    if (helpersOff) denyOpenCodeHelpers(env);
  },
  pickAuthMethod: () => null,
  authFailure: "continue",
  // OpenCode has anonymous models. Its catalog can be slow or temporarily
  // unavailable, which says nothing about whether sign-in is required.
  // Account errors are reported from the actual turn instead.
  isAuthenticated: async () => true,
  // Same fact as isAuthenticated above: nothing to sign in to first.
  login: "none",
  classifyError: classifyOpenCodeError,
  describeAccountError: describeOpenCodeAccountError,
  // Each model carries its own sign-in fact: the engine stays ready, and a
  // run that fails on sign-in blocks only its own model.
  resolveModels: async (environment, config) => {
    const catalog = await mergeLocalInject(await loadCatalog(environment, config.cli), environment);
    return { ...catalog, options: openCodeModelAuth(catalog.options, environment) };
  },
  buildPromptText: (turn) => turn.system ? `${turn.system}\n\n${turn.text}` : turn.text,
});

/** OpenCode 1.18 reports a provider's account refusal as a JSON-RPC internal
 * error wrapping an APIError; only the text says which. Recorded from the
 * real CLI: `{code: -32603, message: "Internal error: Invalid API key.",
 * data: {service: "session", errorName: "APIError"}}`. */
const ACCOUNT_ERROR_TEXT: ReadonlyArray<readonly [RegExp, AccountErrorCode]> = [
  [/insufficient (?:account )?(?:funds|balance|credits?)|out of credits?|no credits? (?:left|remaining)|payment required|\b402\b/iu, "insufficient_funds"],
  // Not plain "rate limit exceeded": that is a transient 429, which OpenCode
  // retries itself and automatic recovery may still route around.
  [/\bquota\b|usage limit|(?:hourly|daily|weekly|monthly|5-hour) limit/iu, "quota_or_region_restriction"],
  [/\bsubscription\b/iu, "inactive_subscription"],
  // "User not found." is OpenRouter's refusal of an unknown key (recorded
  // through opencode 1.18.27 after `opencode auth login` with a dummy key).
  [/invalid api key|api key (?:is )?(?:invalid|missing|revoked|expired)|incorrect api key|unauthori[sz]ed|\b401\b|authentication (?:failed|required)|(?:^|internal error: )user not found\b/iu, "invalid_credentials"],
];

export function classifyOpenCodeError(error: unknown): ProviderErrorCode | undefined {
  const value = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const code = value.code;
  if (code === -32000) return "invalid_credentials";
  if (code === "AUTH_REQUIRED" || code === "INVALID_API_KEY" || code === "UNAUTHORIZED") return "invalid_credentials";
  if (code === "SUBSCRIPTION_INACTIVE") return "inactive_subscription";
  if (code === "QUOTA_EXCEEDED" || code === "REGION_RESTRICTED") return "quota_or_region_restriction";
  if (code === "UPSTREAM_UNAVAILABLE" || code === "SERVICE_UNAVAILABLE") return "upstream_outage";
  if (code === "MODEL_CATALOG_UNAVAILABLE") return "model_catalog_outage";
  const data = value.data && typeof value.data === "object" && !Array.isArray(value.data)
    ? value.data as Record<string, unknown>
    : {};
  if (code === -32603 && data.errorName === "APIError") {
    const text = [value.message, data.message, data.details].filter((part) => typeof part === "string").join(" ");
    return ACCOUNT_ERROR_TEXT.find(([pattern]) => pattern.test(text))?.[1];
  }
  return undefined;
}

export const classifyOpenCodeGoError = classifyOpenCodeError;

export function createOpenCodeDriver(loadCatalog: OpenCodeCatalogLoader = discoverOpenCodeModels) {
  return createAcpDriver(support(loadCatalog));
}

export const createOpenCodeGoDriver = createOpenCodeDriver;
export const OpenCodeDriver = createOpenCodeDriver();
export const OpenCodeGoDriver = OpenCodeDriver;
