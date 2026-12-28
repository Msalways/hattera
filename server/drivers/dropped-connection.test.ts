// A connection that drops before an API provider's first word costs the
// person nothing: Hattera asks again, the same way for every provider. Once a
// word came, or Stop was pressed, it does not.
import { createServer, type ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance } from "../contracts.ts";
import { recordEvents } from "../testing/events.ts";
import { CerebrasDriver } from "./cerebras.ts";
import { GrokDriver } from "./grok.ts";
import { GroqDriver } from "./groq.ts";
import { MinimaxDriver } from "./minimax.ts";
import { MistralDriver } from "./mistral.ts";
import { OpenAICompatDriver } from "./openai-compat.ts";

type Reply = (response: ServerResponse) => void;
const cleanups: Array<() => Promise<void> | void> = [];
beforeEach(() => {
  vi.stubEnv("FAKE_CHAT_RETRY_SCALE", "0.01");
  vi.stubEnv("FAKE_GROK_RETRY_SCALE", "0.01");
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

const TEXT = "Bring an umbrella.";
const chatAnswer: Reply = (response) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: TEXT }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
};
const oneShotAnswer: Reply = (response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: TEXT }, finish_reason: "stop" }] }));
};
const messagesAnswer: Reply = (response) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: TEXT } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ]) response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
};
const converseAnswer: Reply = (response) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ output: { message: { role: "assistant", content: [{ text: TEXT }] } }, stopReason: "end_turn", usage: { inputTokens: 1, outputTokens: 1 } }));
};

/** The connection dies before the first byte of an answer. */
const cut: Reply = (response) => { response.destroy(); };
/** It dies after the headers, still before a word. */
const cutAfterHeaders: Reply = (response) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(": waiting\n\n", () => setTimeout(() => response.destroy(), 20));
};
/** It is closed in an orderly way, still before a word. */
const closedEmpty: Reply = (response) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.end();
};
const firstWords = (after: Reply): Reply => (response) => {
  response.writeHead(200, { "content-type": "text/event-stream" });
  response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Bring" }, finish_reason: null }] })}\n\n`, () => setTimeout(() => after(response), 20));
};

/** A provider that gives these replies one after the other, the last one for ever. */
async function provider(...replies: Reply[]) {
  const bodies: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    if (request.method === "GET") { response.writeHead(404).end(); return; }
    bodies.push(body);
    replies[Math.min(bodies.length, replies.length) - 1](response);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((done) => server.close(() => done())); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return { url: `http://127.0.0.1:${address.port}`, bodies };
}

const base = { instanceId: "dropped", displayName: "Weather Models", enabled: true };
const compat = (config: Record<string, unknown>) => (url: string) => OpenAICompatDriver.create({
  ...base, environment: { HATTERA_PROVIDER_KEY: "fixture-key" },
  config: OpenAICompatDriver.decodeConfig({ url, apiKeyEnv: "HATTERA_PROVIDER_KEY", provider: "", tools: false, ...config }),
});
const PROVIDERS: Array<[string, (url: string) => Promise<ProviderInstance> | ProviderInstance, Reply]> = [
  ["grok", (url) => GrokDriver.create({ ...base, environment: { XAI_API_KEY: "fixture-key" }, config: GrokDriver.decodeConfig({ url }) }), chatAnswer],
  ["groq", (url) => GroqDriver.create({ ...base, environment: { GROQ_API_KEY: "fixture-key" }, config: GroqDriver.decodeConfig({ url }) }), chatAnswer],
  ["mistral", (url) => MistralDriver.create({ ...base, environment: { MISTRAL_API_KEY: "fixture-key" }, config: MistralDriver.decodeConfig({ url }) }), chatAnswer],
  ["cerebras", (url) => CerebrasDriver.create({ ...base, environment: { CEREBRAS_API_KEY: "fixture-key" }, config: CerebrasDriver.decodeConfig({ url }) }), chatAnswer],
  ["minimax", (url) => MinimaxDriver.create({ ...base, environment: { MINIMAX_API_KEY: "fixture-key" }, config: MinimaxDriver.decodeConfig({ url }) }), chatAnswer],
  ["an own provider, chat", compat({}), chatAnswer],
  ["an own provider, messages", compat({ protocol: "messages", auth: { scheme: "header", header: "x-api-key" } }), messagesAnswer],
  ["bedrock", compat({ catalog: "bedrock", key: "fixture-key", model: "fixture-model" }), converseAnswer],
];

async function start(create: (url: string) => Promise<ProviderInstance> | ProviderInstance, url: string) {
  const instance = await create(url);
  const recorder = recordEvents(instance.adapter);
  cleanups.push(async () => { recorder.stop(); await instance.dispose(); });
  return {
    instance, recorder,
    async turn(text = "Will it rain tomorrow?") {
      await instance.adapter.sendTurn({ threadId: "t", text, model: "fixture-model" });
      return recorder.until((event) => event.type === "turn.completed");
    },
    error: () => recorder.events.find((event) => event.type === "runtime.error") as { message: string } | undefined,
    retries: () => recorder.events.filter((event) => event.type === "turn.retrying"),
  };
}

describe.each(PROVIDERS)("%s", (_name, create, answer) => {
  it.each([["before anything came", cut], ["after the headers", cutAfterHeaders]] as const)("asks again when the connection drops %s", async (_when, drop) => {
    const { url, bodies } = await provider(drop, answer);
    const f = await start(create, url);
    expect(await f.turn()).toMatchObject({ ok: true });
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).toBe(bodies[0]);
    expect(f.retries()).toHaveLength(1);
    expect(f.retries()[0]).toMatchObject({ reason: "connection_reset" });
    expect(f.error()).toBeUndefined();
    const said = f.recorder.events.filter((event) => event.type === "item.completed" && event.itemType === "assistant_text");
    expect(said).toMatchObject([{ text: TEXT }]);
  });
});

const [, own] = PROVIDERS[5];

it("asks again when the answer ends in an orderly way before its first word", async () => {
  const { url, bodies } = await provider(closedEmpty, chatAnswer);
  const f = await start(own, url);
  expect(await f.turn("Fix the failing date test.")).toMatchObject({ ok: true });
  expect(bodies).toHaveLength(2);
});

it("gives up after three tries and names the side that did not answer", async () => {
  const { url, bodies } = await provider(cut);
  const f = await start(own, url);
  expect(await f.turn()).toMatchObject({ ok: false });
  expect(bodies).toHaveLength(3);
  expect(f.error()?.message).toMatch(/^Weather Models did not answer: the connection failed\. \(fetch failed, \w+\)$/);
});

it.each([["cut", cut], ["closed in an orderly way", ((response) => { response.end(); }) as Reply]])(
  "never asks again after the first word, and says honestly how it ended: %s", async (_how, end) => {
    const { url, bodies } = await provider(firstWords(end), chatAnswer);
    const f = await start(own, url);
    expect(await f.turn()).toMatchObject({ ok: false, stopReason: "error" });
    expect(bodies).toHaveLength(1);
    expect(f.retries()).toHaveLength(0);
    expect(f.error()?.message).toMatch(/^Weather Models stopped in the middle of its answer: the connection was lost\. \(/);
  });

it("ends at once on Stop while it waits to ask again", async () => {
  vi.stubEnv("FAKE_CHAT_RETRY_SCALE", "1000");
  const { url, bodies } = await provider(cut);
  const f = await start(own, url);
  await f.instance.adapter.sendTurn({ threadId: "t", text: "Will it rain tomorrow?", model: "fixture-model" });
  await f.recorder.until((event) => event.type === "turn.retrying");
  await f.instance.adapter.interruptTurn("t");
  expect(await f.recorder.until((event) => event.type === "turn.completed")).toMatchObject({ stopReason: "interrupted" });
  expect(f.error()).toBeUndefined();
  expect(bodies).toHaveLength(1);
});

it("asks once more for a title or a summary, and never after its caller gave up", async () => {
  const dropped = await provider(cut, oneShotAnswer);
  const f = await start(own, dropped.url);
  expect(await f.instance.generateText!("Title for: rain tomorrow")).toBe(TEXT);
  expect(dropped.bodies).toHaveLength(2);

  const gone = await provider(cut);
  const g = await start(own, gone.url);
  await expect(g.instance.generateText!("Title for: fix the date test")).rejects.toThrow("fetch failed");
  expect(gone.bodies).toHaveLength(2);

  vi.stubEnv("FAKE_CHAT_RETRY_SCALE", "1000");
  const waiting = await provider(cut);
  const h = await start(own, waiting.url);
  const caller = new AbortController();
  const pending = h.instance.generateText!("Title", { signal: caller.signal });
  const failed = expect(pending).rejects.toThrow();
  await vi.waitFor(() => expect(waiting.bodies).toHaveLength(1));
  setTimeout(() => caller.abort(), 50);
  await failed;
  expect(waiting.bodies).toHaveLength(1);
});

it("waits out a silent provider twice, not three times, and says so", async () => {
  vi.stubEnv("OPENMAUS_OPENAI_COMPAT_IDLE_TIMEOUT_MS", "1000");
  const { url, bodies } = await provider((response) => { response.writeHead(200, { "content-type": "text/event-stream" }); response.flushHeaders(); });
  const f = await start(own, url);
  expect(await f.turn()).toMatchObject({ ok: false });
  expect(bodies).toHaveLength(2);
  expect(f.error()?.message).toBe("Weather Models sent nothing for too long, so Hattera stopped waiting. (Streaming idle timeout elapsed)");
});
