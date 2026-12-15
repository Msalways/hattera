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
import { anthropicBaseUrl, anthropicMessagesBody, chatCompletionFromMessages } from "./anthropic-messages.ts";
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
      max_tokens: 8192,
      system: [{ type: "text", text: "Be brief." }],
      messages: [
        { role: "user", content: [{ type: "text", text: "(The conversation so far follows.)" }] },
        { role: "assistant", content: [{ type: "text", text: "Hello there." }] },
        { role: "user", content: [{ type: "text", text: "Look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
        { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "audit_write", input: { value: "x" } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "Stored x" }] }, { type: "text", text: "Thanks" }] },
      ],
      tools: [{ name: "audit_write", description: "Write", input_schema: { type: "object" } }],
    });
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

describe("a turn through a fake Anthropic-compatible gateway", () => {
  it("lists the gateway's models and runs a tool only after Hattera's permission card", async () => {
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
      response.end(JSON.stringify(round === 1
        ? { model: "claude-gateway", stop_reason: "tool_use", content: [{ type: "tool_use", id: "toolu_1", name: "audit_write", input: { value: "receipt" } }], usage: { input_tokens: 20, output_tokens: 3 } }
        : { model: "claude-gateway", stop_reason: "end_turn", content: [{ type: "text", text: "Stored it." }], usage: { input_tokens: 30, output_tokens: 4 } }));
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
        protocol: "anthropic", auth: { scheme: "header", header: "x-api-key" },
        headers: [{ name: "x-team", env: "HATTERA_PROVIDER_HEADER_0" }], listModels: true,
        ownerModels: [{ id: "claude-gateway", contextWindow: 200000, price: { input: 3, output: 15 } }],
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
    expect(readFileSync(join(directory, "effects.ndjson"), "utf8").trim()).toBe('{"value":"receipt"}');

    const turns = seen.filter((entry) => entry.url === "/gw/v1/messages");
    expect(turns).toHaveLength(2);
    expect(turns[0]!.headers).toMatchObject({ "x-api-key": "gateway-secret", "x-team": "team-a", "anthropic-version": "2023-06-01" });
    expect(turns[0]!.body.tools.map((tool: { name: string }) => tool.name)).toContain("audit_write");
    expect(turns[1]!.body.messages.at(-1).content[0]).toMatchObject({ type: "tool_result", tool_use_id: "toolu_1" });
  }, 20_000);
});
