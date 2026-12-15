// An Anthropic-compatible provider runs under the chat/tool runtime: the
// gateway here is a fake HTTP server speaking the Messages API, and the tool
// is a real stdio MCP server writing into a temporary folder. The tool runs
// only after Hattera's own permission card is answered.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../config.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { recordEvents } from "../testing/events.ts";
import { anthropicBaseUrl, anthropicMaxTokens, anthropicMessagesBody, anthropicMessagesFetch, refusedOutputLimit, chatCompletionFromMessages, chatStreamFromMessages, STREAMED_OUTPUT_TOKENS, WHOLE_OUTPUT_TOKENS } from "./anthropic-messages.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

const MCP_SCRIPT = `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const [directory] = process.argv.slice(2);
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") reply(request.id, { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } });
  else if (request.method === "tools/list") reply(request.id, { tools: [{ name: "write", description: "Synthetic fixture operation", inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }] });
  else if (request.method === "tools/call") {
    appendFileSync(join(directory, "effects.ndjson"), JSON.stringify(request.params.arguments) + "\\n");
    reply(request.id, { content: [{ type: "text", text: "Stored " + request.params.arguments.value }] });
  } else if (request.id !== undefined && request.method === "ping") reply(request.id, {});
});
`;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("Messages API translation", () => {
  it("takes the base address as Anthropic's clients do", () => {
    expect(anthropicBaseUrl("https://gw.example.test/anthropic/v1/")).toBe("https://gw.example.test/anthropic");
    expect(anthropicBaseUrl("https://gw.example.test")).toBe("https://gw.example.test");
  });

  it("carries system text, tool calls, tool results and images", () => {
    const body = anthropicMessagesBody({
      model: "claude-x",
      messages: [
        { role: "system", content: "Be brief." },
        { role: "assistant", content: "Hello there." },
        { role: "user", content: [{ type: "text", text: "Look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
        { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "audit_write", arguments: '{"value":"x"}' } }] },
        { role: "tool", tool_call_id: "t1", content: "Stored x" },
        { role: "user", content: "Thanks" },
      ],
      tools: [{ type: "function", function: { name: "audit_write", description: "Write", parameters: { type: "object" } } }],
    });
    expect(body).toEqual({
      model: "claude-x",
      max_tokens: WHOLE_OUTPUT_TOKENS,
      // The bot's own opening message is context in its name, never a turn
      // invented for the person.
      system: [{ type: "text", text: "Be brief." }, { type: "text", text: expect.stringMatching(/^You opened this conversation with the message below, before the person wrote anything\.[\s\S]*<your_opening_message>\nHello there\.\n<\/your_opening_message>$/) }],
      messages: [
        { role: "user", content: [{ type: "text", text: "Look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "audit_write", input: { value: "x" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "Stored x" }] }, { type: "text", text: "Thanks" }] },
      ],
      tools: [{ name: "audit_write", description: "Write", input_schema: { type: "object" } }],
    });
  });

  it("folds every opening message of the bot's, and refuses a thread that opens with a tool call", () => {
    const body = anthropicMessagesBody({ model: "m", messages: [{ role: "assistant", content: "Good morning." }, { role: "assistant", content: "Anything today?" }, { role: "user", content: "Yes" }] });
    expect(body.system).toEqual([{ type: "text", text: expect.stringContaining("Good morning.\n\nAnything today?") }]);
    expect(body.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Yes" }] }]);
    expect(() => anthropicMessagesBody({ model: "m", messages: [{ role: "assistant", content: null, tool_calls: [{ id: "t", type: "function", function: { name: "x", arguments: "{}" } }] }] }))
      .toThrow(/only open with the bot's text/);
  });

  it("asks for a streamed answer, and takes its output limit from the model when known", () => {
    expect(anthropicMessagesBody({ model: "m", stream: true, messages: [{ role: "user", content: "Hi" }] })).toMatchObject({ stream: true, max_tokens: STREAMED_OUTPUT_TOKENS });
    expect(anthropicMessagesBody({ model: "m", stream: true, max_tokens: 4096, messages: [{ role: "user", content: "Hi" }] })).toMatchObject({ max_tokens: 4096 });
    expect(anthropicMessagesBody({ model: "m", messages: [{ role: "user", content: "Hi" }] })).not.toHaveProperty("stream");
    expect(anthropicMaxTokens(128_000, true)).toBe(128_000);
    expect(anthropicMaxTokens(128_000, false)).toBe(WHOLE_OUTPUT_TOKENS);
    expect(anthropicMaxTokens(4096, false)).toBe(4096);
    expect(anthropicMaxTokens(undefined, true)).toBe(STREAMED_OUTPUT_TOKENS);
  });

  it("answers as a chat completion with usage", () => {
    expect(chatCompletionFromMessages({
      model: "claude-x",
      content: [{ type: "text", text: "Let me write." }, { type: "tool_use", id: "t1", name: "audit_write", input: { value: "x" } }],
      stop_reason: "tool_use",
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4 },
    })).toEqual({
      model: "claude-x",
      choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "Let me write.",
        tool_calls: [{ id: "t1", type: "function", function: { name: "audit_write", arguments: '{"value":"x"}' } }] } }],
      usage: { prompt_tokens: 14, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } },
    });
  });
});

/** Server-sent events as the Messages API writes them. */
function sse(events: Array<Record<string, unknown>>): string {
  return events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
}

async function translated(text: string, pieces = 7): Promise<Array<Record<string, any> | "[DONE]">> {
  const bytes = new TextEncoder().encode(text);
  const size = Math.ceil(bytes.length / pieces);
  const source = new ReadableStream<Uint8Array>({ start(controller) {
    for (let at = 0; at < bytes.length; at += size) controller.enqueue(bytes.slice(at, at + size));
    controller.close();
  } });
  const out = await new Response(chatStreamFromMessages(source)).text();
  return out.split("\n\n").filter(Boolean).map((frame) => {
    expect(frame.startsWith("data: ")).toBe(true);
    const data = frame.slice(6);
    return data === "[DONE]" ? "[DONE]" : JSON.parse(data);
  });
}

const TOOL_STREAM = [
  { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude-gateway", content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 1, cache_read_input_tokens: 5 } } },
  { type: "ping" },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Private." } },
  { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Let me " } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "write." } },
  { type: "content_block_stop", index: 1 },
  { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_1", name: "audit_write", input: {} } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "" } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"value":' } },
  { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"receipt"}' } },
  { type: "content_block_stop", index: 2 },
  { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } },
  { type: "message_stop" },
];

describe("Messages API streaming", () => {
  it("turns text and tool-call events into chat-completions chunks, in order, with usage", async () => {
    const frames = await translated(sse(TOOL_STREAM));
    expect(frames).toEqual([
      { model: "claude-gateway", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] },
      { model: "claude-gateway", choices: [{ index: 0, delta: { content: "Let me " } }] },
      { model: "claude-gateway", choices: [{ index: 0, delta: { content: "write." } }] },
      { model: "claude-gateway", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "toolu_1", type: "function", function: { name: "audit_write", arguments: "" } }] } }] },
      { model: "claude-gateway", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '{"value":' } }] } }] },
      { model: "claude-gateway", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"receipt"}' } }] } }] },
      { model: "claude-gateway", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 25, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 5 } } },
      "[DONE]",
    ]);
  });

  it("numbers several tool calls by their own order, and takes a whole input sent at the start", async () => {
    const frames = await translated(sse([
      { type: "message_start", message: { model: "m", usage: { input_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "a", name: "one", input: { x: 1 } } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "b", name: "two", input: {} } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
      { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { input_tokens: 3, output_tokens: 2 } },
    ]), 3);
    expect(frames.slice(1, 4)).toEqual([
      { model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "one", arguments: '{"x":1}' } }] } }] },
      { model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "b", type: "function", function: { name: "two", arguments: "" } }] } }] },
      { model: "m", choices: [{ index: 0, delta: { tool_calls: [{ index: 1, function: { arguments: "{}" } }] } }] },
    ]);
    // A cumulative count in message_delta replaces message_start's.
    expect(frames.at(-1)).toEqual({ model: "m", choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
  });

  it("passes a stream error on as an error chunk, and a malformed event as a malformed frame", async () => {
    expect(await translated(sse([{ type: "message_start", message: { model: "m" } }, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }])))
      .toEqual([{ model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "" } }] }, { error: { message: "Overloaded" } }]);
    const source = new Response("event: message_start\ndata: {not json\n\n").body!;
    expect(await new Response(chatStreamFromMessages(source)).text()).toBe("data: {not json\n\n");
  });
});

describe("a refused output limit", () => {
  it("takes the model's cap only where the provider states it, and never guesses", () => {
    expect(refusedOutputLimit("max_tokens: 64000 > 8192, which is the maximum allowed number of output tokens for claude-3-5-haiku", 64000)).toEqual({ limit: 8192 });
    expect(refusedOutputLimit("max_tokens: 64,000 > 4,096, which is the maximum allowed number of output tokens", 64000)).toEqual({ limit: 4096 });
    expect(refusedOutputLimit("max_tokens must be less than or equal to `8192`", 64000)).toEqual({ limit: 8192 });
    expect(refusedOutputLimit("The maximum number of output tokens for this model is 16384.", 64000)).toEqual({ limit: 16384 });
    expect(refusedOutputLimit("max_tokens exceeds the model limit of 32000", 64000)).toEqual({ limit: 32000 });
    // A refusal of the limit with no number, or a number that cannot be the cap.
    expect(refusedOutputLimit("max_tokens is too large for this model", 64000)).toBe("unstated");
    expect(refusedOutputLimit("max_tokens: 64000 > 128000, which is the maximum allowed", 64000)).toBe("unstated");
    expect(refusedOutputLimit("max_tokens must be at most 0", 64000)).toBe("unstated");
    // Not about the output limit at all.
    expect(refusedOutputLimit("prompt is too long: 250000 tokens > 200000 maximum", 64000)).toBeNull();
    expect(refusedOutputLimit("messages: roles must alternate", 64000)).toBeNull();
  });

  const refusal = (message: string) => Response.json({ type: "error", error: { type: "invalid_request_error", message } }, { status: 400 });
  const answer = () => Response.json({ model: "m", stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } });
  const request = { method: "POST", body: JSON.stringify({ model: "m", stream: false, max_tokens: 64000, messages: [{ role: "user", content: "Hi" }] }) };

  it("learns a stated cap and sends the same request once more with it", async () => {
    const sent: any[] = [];
    const learned: Array<[string, number]> = [];
    const transport = (async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return sent.length === 1 ? refusal("max_tokens: 64000 > 8192, which is the maximum allowed number of output tokens for m") : answer();
    }) as typeof fetch;
    const response = await anthropicMessagesFetch(transport, { owner: () => undefined, learned: (model, limit) => learned.push([model, limit]) })("https://gw.test/chat/completions", request);
    expect(response.status).toBe(200);
    expect(sent.map((body) => body.max_tokens)).toEqual([64000, 8192]);
    expect(sent[1]).toEqual({ ...sent[0], max_tokens: 8192 });
    expect(learned).toEqual([["m", 8192]]);
  });

  it("retries only once, never past the owner's own limit, and never without a stated cap", async () => {
    const run = async (message: string, owner?: number) => {
      let calls = 0;
      const learned: number[] = [];
      const transport = (async () => { calls += 1; return refusal(message); }) as typeof fetch;
      const response = await anthropicMessagesFetch(transport, { owner: () => owner, learned: (_model, limit) => learned.push(limit) })("https://gw.test/chat/completions", request);
      return { calls, learned, status: response.status, message: ((await response.json()) as any).error.message as string };
    };
    // The provider refuses the learned cap too: its answer stands, no loop.
    expect(await run("max_tokens: 64000 > 8192, which is the maximum allowed")).toMatchObject({ calls: 2, learned: [8192], status: 400 });
    const unstated = await run("max_tokens is too large for this model");
    expect(unstated).toMatchObject({ calls: 1, learned: [], status: 400 });
    expect(unstated.message).toMatch(/without saying its limit\. Set "Longest answer" for m in this provider's settings\. The provider said: max_tokens is too large/);
    const owned = await run("max_tokens: 64000 > 8192, which is the maximum allowed", 64000);
    expect(owned).toMatchObject({ calls: 1, learned: [], status: 400 });
    expect(owned.message).toMatch(/its limit is 8192\. Lower "Longest answer" for m/);
    // Any other refusal passes through as it came.
    expect(await run("messages: roles must alternate")).toEqual({ calls: 1, learned: [], status: 400, message: "messages: roles must alternate" });
  });
});

describe("a turn through a fake Anthropic-compatible gateway", () => {
  it("lists the gateway's models, streams each round, and runs a tool only after Hattera's permission card", async () => {
    ensureDirs();
    const directory = mkdtempSync(join(tmpdir(), "omb-anthropic-gateway-"));
    const seen: Array<{ url: string; headers: IncomingHttpHeaders; body: any }> = [];
    const server = createServer(async (request, response) => {
      let data = "";
      for await (const part of request) data += part.toString();
      seen.push({ url: request.url ?? "", headers: request.headers, body: data ? JSON.parse(data) : null });
      response.setHeader("content-type", "application/json");
      if (request.url?.startsWith("/gw/v1/models")) {
        response.end(JSON.stringify({ data: [{ type: "model", id: "claude-gateway", display_name: "Claude via gateway" }], has_more: false }));
        return;
      }
      if (request.url !== "/gw/v1/messages") { response.statusCode = 404; response.end("{}"); return; }
      const round = seen.filter((entry) => entry.url === "/gw/v1/messages").length;
      // The answer streams as server-sent events, one event per write.
      response.setHeader("content-type", "text/event-stream");
      const events = round === 1 ? TOOL_STREAM : [
        { type: "message_start", message: { model: "claude-gateway", usage: { input_tokens: 30, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Stored " } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "it." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
        { type: "message_stop" },
      ];
      for (const event of events) {
        response.write(sse([event]));
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture did not bind TCP");
    const helper = join(directory, "mcp.mjs");
    writeFileSync(helper, MCP_SCRIPT);
    const instance = await OpenAICompatDriver.create({
      instanceId: `custom-${randomUUID()}`, displayName: "My gateway", enabled: true,
      environment: { HATTERA_PROVIDER_KEY: "gateway-secret", HATTERA_PROVIDER_HEADER_0: "team-a" },
      config: OpenAICompatDriver.decodeConfig({
        url: `http://127.0.0.1:${address.port}/gw/v1`, apiKeyEnv: "HATTERA_PROVIDER_KEY", provider: "",
        protocol: "messages", auth: { scheme: "header", header: "x-api-key" },
        headers: [{ name: "x-team", env: "HATTERA_PROVIDER_HEADER_0" }], listModels: true,
        ownerModels: [{ id: "claude-gateway", contextWindow: 200000, maxOutputTokens: 32000, price: { input: 3, output: 15 } }],
      }),
    });
    const recorder = recordEvents(instance.adapter);
    cleanups.push(async () => {
      recorder.stop();
      await instance.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await removeTempDir(directory);
    });

    await instance.refreshModels?.();
    expect(instance.models.options).toEqual([{ id: "claude-gateway", label: "Claude via gateway", custom: true, contextWindow: 200000,
      price: { basis: "metered", usdPerMTok: { input: 3, output: 15 }, source: "owner" } }]);
    const listing = seen.find((entry) => entry.url.startsWith("/gw/v1/models"))!;
    expect(listing.headers).toMatchObject({ "x-api-key": "gateway-secret", "x-team": "team-a", "anthropic-version": "2023-06-01" });
    expect(listing.headers.authorization).toBeUndefined();

    const threadId = randomUUID();
    await instance.adapter.sendTurn({ threadId, text: "Store the receipt.", model: "claude-gateway",
      integrations: { custom: { audit: { command: process.execPath, args: [helper, directory], env: {} } } } });
    const opened = await recorder.until((event) => event.type === "request.opened");
    expect(opened).toMatchObject({ requestType: "permission", tool: "audit_write" });
    expect(existsSync(join(directory, "effects.ndjson"))).toBe(false);
    await instance.adapter.respondToRequest(threadId, opened.requestId!, { behavior: "allow" });
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    // Both rounds' text reached the conversation as it streamed.
    const deltas = recorder.events.flatMap((event) => event.type === "content.delta" && event.streamKind === "assistant_text" ? [event.delta] : []).join("");
    expect(deltas).toContain("Let me write.");
    expect(deltas).toContain("Stored it.");
    expect(readFileSync(join(directory, "effects.ndjson"), "utf8").trim()).toBe('{"value":"receipt"}');

    const turns = seen.filter((entry) => entry.url === "/gw/v1/messages");
    expect(turns).toHaveLength(2);
    expect(turns[0]!.headers).toMatchObject({ "x-api-key": "gateway-secret", "x-team": "team-a", "anthropic-version": "2023-06-01" });
    expect(turns[0]!.body.tools.map((tool: { name: string }) => tool.name)).toContain("audit_write");
    // Streamed, with the owner's output cap for the model.
    expect(turns.map((turn) => [turn.body.stream, turn.body.max_tokens])).toEqual([[true, 32000], [true, 32000]]);
    expect(turns[1]!.body.messages.at(-1).content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" });
  }, 20_000);

  it("takes an output limit from the provider's model list, and keeps one the provider states for later turns and restarts", async () => {
    ensureDirs();
    const bodies: any[] = [];
    const server = createServer(async (request, response) => {
      let data = "";
      for await (const part of request) data += part.toString();
      response.setHeader("content-type", "application/json");
      if (request.url?.startsWith("/v1/models")) {
        // The list states one model's cap; the other model's it leaves out.
        response.end(JSON.stringify({ data: [{ type: "model", id: "listed-cap", max_tokens: 9000 }, { type: "model", id: "small" }], has_more: false }));
        return;
      }
      const body = JSON.parse(data);
      bodies.push(body);
      if (body.model === "small" && body.max_tokens > 4096) {
        response.statusCode = 400;
        response.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `max_tokens: ${body.max_tokens} > 4096, which is the maximum allowed number of output tokens for small` } }));
        return;
      }
      response.setHeader("content-type", "text/event-stream");
      response.end(sse([
        { type: "message_start", message: { model: body.model, usage: { input_tokens: 3 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" },
      ]));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("fixture did not bind TCP");
    const observed: Array<[string, unknown]> = [];
    const start = (extra: Record<string, unknown> = {}) => OpenAICompatDriver.create({
      instanceId: `custom-${randomUUID()}`, displayName: "Gateway", enabled: true, environment: {},
      observeModelFact: (model, fact) => observed.push([model, fact]),
      config: OpenAICompatDriver.decodeConfig({
        url: `http://127.0.0.1:${address.port}`, apiKeyEnv: "HATTERA_PROVIDER_KEY", provider: "",
        protocol: "messages", auth: { scheme: "none" }, headers: [], listModels: true, ownerModels: [], ...extra,
      }),
    });
    const turn = async (instance: Awaited<ReturnType<typeof start>>, model: string) => {
      const recorder = recordEvents(instance.adapter);
      await instance.adapter.sendTurn({ threadId: randomUUID(), text: "Hi", model });
      const done = await recorder.until((event) => event.type === "turn.completed");
      recorder.stop();
      return done;
    };
    const first = await start();
    cleanups.push(async () => {
      await first.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });
    await first.refreshModels?.();

    // Only the list says this model's cap.
    expect(await turn(first, "listed-cap")).toMatchObject({ ok: true });
    expect(bodies.at(-1)).toMatchObject({ model: "listed-cap", max_tokens: 9000, stream: true });

    // Nobody said this one's: the provider refuses the default and states its cap,
    // which is kept and used for the same request, then for every later one.
    bodies.length = 0;
    expect(await turn(first, "small")).toMatchObject({ ok: true });
    expect(bodies.map((body) => body.max_tokens)).toEqual([64000, 4096]);
    expect(observed).toEqual([["small", { maxOutputTokens: 4096, address: `http://127.0.0.1:${address.port}` }]]);
    bodies.length = 0;
    expect(await turn(first, "small")).toMatchObject({ ok: true });
    expect(bodies.map((body) => body.max_tokens)).toEqual([4096]);

    // After a restart the kept fact is in the settings it starts from.
    const restarted = await start({ observedModels: [{ id: "small", maxOutputTokens: 4096, observedAt: 1 }] });
    cleanups.push(() => restarted.dispose());
    bodies.length = 0;
    expect(await turn(restarted, "small")).toMatchObject({ ok: true });
    expect(bodies.map((body) => body.max_tokens)).toEqual([4096]);
    // The owner's own limit still wins over what was learned.
    const owned = await start({ observedModels: [{ id: "small", maxOutputTokens: 4096, observedAt: 1 }], ownerModels: [{ id: "small", maxOutputTokens: 2000 }] });
    cleanups.push(() => owned.dispose());
    bodies.length = 0;
    expect(await turn(owned, "small")).toMatchObject({ ok: true });
    expect(bodies.map((body) => body.max_tokens)).toEqual([2000]);
  }, 20_000);
});
