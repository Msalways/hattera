import { createServer, type IncomingHttpHeaders, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { listCustomAuthConfigs } from "./composio.ts";
import { listAnthropicApiModels } from "./drivers/claude-models.ts";
import { keyedFetch } from "./keyed-fetch.ts";
import { listVoices, synthesize, verifyKey } from "./tts/elevenlabs.ts";

const servers: Server[] = [];
async function listen(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); })));
});

/** An address that redirects every request to a second one, which records
 * what reaches it and would answer. */
async function redirecting(status = 307): Promise<{ url: string; asked: () => number; reached: IncomingHttpHeaders[] }> {
  const reached: IncomingHttpHeaders[] = [];
  const elsewhere = await listen((request, response) => {
    reached.push(request.headers);
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [], items: [], voices: [] }));
  });
  let asked = 0;
  const url = await listen((request, response) => {
    asked += 1;
    request.resume();
    response.writeHead(status, { location: `${elsewhere}${request.url}` }).end();
  });
  return { url, asked: () => asked, reached };
}

describe("a request with a configured key", () => {
  it.each([301, 302, 303, 307, 308])("does not follow a %i", async (status) => {
    const { url, asked, reached } = await redirecting(status);
    for (const method of ["GET", "POST"]) {
      await expect(keyedFetch(url, { method, headers: { "x-any-key": "test-key" }, redirect: "follow" })).rejects.toThrow();
    }
    expect(asked()).toBe(2);
    expect(reached).toEqual([]);
  });

  it.each<[string, (url: string) => Promise<unknown>]>([
    ["the connected-apps project", () => listCustomAuthConfigs("test-key")],
    ["the model list of an API key", (url) => listAnthropicApiModels({ apiKey: "test-key", baseUrl: url })],
    ["the check of a voice key", () => verifyKey("test-key").then((result) => { if (!result.ok) throw new Error(result.message); })],
    ["the voice list", (url) => listVoices("test-key", url)],
    ["speech", (url) => synthesize("hello", "voice", "test-key", url)],
  ])("goes to its own address only: %s", async (_name, call) => {
    const { url, asked, reached } = await redirecting();
    vi.stubEnv("OMB_COMPOSIO_API", url);
    vi.stubEnv("OMB_ELEVENLABS_API", url);
    await expect(call(url)).rejects.toThrow();
    expect(asked()).toBe(1);
    expect(reached).toEqual([]);
  });
});
