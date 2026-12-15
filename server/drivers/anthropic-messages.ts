// An Anthropic-compatible API (Anthropic's own, or a gateway that speaks its
// Messages API) as a transport under the chat/tool runtime, the way
// bedrock-converse.ts carries Bedrock. The runtime keeps owning the tool
// loop: every tool call is Hattera's, so the permission check, approval cards
// and cancellation apply exactly as on an OpenAI-compatible provider. This
// file only translates one request and its answer.
import type { OpenAIChatMessage } from "./openai-chat.ts";

/** The Messages API version every request names. */
export const ANTHROPIC_VERSION = "2023-06-01";
/** The Messages API requires an output limit; the runtime sends none. */
const MAX_TOKENS = 8192;

/** The base address the owner gave, as Anthropic's clients take it: the
 * host and any gateway prefix, without the trailing `/v1`. */
export function anthropicBaseUrl(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/v1$/, "");
}

type Block = Record<string, unknown>;

function blocks(value: OpenAIChatMessage["content"]): Block[] {
  if (typeof value === "string") return value ? [{ type: "text", text: value }] : [];
  return (value ?? []).flatMap((part): Block[] => {
    if (part.type === "text") return part.text ? [{ type: "text", text: part.text }] : [];
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(part.image_url.url);
    if (!match) throw new Error("Images for an Anthropic-compatible API must be embedded PNG, JPEG, WebP or GIF data.");
    return [{ type: "image", source: { type: "base64", media_type: match[1], data: match[2] } }];
  });
}

function toolInput(raw: string): unknown {
  try {
    return raw.trim() ? JSON.parse(raw) : {};
  } catch {
    throw new Error("A tool call's arguments were not JSON.");
  }
}

/** A chat-completions request body as a Messages API one. */
export function anthropicMessagesBody(body: Record<string, any>): Record<string, unknown> {
  const system: Block[] = [];
  const messages: Array<{ role: "user" | "assistant"; content: Block[] }> = [];
  for (const message of body.messages as OpenAIChatMessage[]) {
    if (message.role === "system") { system.push(...blocks(message.content)); continue; }
    const role = message.role === "assistant" ? "assistant" : "user";
    const parts: Block[] = message.role === "tool"
      ? [{ type: "tool_result", tool_use_id: message.tool_call_id, content: blocks(message.content) }]
      : [...blocks(message.content), ...(message.tool_calls ?? []).map((call) => ({
        type: "tool_use", id: call.id, name: call.function.name, input: toolInput(call.function.arguments),
      }))];
    if (!parts.length) continue;
    const previous = messages.at(-1);
    if (previous?.role === role) previous.content.push(...parts);
    else messages.push({ role, content: parts });
  }
  // The API takes a conversation that opens with the person. A replayed
  // thread can open with the bot's own greeting: say where it starts.
  if (messages[0]?.role === "assistant") messages.unshift({ role: "user", content: [{ type: "text", text: "(The conversation so far follows.)" }] });
  return {
    model: body.model,
    max_tokens: typeof body.max_tokens === "number" ? body.max_tokens : MAX_TOKENS,
    messages,
    ...(system.length ? { system } : {}),
    ...(Array.isArray(body.tools) && body.tools.length ? {
      tools: body.tools.map((tool: any) => ({
        name: tool.function.name,
        ...(tool.function.description ? { description: tool.function.description } : {}),
        input_schema: tool.function.parameters ?? { type: "object", properties: {} },
      })),
    } : {}),
  };
}

interface MessagesAnswer {
  model?: string;
  content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: unknown }>;
  stop_reason?: string | null;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  error?: { message?: string };
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

/** A Messages API answer as a chat-completions one. */
export function chatCompletionFromMessages(answer: MessagesAnswer): Record<string, unknown> {
  if (!Array.isArray(answer.content)) throw new Error("The Anthropic-compatible API returned no message content.");
  const calls = answer.content.filter((block) => block.type === "tool_use").map((block) => ({
    id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
  }));
  const text = answer.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
  const usage = answer.usage;
  const cached = count(usage?.cache_read_input_tokens);
  return {
    ...(answer.model ? { model: answer.model } : {}),
    choices: [{
      index: 0,
      message: { role: "assistant", content: text, ...(calls.length ? { tool_calls: calls } : {}) },
      finish_reason: answer.stop_reason === "tool_use" ? "tool_calls" : answer.stop_reason === "max_tokens" ? "length" : "stop",
    }],
    ...(usage ? { usage: {
      prompt_tokens: count(usage.input_tokens) + cached + count(usage.cache_creation_input_tokens),
      completion_tokens: count(usage.output_tokens),
      ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
    } } : {}),
  };
}

/** The runtime's `fetch` for an Anthropic-compatible instance: one
 * chat-completions request becomes one Messages API request to the same
 * base address, with the instance's own headers. Redirects never carry
 * them anywhere else. */
export const anthropicMessagesFetch: typeof fetch = async (address, options) => {
  const target = new URL(String(address).replace(/\/chat\/completions$/, "/v1/messages"));
  const body = JSON.parse(String(options?.body));
  const headers = new Headers(options?.headers);
  headers.set("anthropic-version", ANTHROPIC_VERSION);
  headers.set("content-type", "application/json");
  const response = await fetch(target, {
    method: "POST", headers, body: JSON.stringify(anthropicMessagesBody(body)), redirect: "error",
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  const kept = new Headers();
  for (const [key, value] of response.headers) if (key.startsWith("x-ratelimit-") || key.startsWith("anthropic-ratelimit-") || key === "retry-after") kept.set(key, value);
  const text = await response.text();
  let json: MessagesAnswer;
  try {
    json = JSON.parse(text) as MessagesAnswer;
  } catch {
    if (!response.ok) return Response.json({ error: { message: text.slice(0, 500) || response.statusText } }, { status: response.status, headers: kept });
    throw new Error("The Anthropic-compatible API answered with something other than JSON.");
  }
  if (!response.ok) {
    const message = typeof json.error?.message === "string" ? json.error.message : "The Anthropic-compatible API rejected the request.";
    return Response.json({ error: { message } }, { status: response.status, headers: kept });
  }
  return Response.json(chatCompletionFromMessages(json), { headers: kept });
};
