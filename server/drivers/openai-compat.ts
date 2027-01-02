// Transcript-replay driver for OpenRouter, Groq, Together, llama.cpp, and
// other endpoints that speak the OpenAI chat-completions contract.
import type { ModelCatalog, ProviderDriver } from "../contracts.ts";
import { observedModelSchema, ownerModelSchema, providerAuthSchema, type ObservedModel, type OwnerModel, type ProviderAuth } from "../../shared/custom-provider.ts";
import { anthropicBaseUrl, anthropicMaxTokens, anthropicMessagesFetch, ANTHROPIC_VERSION } from "./anthropic-messages.ts";
import { awsSignedFetch, awsSignIn } from "../aws-sign-in.ts";
import { bedrockConverseFetch, bedrockFetch } from "./bedrock-converse.ts";
import { assertImageTransport } from "./chat-images.ts";
import { createOpenAIChatRuntime } from "./openai-chat.ts";
import { withCatalogVendor } from "./catalog-vendor.ts";
import { providerFetch } from "../provider-transport.ts";

const DRIVER_KIND = "openai-compat";
const DEFAULT_IDLE_TIMEOUT_MS = 180_000;
const idleTimeoutMs = () => {
  const raw = process.env.OPENMAUS_OPENAI_COMPAT_IDLE_TIMEOUT_MS;
  if (!raw) return DEFAULT_IDLE_TIMEOUT_MS;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1_000 && value <= 2_147_483_647 ? value : DEFAULT_IDLE_TIMEOUT_MS;
};
const OPENROUTER_SEED = { id: "meta-llama/llama-3.3-70b-instruct", label: "Llama 3.3 70B (OpenRouter)", custom: true };
const GROQ_SEED = { id: "llama-3.3-70b-versatile", label: "Llama 3.3 70B (Groq)", custom: true };
/** The driver's own example rows, for describing the driver itself. An
 * instance never lists a row its endpoint does not serve (seededModels). */
const DEFAULT_MODELS: ModelCatalog = {
  default: OPENROUTER_SEED.id,
  options: [OPENROUTER_SEED, GROQ_SEED],
};

const DEFAULT_KEY_ENV = "OPENAI_COMPAT_API_KEY";
/** A provider's own key (the built-in OpenAI and OpenRouter instances). An
 * instance reading one of these never falls back to the workspace
 * OpenAI-compatible key, URL, model or routing. */
const OWN_KEY_ENVS = new Set(["OMB_OPENAI_API_KEY", "OMB_OPENROUTER_API_KEY", "OMB_BEDROCK_API_KEY"]);

/** OpenAI's own API, seeded until its live catalog loads. */
const OPENAI_MODELS: ModelCatalog = {
  default: "gpt-5",
  options: [
    { id: "gpt-5", label: "gpt-5" },
    { id: "gpt-5-mini", label: "gpt-5-mini" },
  ],
};

/** OpenAI's /models lists every model the key can reach: embeddings, speech,
 * images, moderation and Responses-only models too. Only chat models belong
 * in a chat picker. */
export function isOpenAIChatModel(id: string): boolean {
  if (!/^(gpt-|chatgpt-|o\d)/i.test(id)) return false;
  return !/(audio|realtime|tts|transcribe|search|image|embedding|moderation|instruct|codex|computer-use|deep-research|-pro\b)/i.test(id);
}

export interface OpenAICompatConfig {
  tools?: boolean;
  url: string;
  /** Where the key comes from; see OWN_KEY_ENVS. */
  apiKeyEnv: string;
  /** "openai": seed and filter the catalog for OpenAI's own API. */
  catalog?: "openai" | "bedrock";
  /** Bedrock with the AWS sign-in of this computer, in place of a key. */
  awsSignIn?: boolean;
  awsProfile?: string;
  key?: string;
  model?: string;
  provider?: string;
  managedModels?: string[];
  /** An owner's own provider ("Add provider"): the API it speaks. */
  protocol?: "chat-completions" | "messages";
  /** How the key is sent; set only on an owner's own provider, which then
   * may run with no key at all. */
  auth?: ProviderAuth;
  /** Extra request headers; each value is a secret read from the
   * instance environment variable named here. */
  headers?: Array<{ name: string; env: string }>;
  /** The models the owner described, with their facts (source `owner`). */
  ownerModels?: OwnerModel[];
  /** Ask the endpoint for its model list too (default true). */
  listModels?: boolean;
  /** Facts the provider stated about its models while they ran (source
   * `observed`); the owner's own facts win over them. */
  observedModels?: ObservedModel[];
  /** The owner confirmed plain HTTP on their own network; without it, a
   * plain-HTTP address may lead to this computer only. */
  insecureHttp?: boolean;
}

/** A catalog row for a model the owner described: every fact they gave is
 * theirs, and a price of nothing in and nothing out is free. */
export function ownerModelOption(model: OwnerModel): ModelCatalog["options"][number] {
  return {
    id: model.id, label: model.id, custom: true,
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.tools !== undefined ? { tools: { value: model.tools, source: "owner" as const } } : {}),
    ...(model.images !== undefined ? { images: { value: model.images, source: "owner" as const } } : {}),
    ...(model.price ? {
      price: model.price.input === 0 && model.price.output === 0
        ? { basis: "free" as const, source: "owner" as const }
        : { basis: "metered" as const, usdPerMTok: { input: model.price.input, output: model.price.output }, source: "owner" as const },
    } : {}),
  };
}

/** Whether images and computer tools may travel to this address: HTTPS, or
 * HTTP on this computer (chat-images.ts). A private-network HTTP server
 * gets text only. */
function imageTransportAllowed(url: string): boolean {
  try {
    assertImageTransport(url);
    return true;
  } catch {
    return false;
  }
}

function isOpenRouterUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "openrouter.ai" || host.endsWith(".openrouter.ai");
  } catch {
    return false;
  }
}

function isGroqUrl(url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase() === "api.groq.com";
  } catch {
    return false;
  }
}

/** The rows an instance lists until its endpoint's own catalog loads: only
 * a model that endpoint serves. OpenRouter's and Groq's example rows belong
 * to their own addresses; any other server starts with no rows but the
 * owner's, so it never offers a model it does not serve. */
function seededModels(config: Pick<OpenAICompatConfig, "catalog" | "url">): ModelCatalog {
  if (config.catalog === "bedrock") return { default: "", options: [] };
  if (config.catalog === "openai") return OPENAI_MODELS;
  if (isOpenRouterUrl(config.url)) return { default: OPENROUTER_SEED.id, options: [OPENROUTER_SEED] };
  if (isGroqUrl(config.url)) return { default: GROQ_SEED.id, options: [GROQ_SEED] };
  return { default: "", options: [] };
}

function decodeConfig(raw: unknown): OpenAICompatConfig {
  const config = (raw ?? {}) as Record<string, unknown>;
  if (config.tools !== undefined && typeof config.tools !== "boolean") throw new Error("tools must be a boolean");
  if (config.managedModels !== undefined && (!Array.isArray(config.managedModels) || !config.managedModels.length || config.managedModels.some(model => typeof model !== "string" || !model.trim()))) throw new Error("Invalid managed models.");
  const ownKey = typeof config.apiKeyEnv === "string" && OWN_KEY_ENVS.has(config.apiKeyEnv);
  if (config.catalog !== undefined && config.catalog !== "openai" && config.catalog !== "bedrock") throw new Error("catalog must be openai or bedrock");
  // An owner's own provider carries every setting itself.
  const own = config.auth !== undefined ? decodeOwnProvider(config) : undefined;
  // Workspace defaults belong to the shared OpenAI-compatible connection only.
  const envUrl = ownKey || own ? undefined : process.env.OPENAI_COMPAT_URL;
  return {
    ...own,
    ...(config.tools !== undefined ? { tools: config.tools as boolean } : {}),
    ...(config.managedModels ? { managedModels: config.managedModels as string[] } : {}),
    url: (typeof config.url === "string" && config.url ? config.url : envUrl || "https://openrouter.ai/api/v1")
      .replace(/\/+$/, ""),
    apiKeyEnv: typeof config.apiKeyEnv === "string" && config.apiKeyEnv
      ? config.apiKeyEnv
      : DEFAULT_KEY_ENV,
    ...(config.catalog === "openai" || config.catalog === "bedrock" ? { catalog: config.catalog } : {}),
    ...(config.catalog === "bedrock" && config.awsSignIn === true ? { awsSignIn: true, ...(typeof config.awsProfile === "string" && config.awsProfile ? { awsProfile: config.awsProfile } : {}) } : {}),
    key: typeof config.key === "string" && config.key ? config.key : undefined,
    model: typeof config.model === "string" && config.model
      ? config.model
      : ownKey || own ? undefined : process.env.OPENAI_COMPAT_MODEL || undefined,
    // An explicit empty override disables inherited routing for an isolated
    // connection (CLI setup uses this). Absent still inherits the global pin.
    provider: typeof config.provider === "string"
      ? config.provider || undefined
      : ownKey || own ? undefined : process.env.OPENAI_COMPAT_PROVIDER || undefined,
  };
}

function decodeOwnProvider(config: Record<string, unknown>): Pick<OpenAICompatConfig, "protocol" | "auth" | "headers" | "ownerModels" | "observedModels" | "listModels" | "insecureHttp"> {
  if (config.protocol !== undefined && config.protocol !== "chat-completions" && config.protocol !== "messages") throw new Error("protocol must be chat-completions or messages");
  const auth = providerAuthSchema.safeParse(config.auth);
  if (!auth.success) throw new Error("Invalid provider authentication settings.");
  const headers = config.headers ?? [];
  if (!Array.isArray(headers) || headers.some((header) => !header || typeof header.name !== "string" || typeof header.env !== "string" || !header.env)) throw new Error("Invalid provider headers.");
  const models = ownerModelSchema.array().safeParse(config.ownerModels ?? []);
  if (!models.success) throw new Error("Invalid provider models.");
  const observed = observedModelSchema.array().safeParse(config.observedModels ?? []);
  if (!observed.success) throw new Error("Invalid provider model facts.");
  if (config.listModels !== undefined && typeof config.listModels !== "boolean") throw new Error("listModels must be a boolean");
  if (config.insecureHttp !== undefined && typeof config.insecureHttp !== "boolean") throw new Error("insecureHttp must be a boolean");
  return {
    ...(config.insecureHttp === true ? { insecureHttp: true } : {}),
    protocol: config.protocol === "messages" ? "messages" : "chat-completions",
    auth: auth.data,
    headers: headers.map((header: { name: string; env: string }) => ({ name: header.name, env: header.env })),
    ownerModels: models.data,
    ...(observed.data.length ? { observedModels: observed.data } : {}),
    listModels: config.listModels !== false,
  };
}

export const OpenAICompatDriver: ProviderDriver<OpenAICompatConfig> = {
  driverKind: DRIVER_KIND,
  metadata: {
    displayName: "Other (OpenAI-compatible)",
    supportsMultipleInstances: true,
    access: "api",
  },
  models: DEFAULT_MODELS,
  // Nothing to install: the key and base URL are saved in the app. The old
  // descriptor offered a config.json sentence as an "Open install in
  // Terminal" command.
  install: {
    docsUrl: "https://openrouter.ai/keys",
    settings: "connections",
    signInCommand: "Save an OpenAI-compatible API key in Settings → API keys, or set OPENAI_COMPAT_API_KEY on the server.",
  },
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input) {
    const { config } = input;
    // An instance that names its own key variable reads only that one: the
    // workspace key (OPENAI_COMPAT_API_KEY) belongs to the workspace's
    // endpoint and must not reach this instance's host.
    const ownKeyVariable = config.apiKeyEnv !== DEFAULT_KEY_ENV;
    const apiKey =
      config.key ??
      input.environment[config.apiKeyEnv] ??
      (ownKeyVariable ? undefined : input.environment[DEFAULT_KEY_ENV]) ??
      process.env[config.apiKeyEnv] ??
      (ownKeyVariable ? undefined : process.env[DEFAULT_KEY_ENV]) ??
      "";
    // The default key and the built-in providers' keys are saved in
    // Settings → API keys; any other variable is configured where it was written.
    const awsRegion = config.awsSignIn ? /^https:\/\/bedrock-runtime\.([a-z0-9-]+)\.amazonaws\.com$/.exec(config.url)?.[1] : undefined;
    const missingKey = config.catalog === "bedrock" ? "Configure a Bedrock API key or your AWS sign-in, AWS region and model ID in this provider's setup."
      : !ownKeyVariable || OWN_KEY_ENVS.has(config.apiKeyEnv)
      ? "No API key — open Settings → API keys."
      : `no API key — set ${config.apiKeyEnv} or add it to the instance config`;
    // Who serves this instance's models, as its own config says: OpenAI's
    // or Bedrock's own API (the built-in instances), or OpenRouter by its
    // address. A company gateway or any other compatible server can serve
    // anything, so unknown (hosted-models names a company gateway's own).
    const vendor = config.managedModels ? undefined
      : config.catalog === "openai" ? "openai"
      : config.catalog === "bedrock" ? "amazon-bedrock"
      : isOpenRouterUrl(config.url) ? "openrouter"
      : undefined;
    // An owner's own provider: its headers, its models, no seeded rows.
    const own = config.auth !== undefined;
    const anthropic = config.protocol === "messages";
    const apiUrl = anthropic ? anthropicBaseUrl(config.url) : config.url;
    const headerSecrets = (config.headers ?? []).map((header) => ({ name: header.name, value: input.environment[header.env] ?? "" }));
    const requestHeaders: Record<string, string> | undefined = own ? {
      ...Object.fromEntries(headerSecrets.filter((header) => header.value).map((header) => [header.name, header.value])),
      ...(apiKey && config.auth?.scheme === "bearer" ? { authorization: `Bearer ${apiKey}` } : {}),
      ...(apiKey && config.auth?.scheme === "header" ? { [config.auth.header]: apiKey } : {}),
    } : undefined;
    // Its own connection rules: no redirects, and plain HTTP only to the
    // addresses it was allowed (provider-transport.ts).
    const transport = own ? providerFetch(apiUrl, config.insecureHttp ? "private" : "loopback") : fetch;
    const ownerOptions = (config.ownerModels ?? []).map(ownerModelOption);
    const ownerFacts = new Map((config.ownerModels ?? []).map((model) => [model.id, model]));
    /** Output caps the provider's own model list gives (an Anthropic-compatible
     * list says `max_tokens`), and the ones it stated when it refused a longer
     * answer (kept, so they hold after a restart). The owner's fact wins over
     * both, and what the provider stated wins over its list. */
    const listedOutput = new Map<string, number>();
    const learnedOutput = new Map((config.observedModels ?? []).map((fact) => [fact.id, fact.maxOutputTokens]));
    const outputLimit = (model: string) => ownerFacts.get(model)?.maxOutputTokens ?? learnedOutput.get(model) ?? listedOutput.get(model);
    const outputCaps = {
      owner: (model: string) => ownerFacts.get(model)?.maxOutputTokens,
      learned: (model: string, limit: number) => {
        learnedOutput.set(model, limit);
        input.observeModelFact?.(model, { maxOutputTokens: limit, address: config.url });
      },
    };
    const seeded = own ? { default: ownerOptions[0]?.id ?? "", options: ownerOptions } : seededModels(config);
    let catalog: ModelCatalog = withCatalogVendor(config.managedModels
      ? { default: config.managedModels[0], options: config.managedModels.map(id => ({ id, label: id })) }
      : config.model
      ? {
          default: config.model,
          options: seeded.options.some((model) => model.id === config.model)
            ? seeded.options
            : [{ id: config.model, label: config.model, custom: true }, ...seeded.options],
        }
      : seeded, vendor);

    const fetchModels = async () => {
      // Bedrock's native model discovery requires separate control-plane permissions.
      // Only list the model/profile the owner explicitly configured.
      if (config.catalog === "bedrock") return;
      if (config.managedModels) return;
      if (own ? config.listModels === false : !apiKey) return;
      try {
        const response = await transport(anthropic ? `${apiUrl}/v1/models?limit=1000` : `${config.url}/models`, {
          headers: own ? { ...requestHeaders, ...(anthropic ? { "anthropic-version": ANTHROPIC_VERSION } : {}) } : { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(8_000),
          // The instance's key and headers go to its own address only.
          ...(own ? { redirect: "error" as const } : {}),
        });
        if (!response.ok) return;
        type Row = { id?: unknown; name?: unknown; display_name?: unknown; created?: unknown; max_tokens?: unknown };
        const json = await response.json() as { data?: Row[] } | Row[];
        let rows = Array.isArray(json) ? json : Array.isArray(json.data) ? json.data : [];
        // OpenAI lists its catalog unordered and mixed with non-chat models:
        // keep chat models, newest first.
        if (config.catalog === "openai") {
          rows = rows
            .filter((row) => typeof row.id === "string" && isOpenAIChatModel(row.id))
            .sort((a, b) => (typeof b.created === "number" ? b.created : 0) - (typeof a.created === "number" ? a.created : 0));
        }
        const seen = new Set<string>();
        const options: ModelCatalog["options"] = [];
        for (const row of rows) {
          const id = typeof row.id === "string" ? row.id : "";
          if (!id || seen.has(id)) continue;
          seen.add(id);
          if (anthropic && typeof row.max_tokens === "number" && Number.isSafeInteger(row.max_tokens) && row.max_tokens > 0) listedOutput.set(id, row.max_tokens);
          const name = typeof row.name === "string" && row.name.trim() ? row.name : typeof row.display_name === "string" && row.display_name.trim() ? row.display_name : id;
          // The owner's facts about a listed model are kept.
          const described = ownerFacts.get(id);
          options.push({
            ...(described ? ownerModelOption(described) : {}),
            id,
            label: name,
            // A provider's own catalog is its official list, not a custom model.
            ...(config.catalog === "openai" ? {} : { custom: true }),
          });
        }
        // A model the owner described that the list left out is still served.
        for (const option of ownerOptions) if (!seen.has(option.id)) options.push(option);
        if (!options.length) return;
        if (config.model && !options.some((model) => model.id === config.model)) {
          options.unshift({ id: config.model, label: config.model, custom: true });
        }
        catalog = withCatalogVendor({ default: config.model ?? ownerOptions[0]?.id ?? options[0].id, options }, vendor);
      } catch {
        // Catalog refresh is opportunistic; keep the seeded options.
      }
    };
    if (apiKey || (own && config.listModels !== false)) void fetchModels();

    return createOpenAIChatRuntime({
      input,
      driverKind: DRIVER_KIND,
      apiKey: config.catalog === "bedrock" && (!config.model || awsRegion) ? "" : apiKey,
      ...(awsRegion && config.model ? { keyless: true, headers: {} } : {}),
      apiUrl,
      ...(awsRegion ? { fetch: bedrockFetch(awsSignedFetch({ region: awsRegion, service: "bedrock" }, awsSignIn(awsRegion, config.awsProfile))) }
        : config.catalog === "bedrock" ? { fetch: bedrockConverseFetch } : anthropic ? { fetch: anthropicMessagesFetch(transport, outputCaps) } : own ? { fetch: transport } : {}),
      ...(own ? {
        headers: requestHeaders,
        keyless: true,
        secrets: headerSecrets.map((header) => header.value),
        toolsFor: (model: string) => ownerFacts.get(model)?.tools !== false,
        imageInput: (model: string) => ownerFacts.get(model)?.images !== false,
      } : {}),
      tools: config.tools,
      // Screenshots and attachments travel only where images may (HTTPS, or HTTP on this computer).
      computerUse: !own || imageTransportAllowed(apiUrl),
      models: () => catalog,
      refreshModels: fetchModels,
      requestBody: (model, messages, stream) => ({
        model,
        messages,
        stream,
        stream_options: stream ? { include_usage: true } : undefined,
        // The Messages API needs an output limit on every request.
        ...(anthropic ? { max_tokens: anthropicMaxTokens(outputLimit(model), stream) } : {}),
        ...(config.provider && isOpenRouterUrl(config.url)
          ? { provider: { order: [config.provider], allow_fallbacks: false } }
          : {}),
      }),
      httpErrorLabel: "upstream",
      missingKeyError: missingKey,
      unavailableReason: missingKey,
      timeoutMs: idleTimeoutMs(),
      reasoning: true,
      billing: "metered",
      includeUsageInCompleted: true,
      nativeLog: {
        source: "openai-compat.chat.completions",
        // Tool names are the answer to "did the harness send them?" — the
        // LiteLLM/proxy hop after this point is what drops tools silently,
        // and until now the tee held no record either side could compare.
        outgoing: (_turn, messages, model, tools) => ({
          model,
          messageCount: messages.length,
          tools: tools.map(tool => tool.function.name),
        }),
        incoming: ({ text, reasoning, usage }) => ({
          textLength: text.length,
          reasoningLength: reasoning.length,
          usage,
        }),
      },
    });
  },
};
