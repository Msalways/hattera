// An Anthropic-compatible API (Anthropic's own, or a gateway that speaks its
// Messages API) as a transport under the chat/tool runtime, the way
// bedrock-converse.ts carries Bedrock. The runtime keeps owning the tool
// loop: every tool call is Hattera's, so the permission check, approval cards
// and cancellation apply exactly as on an OpenAI-compatible provider. This
// file only translates one request and its answer: a streamed answer
// (server-sent events) becomes the chat-completions stream the runtime reads,
// so text and tool calls reach the conversation as they are written.
import type { OpenAIChatMessage } from "./openai-chat.ts";

/** The Messages API version every request names. */
export const ANTHROPIC_VERSION = "2023-06-01";

/** The Messages API requires an output limit on every request. Where the
 * model's own limit is known (the owner's fact, or the provider's model
 * list) a streamed request may use all of it; where it is not, a streamed
 * request asks for room enough for a long answer and a request that waits
 * for the whole answer at once stays short enough to finish within an HTTP
 * request's lifetime. */
export const STREAMED_OUTPUT_TOKENS = 64_000;
export const WHOLE_OUTPUT_TOKENS = 16_000;

/** The output limit for one request: `modelLimit` is the model's own
 * output cap, when anyone said. */
export function anthropicMaxTokens(modelLimit: number | undefined, stream: boolean): number {
  if (stream) return modelLimit ?? STREAMED_OUTPUT_TOKENS;
  return Math.min(modelLimit ?? WHOLE_OUTPUT_TOKENS, WHOLE_OUTPUT_TOKENS);
}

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

/** The bot's own opening message, as a system block. Only text can open a
 * thread: a tool call always follows the person's message. */
function openingBlock(content: Block[]): Block {
  if (content.some((block) => block.type !== "text")) throw new Error("A conversation can only open with the bot's text, never a tool call.");
  const text = content.map((block) => String(block.text)).join("\n\n");
  return { type: "text", text: `You opened this conversation with the message below, before the person wrote anything. Their messages follow it.\n\n<your_opening_message>\n${text}\n</your_opening_message>` };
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
  // The API takes a conversation that opens with the person. A thread can
  // open with the bot's own message (a greeting, a scheduled check-in) that
  // nobody asked for. That message is context the bot wrote, not words of
  // the person's: it belongs with the instructions, in the bot's own name,
  // and never as an invented user turn. Its text is the same on every
  // request, so the cached prefix stays the same.
  if (messages[0]?.role === "assistant") system.push(openingBlock(messages.shift()!.content));
  const stream = body.stream === true;
  return {
    model: body.model,
    max_tokens: typeof body.max_tokens === "number" ? body.max_tokens : anthropicMaxTokens(undefined, stream),
    messages,
    ...(stream ? { stream: true } : {}),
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

interface MessagesUsage { input_tokens?: number | null; output_tokens?: number | null; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }

interface MessagesAnswer {
  model?: string;
  content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: unknown }>;
  stop_reason?: string | null;
  usage?: MessagesUsage;
  error?: { message?: string };
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0);

/** Why a Messages API answer stopped, as a chat completion says it. */
function finishReason(stopReason: string | null | undefined): string {
  return stopReason === "tool_use" ? "tool_calls" : stopReason === "max_tokens" ? "length" : stopReason === "refusal" ? "content_filter" : "stop";
}

/** Messages API usage as chat-completions usage: every input token the
 * request was billed for, cache reads and writes included. */
function chatUsage(usage: MessagesUsage): Record<string, unknown> {
  const cached = count(usage.cache_read_input_tokens);
  return {
    prompt_tokens: count(usage.input_tokens) + cached + count(usage.cache_creation_input_tokens),
    completion_tokens: count(usage.output_tokens),
    ...(cached ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  };
}

/** A Messages API answer as a chat-completions one. */
export function chatCompletionFromMessages(answer: MessagesAnswer): Record<string, unknown> {
  if (!Array.isArray(answer.content)) throw new Error("The Anthropic-compatible API returned no message content.");
  const calls = answer.content.filter((block) => block.type === "tool_use").map((block) => ({
    id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
  }));
  const text = answer.content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
  return {
    ...(answer.model ? { model: answer.model } : {}),
    choices: [{
      index: 0,
      message: { role: "assistant", content: text, ...(calls.length ? { tool_calls: calls } : {}) },
      finish_reason: finishReason(answer.stop_reason),
    }],
    ...(answer.usage ? { usage: chatUsage(answer.usage) } : {}),
  };
}

const record = (value: unknown): Record<string, any> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, any> : undefined;

/** One Messages API stream event as the chat-completions stream lines it
 * becomes. Holds what spans events: the model, the input usage from
 * `message_start`, and which content block is which tool call. */
export class MessagesStreamTranslator {
  private model = "";
  private usage: MessagesUsage = {};
  /** Content block index → tool-call index, for tool_use blocks. */
  private tools = new Map<number, { index: number; whole: boolean }>();
  private done = false;

  private chunk(delta: Record<string, unknown>, finish?: string, usage?: Record<string, unknown>): string {
    const choice = { index: 0, delta, ...(finish ? { finish_reason: finish } : {}) };
    return `data: ${JSON.stringify({ ...(this.model ? { model: this.model } : {}), choices: [choice], ...(usage ? { usage } : {}) })}\n\n`;
  }

  /** The lines for one event (its `data` already parsed). */
  event(data: unknown): string {
    const event = record(data);
    if (!event || this.done) return "";
    switch (event.type) {
      case "message_start": {
        const message = record(event.message) ?? {};
        if (typeof message.model === "string") this.model = message.model;
        this.usage = { ...record(message.usage) };
        return this.chunk({ role: "assistant", content: "" });
      }
      case "content_block_start": {
        const block = record(event.content_block) ?? {};
        const at = Number(event.index);
        if (block.type === "text") return typeof block.text === "string" && block.text ? this.chunk({ content: block.text }) : "";
        if (block.type !== "tool_use") return ""; // thinking and any block Hattera did not ask for
        // A gateway may send the whole input here instead of as deltas.
        const input = record(block.input);
        const whole = Boolean(input && Object.keys(input).length);
        const index = this.tools.size;
        this.tools.set(at, { index, whole });
        return this.chunk({ tool_calls: [{ index, id: block.id, type: "function", function: { name: block.name, arguments: whole ? JSON.stringify(input) : "" } }] });
      }
      case "content_block_delta": {
        const delta = record(event.delta) ?? {};
        if (delta.type === "text_delta") return typeof delta.text === "string" && delta.text ? this.chunk({ content: delta.text }) : "";
        if (delta.type !== "input_json_delta") return ""; // thinking, signatures, citations
        const tool = this.tools.get(Number(event.index));
        if (!tool || tool.whole || typeof delta.partial_json !== "string" || !delta.partial_json) return "";
        return this.chunk({ tool_calls: [{ index: tool.index, function: { arguments: delta.partial_json } }] });
      }
      case "message_delta": {
        // Counts here are cumulative: they replace what message_start said.
        for (const [key, value] of Object.entries(record(event.usage) ?? {})) if (typeof value === "number") (this.usage as Record<string, number>)[key] = value;
        const stop = record(event.delta)?.stop_reason;
        return this.chunk({}, finishReason(typeof stop === "string" ? stop : null), chatUsage(this.usage));
      }
      case "message_stop":
        this.done = true;
        return "data: [DONE]\n\n";
      case "error": {
        const message = typeof record(event.error)?.message === "string" ? record(event.error)!.message : "The Anthropic-compatible API failed while answering.";
        return `data: ${JSON.stringify({ error: { message } })}\n\n`;
      }
      default:
        return ""; // ping, and event types added later
    }
  }
}

/** The longest one stream event may be (the runtime's own frame limit). */
const MAX_EVENT_CHARS = 2_000_000;

/** A Messages API event stream as a chat-completions one. Events are
 * separated by a blank line; only their `data` lines matter, since every
 * payload names its own type. */
export function chatStreamFromMessages(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const translator = new MessagesStreamTranslator();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const translate = (block: string, atEof: boolean): string => {
    const data = block.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).replace(/^ /, "")).join("\n");
    if (!data) return "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      // A whole event that is not JSON is passed on as it came, for the
      // runtime to refuse as a malformed frame; a tail cut off when the
      // connection closed is an unfinished event, not a bad one.
      return atEof ? "" : `data: ${data.replace(/\r?\n/g, " ")}\n\n`;
    }
    return translator.event(parsed);
  };
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(part, controller) {
      buffer += decoder.decode(part, { stream: true });
      if (buffer.length > MAX_EVENT_CHARS) throw new Error("The Anthropic-compatible API sent a stream event over the size limit.");
      let end: RegExpExecArray | null;
      while ((end = /\r?\n\r?\n/.exec(buffer))) {
        const out = translate(buffer.slice(0, end.index), false);
        buffer = buffer.slice(end.index + end[0].length);
        if (out) controller.enqueue(encoder.encode(out));
      }
    },
    flush(controller) {
      buffer += decoder.decode();
      // The last event may close the connection without its blank line.
      const out = translate(buffer, true);
      if (out) controller.enqueue(encoder.encode(out));
    },
  }));
}

const KEPT_HEADERS = (key: string) => key.startsWith("x-ratelimit-") || key.startsWith("anthropic-ratelimit-") || key === "retry-after";

/** What a refusal of the output limit says about the model's own cap.
 * `limit`: the cap the provider stated. `unstated`: the provider refused
 * the limit without stating one. null: the refusal is about something
 * else. A number is taken only where the sentence ties it to the limit,
 * and only when it is below what was asked: nothing is guessed. */
export function refusedOutputLimit(message: string, requested: number): { limit: number } | "unstated" | null {
  const text = message.replace(/(\d),(?=\d{3}\b)/g, "$1");
  if (!/max_tokens|max[ _-]?output[ _-]?tokens|maximum (?:allowed )?(?:number of )?output tokens|output tokens/i.test(text)) return null;
  if (!/exceed|greater than|too (?:large|high|many)|maximum|at most|less than or equal|<=|>|limit|allowed/i.test(text)) return null;
  const stated = [
    // Anthropic's own wording: "max_tokens: 64000 > 8192, which is the maximum allowed ..."
    /max_tokens\b\D{0,4}(\d+)\s*>\s*(\d+)/i,
  ];
  for (const pattern of stated) {
    const match = pattern.exec(text);
    if (match && Number(match[1]) === requested) return usable(Number(match[2]), requested);
  }
  const bounded = [
    /(?:max_tokens|output tokens)\b[^.;]{0,80}?(?:less than or equal to|at most|no more than|up to|<=)\s*[`'"]?(\d+)/i,
    /(?:maximum|max)(?: allowed)?(?: number of)? (?:output tokens|max_tokens)(?: for [^.;,]{1,80})? (?:is|of|=|:)\s*[`'"]?(\d+)/i,
    /(?:max_tokens|output tokens)\b[^.;]{0,80}?(?:exceeds?|greater than)[^.;]{0,40}?(?:limit|maximum)(?: of| is|:)?\s*[`'"]?(\d+)/i,
  ];
  for (const pattern of bounded) {
    const match = pattern.exec(text);
    if (match) return usable(Number(match[1]), requested);
  }
  return "unstated";
}

const usable = (limit: number, requested: number) => (Number.isSafeInteger(limit) && limit > 0 && limit < requested ? { limit } : "unstated" as const);

/** How a transport learns a model's output cap from the provider. */
export interface OutputCapFacts {
  /** The owner's own limit for the model, which nothing learned replaces. */
  owner(model: string): number | undefined;
  /** The provider stated the model's cap: keep it as an observed fact. */
  learned(model: string, limit: number): void;
}

/** The answer the runtime sees for a refusal: the provider's own words,
 * then what to do about it. */
function limitError(status: number, headers: Headers, words: string, advice: string): Response {
  return Response.json({ error: { message: `${advice} The provider said: ${words.slice(0, 300)}` } }, { status, headers });
}

/** The runtime's `fetch` for an Anthropic-compatible instance: one
 * chat-completions request becomes one Messages API request to the same
 * base address, with the instance's own headers, sent through `transport`
 * (the instance's own connection rules). Redirects never carry them
 * anywhere else.
 *
 * The API needs an output limit on every request, and a model may allow
 * less than the one sent when nobody said its cap. When the provider
 * refuses the limit and states the model's cap, the cap is kept as an
 * observed fact (`caps.learned`) and the same request is sent once more
 * with it. An owner's own limit is never replaced: a refusal of it, and a
 * refusal that states no cap, fail with what to set instead. */
export function anthropicMessagesFetch(transport: typeof fetch = fetch, caps?: OutputCapFacts): typeof fetch {
  return async (address, options) => {
    const target = new URL(String(address).replace(/\/chat\/completions$/, "/v1/messages"));
    const messagesBody = anthropicMessagesBody(JSON.parse(String(options?.body)));
    const headers = new Headers(options?.headers);
    headers.set("anthropic-version", ANTHROPIC_VERSION);
    headers.set("content-type", "application/json");
    const send = (body: Record<string, unknown>) => transport(target, {
      method: "POST", headers, body: JSON.stringify(body), redirect: "error",
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    let response = await send(messagesBody);
    let retried = false;
    for (;;) {
      const kept = new Headers();
      for (const [key, value] of response.headers) if (KEPT_HEADERS(key)) kept.set(key, value);
      if (response.ok && response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
        kept.set("content-type", "text/event-stream");
        return new Response(chatStreamFromMessages(response.body), { headers: kept });
      }
      const text = await response.text();
      let json: MessagesAnswer;
      try {
        json = JSON.parse(text) as MessagesAnswer;
      } catch {
        if (!response.ok) return Response.json({ error: { message: text.slice(0, 500) || response.statusText } }, { status: response.status, headers: kept });
        throw new Error("The Anthropic-compatible API answered with something other than JSON.");
      }
      if (response.ok) return Response.json(chatCompletionFromMessages(json), { headers: kept });
      const message = typeof json.error?.message === "string" ? json.error.message : "The Anthropic-compatible API rejected the request.";
      const model = String(messagesBody.model);
      const requested = Number(messagesBody.max_tokens);
      const refusal = response.status === 400 || response.status === 422 ? refusedOutputLimit(message, requested) : null;
      if (!refusal || retried) return Response.json({ error: { message } }, { status: response.status, headers: kept });
      const owner = caps?.owner(model);
      if (owner !== undefined) {
        return limitError(response.status, kept, message, `The provider refused ${model}'s longest answer of ${owner} tokens${refusal === "unstated" ? "" : `: its limit is ${refusal.limit}`}. Lower "Longest answer" for ${model} in this provider's settings.`);
      }
      if (refusal === "unstated") {
        return limitError(response.status, kept, message, `The provider refused an answer of up to ${requested} tokens from ${model} without saying its limit. Set "Longest answer" for ${model} in this provider's settings.`);
      }
      caps?.learned(model, refusal.limit);
      retried = true;
      response = await send({ ...messagesBody, max_tokens: refusal.limit });
    }
  };
}
