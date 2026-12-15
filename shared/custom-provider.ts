// The owner's own providers ("Add provider" in Settings, Engines): an
// OpenAI-compatible API, an Anthropic-compatible API, or their own CLI agent
// that speaks ACP. Each is its own instance with its own name, icon, address
// or command, secrets and models. The browser and the server read the same
// rules from here: which addresses are allowed, which header names, and what
// a model the owner describes may say about itself.
import { z } from "zod";
import { PROVIDER_ICON_PRESETS } from "./provider-icon.ts";

/** Named by the protocol each speaks, never by a vendor: `chat-completions`
 * (the OpenAI-compatible chat completions API), `messages` (the
 * Anthropic-compatible Messages API) and `acp` (the Agent Client Protocol). */
export const CUSTOM_PROVIDER_KINDS = ["chat-completions", "messages", "acp"] as const;
export type CustomProviderKind = (typeof CUSTOM_PROVIDER_KINDS)[number];
export type CustomApiKind = Exclude<CustomProviderKind, "acp">;

// ── addresses ────────────────────────────────────────────────────────────

/** Where an address points: `https` anywhere; plain HTTP only to this
 * computer or a private network the owner runs (the LAN, a Tailscale
 * tailnet), never to a public host.
 *
 * Plain HTTP to this computer (a loopback address, or a `localhost` name)
 * never leaves the machine, so it needs no warning. Plain HTTP to the LAN
 * or a tailnet does: the owner confirms that the key and every message
 * travel unencrypted on their network. Any other name is only as private as
 * the addresses it resolves to, which the server checks when the provider
 * is saved and again on every connection; the browser cannot, so for a name
 * it asks for the confirmation unless the name is `localhost`.
 *
 * - `insecure`: the address uses plain HTTP.
 * - `needsConsent`: what the browser can tell from the text alone, that
 *   the warning applies (the server's check of the resolved addresses is
 *   the one that counts).
 */
export type ProviderUrlCheck =
  | { ok: true; url: string; insecure: boolean; needsConsent: boolean }
  | { ok: false; error: "invalid" | "credentials" | "scheme" | "public-http" };

/** Where one IP address leads: this computer, a private network, or the
 * internet. */
export type AddressScope = "loopback" | "private" | "public";

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function ipv4Scope(address: string): AddressScope | null {
  const match = IPV4.exec(address);
  if (!match) return null;
  const [a, b, c, d] = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if ([a, b, c, d].some((part) => part > 255)) return null;
  if (a === 127) return "loopback";
  return a === 10 // RFC 1918
    || (a === 172 && b >= 16 && b <= 31) // RFC 1918
    || (a === 192 && b === 168) // RFC 1918
    || (a === 169 && b === 254) // link-local
    || (a === 100 && b >= 64 && b <= 127) // RFC 6598, Tailscale's tailnet addresses
    ? "private" : "public";
}

/** An IPv6 address as its eight 16-bit groups, or null. */
function ipv6Groups(address: string): number[] | null {
  if (!/^[0-9a-f:.]+$/.test(address) || (address.match(/::/g)?.length ?? 0) > 1) return null;
  let text = address;
  const tail: number[] = [];
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const parts = dotted[2]!.split(".").map(Number);
    if (parts.some((part) => part > 255)) return null;
    tail.push((parts[0]! << 8) | parts[1]!, (parts[2]! << 8) | parts[3]!);
    text = dotted[1]!.endsWith("::") ? dotted[1]! : dotted[1]!.slice(0, -1);
  }
  const [head, rest] = text.includes("::") ? text.split("::") as [string, string] : [text, null];
  const group = (part: string) => (part === "" ? [] : part.split(":"));
  const before = group(head), after = rest === null ? [] : group(rest);
  if ([...before, ...after].some((part) => !/^[0-9a-f]{1,4}$/.test(part))) return null;
  const missing = 8 - tail.length - before.length - after.length;
  if (rest === null ? missing !== 0 : missing < 1) return null;
  return [...before.map((part) => parseInt(part, 16)), ...Array<number>(rest === null ? 0 : missing).fill(0), ...after.map((part) => parseInt(part, 16)), ...tail];
}

function ipv6Scope(address: string): AddressScope | null {
  if (!address.includes(":")) return null;
  const groups = ipv6Groups(address);
  if (!groups) return null;
  if (groups.slice(0, 7).every((part) => part === 0) && groups[7] === 1) return "loopback";
  // An IPv4 address written as IPv6 (::ffff:10.0.0.1) leads where the IPv4 one does.
  if (groups.slice(0, 5).every((part) => part === 0) && groups[5] === 0xffff) {
    return ipv4Scope(`${groups[6]! >> 8}.${groups[6]! & 255}.${groups[7]! >> 8}.${groups[7]! & 255}`);
  }
  // Unique local (fc00::/7, Tailscale's fd7a:115c:a1e0::/48 among them) and link-local (fe80::/10).
  return (groups[0]! & 0xfe00) === 0xfc00 || (groups[0]! & 0xffc0) === 0xfe80 ? "private" : "public";
}

/** The scope of an IP address (`10.0.0.1`, `::1`, `[::1]`), or null for
 * anything that is not one. */
export function addressScope(address: string): AddressScope | null {
  const bare = address.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return ipv4Scope(bare) ?? ipv6Scope(bare);
}

/** `localhost` and its subdomains always name this computer (RFC 6761). */
export function isLocalhostName(hostname: string): boolean {
  return /(?:^|\.)localhost$/.test(hostname.toLowerCase().replace(/\.$/, ""));
}

/** Check a base URL the owner typed. A trailing slash is dropped. */
export function checkProviderUrl(raw: string): ProviderUrlCheck {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: "invalid" };
  }
  if (url.username || url.password || url.search || url.hash) return { ok: false, error: "credentials" };
  const href = url.href.replace(/\/+$/, "");
  if (url.protocol === "https:") return { ok: true, url: href, insecure: false, needsConsent: false };
  if (url.protocol !== "http:") return { ok: false, error: "scheme" };
  const scope = addressScope(url.hostname);
  if (scope === "public") return { ok: false, error: "public-http" };
  const local = scope === "loopback" || (scope === null && isLocalhostName(url.hostname));
  return { ok: true, url: href, insecure: true, needsConsent: !local };
}

// ── headers ──────────────────────────────────────────────────────────────

/** An HTTP header name (RFC 9110 token). */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,64}$/;
/** Headers the transport owns; a provider setting never replaces them. */
const RESERVED_HEADERS = new Set(["host", "content-length", "content-type", "connection", "transfer-encoding", "keep-alive", "upgrade",
  "te", "trailer", "proxy-authorization", "proxy-connection", "cookie", "anthropic-version", "accept-encoding"]);

export function headerNameError(name: string): "invalid" | "reserved" | null {
  if (!HEADER_NAME.test(name)) return "invalid";
  return RESERVED_HEADERS.has(name.toLowerCase()) ? "reserved" : null;
}

const headerName = z.string().trim().refine((name) => headerNameError(name) === null, { message: "Use a header name of letters, digits and dashes that the connection does not set itself." });
/** Any control character: a line break, a tab, a NUL. */
const CONTROL = /\p{Cc}/u;
/** A header value: one line, never a control character. */
const headerValue = z.string().max(4096).refine((value) => !CONTROL.test(value), { message: "A header value is one line of text." });

/** How the key reaches the provider: `Authorization: Bearer <key>` (the
 * default), the key as the whole value of a header the provider names
 * (`api-key`, `x-api-key`), or no key at all. */
export const providerAuthSchema = z.discriminatedUnion("scheme", [
  z.object({ scheme: z.literal("bearer") }).strict(),
  z.object({ scheme: z.literal("header"), header: headerName }).strict(),
  z.object({ scheme: z.literal("none") }).strict(),
]);
export type ProviderAuth = z.infer<typeof providerAuthSchema>;

// ── models ───────────────────────────────────────────────────────────────

const modelId = z.string().trim().min(1).max(256).regex(/^[^\r\n\t]+$/);
const usdPerMTok = z.number().finite().min(0).max(100_000);

/** One model the owner describes. Every fact is optional and, when given,
 * is the owner's (source `owner`). */
export const ownerModelSchema = z.object({
  id: modelId,
  contextWindow: z.number().int().min(1).max(100_000_000).optional(),
  /** The most tokens one answer may have (the model's output cap). An
   * Anthropic-compatible request must name a limit, and uses this one. */
  maxOutputTokens: z.number().int().min(1).max(10_000_000).optional(),
  tools: z.boolean().optional(),
  images: z.boolean().optional(),
  /** US dollars per million tokens, as the provider bills them. */
  price: z.object({ input: usdPerMTok, output: usdPerMTok }).strict().optional(),
}).strict();
export type OwnerModel = z.infer<typeof ownerModelSchema>;

/** A fact a provider stated about one of its models while Hattera used
 * it (source `observed`): today the model's output cap, which the provider
 * named when it refused a longer one. The owner's own fact wins over it. */
export const observedModelSchema = z.object({
  id: modelId,
  maxOutputTokens: z.number().int().min(1).max(10_000_000),
  observedAt: z.number().int().min(0),
}).strict();
export type ObservedModel = z.infer<typeof observedModelSchema>;

const MAX_MODELS = 200;
const ownerModels = z.array(ownerModelSchema).max(MAX_MODELS)
  .refine((models) => new Set(models.map((model) => model.id)).size === models.length, { message: "Each model ID appears once." });

// ── create and edit ──────────────────────────────────────────────────────

const displayName = z.string().trim().min(1).max(80).refine((value) => !/[\p{Cc}\p{Cf}]/u.test(value), { message: "Use a one-line name." });
const icon = z.object({ kind: z.literal("preset"), preset: z.enum(PROVIDER_ICON_PRESETS) }).strict().nullable();
/** A secret. On an edit, absent keeps the stored one. */
const secret = z.string().max(8192).refine((value) => !/[\r\n]/.test(value), { message: "A key is one line." });

export const apiProviderInputSchema = z.object({
  kind: z.enum(["chat-completions", "messages"]),
  displayName,
  icon: icon.optional(),
  url: z.string().trim().min(1).max(2048),
  /** The owner saw that plain HTTP sends the key and the conversation
   * unencrypted over their network. Needed for an `http:` address. */
  allowInsecureHttp: z.boolean().optional(),
  /** Absent on an edit keeps the stored key; "" removes it. */
  key: secret.optional(),
  auth: providerAuthSchema,
  /** A header with no value on an edit keeps its stored value. */
  headers: z.array(z.object({ name: headerName, value: headerValue.optional() }).strict()).max(20)
    .refine((headers) => new Set(headers.map((header) => header.name.toLowerCase())).size === headers.length, { message: "Each header appears once." }),
  /** Ask the provider for its model list as well as the owner's models. */
  listModels: z.boolean(),
  models: ownerModels,
}).strict().superRefine((input, context) => {
  if (input.auth.scheme === "header" && input.headers.some((header) => header.name.toLowerCase() === (input.auth as { header: string }).header.toLowerCase())) {
    context.addIssue({ code: "custom", path: ["headers"], message: "The key's header is set by the key itself." });
  }
  if (!input.listModels && !input.models.length) context.addIssue({ code: "custom", path: ["models"], message: "Enter at least one model, or fetch the provider's list." });
});
export type ApiProviderInput = z.infer<typeof apiProviderInputSchema>;

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/, { message: "Use an environment variable name of letters, digits and underscores." });
const argument = z.string().max(4096).refine((value) => !CONTROL.test(value), { message: "An argument is one line." });

export const acpProviderInputSchema = z.object({
  kind: z.literal("acp"),
  displayName,
  icon: icon.optional(),
  /** The executable: a name on PATH or a full path. Never a shell line. */
  command: z.string().trim().min(1).max(1024).refine((value) => !CONTROL.test(value)),
  args: z.array(argument).max(64),
  /** Where the agent runs: in the conversation's folder (the default), or
   * always in one folder the owner names. */
  cwd: z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("thread") }).strict(),
    z.object({ mode: z.literal("fixed"), path: z.string().trim().min(1).max(1024) }).strict(),
  ]),
  /** Environment for the agent, every value write-only. A variable with no
   * value on an edit keeps its stored value. */
  env: z.array(z.object({ name: envName, value: z.string().max(8192).optional() }).strict()).max(40)
    .refine((env) => new Set(env.map((entry) => entry.name)).size === env.length, { message: "Each variable appears once." }),
  /** How to ask the agent its version, run on its own: never the agent's
   * command line with `--version` added. Absent: no version is asked. */
  version: z.object({ command: z.string().trim().min(1).max(1024).refine((value) => !CONTROL.test(value)), args: z.array(argument).max(16) }).strict().optional(),
}).strict();
export type AcpProviderInput = z.infer<typeof acpProviderInputSchema>;

export const customProviderInputSchema = z.union([apiProviderInputSchema, acpProviderInputSchema]);
export type CustomProviderInput = z.infer<typeof customProviderInputSchema>;

/** What a saved provider shows back for editing: every setting, and for
 * each secret only whether one is stored. */
export type CustomProviderSettings =
  | (Omit<ApiProviderInput, "key" | "headers"> & { hasKey: boolean; headers: Array<{ name: string; stored: boolean }>; insecure: boolean;
    /** Output caps learned from the provider, shown beside the models. */
    learned?: ObservedModel[] })
  | (Omit<AcpProviderInput, "env"> & { env: Array<{ name: string; stored: boolean }> });

/** POST /api/custom-providers/test: what a check found. */
export type CustomProviderTestResult =
  | { ok: true; kind: CustomApiKind; models: string[]; insecure: boolean }
  | { ok: true; kind: "acp"; agent: { name: string | null; version: string | null }; protocolVersion: number | null; authMethods: string[] }
  | { ok: false; error: string; status?: number };
