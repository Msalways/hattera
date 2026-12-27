// An own provider's connection rules, against a fake server on this
// computer. Names resolve through an injected resolver: no real DNS, and no
// connection ever leaves the machine (an address outside the allowed reach
// is refused before the socket is opened).
import { createServer, type IncomingMessage, type Server } from "node:http";

import { afterEach, describe, expect, it, vi } from "vitest";

import { plainHttpFetch, plainHttpScope, ProviderAddressError, providerFetch, type HostResolver } from "./provider-transport.ts";

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function fixture(handler: (request: IncomingMessage, body: string) => { status?: number; headers?: Record<string, string>; chunks: string[] }) {
  const seen: Array<{ url: string; headers: IncomingMessage["headers"]; body: string }> = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part.toString();
    seen.push({ url: request.url ?? "", headers: request.headers, body });
    const answer = handler(request, body);
    response.writeHead(answer.status ?? 200, answer.headers ?? {});
    for (const chunk of answer.chunks) {
      response.write(chunk);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    response.end();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture did not bind TCP");
  return { port: address.port, seen };
}

/** A resolver with fixed answers that counts its lookups. */
function resolver(table: Record<string, string[]>): HostResolver & { calls: string[] } {
  const calls: string[] = [];
  const resolve = async (hostname: string) => {
    calls.push(hostname);
    const addresses = table[hostname];
    if (!addresses) throw Object.assign(new Error(`not found: ${hostname}`), { code: "ENOTFOUND" });
    return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
  };
  return Object.assign(resolve, { calls });
}

describe("where a plain-HTTP host leads", () => {
  it("judges a name by every address it resolves to", async () => {
    const resolve = resolver({
      "llm.localhost": ["127.0.0.1", "::1"],
      "gpu.local": ["192.168.1.9", "fe80::2"],
      "mixed.internal": ["10.0.0.4", "127.0.0.1"],
      "sneaky.ts.net": ["10.0.0.4", "93.184.216.34"],
      "public.home.arpa": ["93.184.216.34"],
      "empty.lan": [],
    });
    expect(await plainHttpScope("llm.localhost", resolve)).toBe("loopback");
    expect(await plainHttpScope("gpu.local", resolve)).toBe("private");
    expect(await plainHttpScope("mixed.internal", resolve)).toBe("private");
    await expect(plainHttpScope("sneaky.ts.net", resolve)).rejects.toMatchObject({ reason: "public" });
    await expect(plainHttpScope("public.home.arpa", resolve)).rejects.toMatchObject({ reason: "public" });
    await expect(plainHttpScope("empty.lan", resolve)).rejects.toMatchObject({ reason: "unresolved" });
    await expect(plainHttpScope("missing.lan", resolve)).rejects.toMatchObject({ reason: "unresolved" });
    // An address is judged as written, with no lookup.
    expect(await plainHttpScope("[::1]", resolve)).toBe("loopback");
    await expect(plainHttpScope("8.8.8.8", resolve)).rejects.toBeInstanceOf(ProviderAddressError);
    expect(resolve.calls).not.toContain("[::1]");
  });
});

describe("a plain-HTTP connection", () => {
  it("connects by name to the address it checked, and streams the answer as it arrives", async () => {
    const { port, seen } = await fixture(() => ({ headers: { "content-type": "text/event-stream" }, chunks: ["data: one\n\n", "data: two\n\n"] }));
    const resolve = resolver({ "llm.test": ["127.0.0.1"] });
    const response = await plainHttpFetch("loopback", resolve)(`http://llm.test:${port}/v1/chat?x=1`, {
      method: "POST", headers: { "x-api-key": "k", "content-type": "application/json" }, body: JSON.stringify({ hi: "é" }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toBe("data: one\n\n");
    let rest = "";
    for (let part = await reader.read(); !part.done; part = await reader.read()) rest += new TextDecoder().decode(part.value);
    expect(rest).toBe("data: two\n\n");
    expect(resolve.calls).toEqual(["llm.test"]);
    expect(seen).toEqual([{ url: "/v1/chat?x=1", body: '{"hi":"é"}', headers: expect.objectContaining({ "x-api-key": "k", "accept-encoding": "identity", host: `llm.test:${port}` }) }]);
  });

  it("refuses a name that now leads somewhere it was not allowed (DNS rebinding), before connecting", async () => {
    const { port, seen } = await fixture(() => ({ chunks: ["never"] }));
    // Saved while it led to the LAN; now one answer is a public address.
    const rebound = resolver({ "gpu.local": ["192.168.1.9", "93.184.216.34"] });
    await expect(plainHttpFetch("private", rebound)(`http://gpu.local:${port}/v1/models`)).rejects.toMatchObject({ name: "ProviderAddressError", reason: "public" });
    // Allowed this computer only; now it leads to the LAN.
    const moved = resolver({ "box.test": ["10.0.0.7"] });
    await expect(plainHttpFetch("loopback", moved)(`http://box.test:${port}/v1/models`)).rejects.toMatchObject({ reason: "network" });
    // An address written out is checked as written.
    await expect(plainHttpFetch("loopback", moved)("http://192.168.1.9:1/v1/models")).rejects.toMatchObject({ reason: "network" });
    await expect(plainHttpFetch("private", moved)("http://8.8.8.8/v1/models")).rejects.toMatchObject({ reason: "public" });
    expect(seen).toEqual([]);
  });

  it("follows no redirect, and stops when aborted", async () => {
    const { port } = await fixture((request) => request.url === "/moved"
      ? { status: 307, headers: { location: "http://127.0.0.1:1/elsewhere" }, chunks: [] }
      : { chunks: ["a", "b", "c", "d", "e", "f", "g", "h"] });
    const send = plainHttpFetch("loopback", resolver({}));
    await expect(send(`http://127.0.0.1:${port}/moved`)).rejects.toThrow(/redirect.*change the address in the settings/);
    const abort = new AbortController();
    const response = await send(`http://127.0.0.1:${port}/slow`, { signal: abort.signal });
    abort.abort();
    await expect(response.text()).rejects.toBeTruthy();
    const before = new AbortController();
    before.abort();
    await expect(send(`http://127.0.0.1:${port}/slow`, { signal: before.signal })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("fails as fetch does when nothing answers", async () => {
    const { port } = await fixture(() => ({ chunks: [] }));
    servers[0]!.close();
    servers[0]!.closeAllConnections();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(plainHttpFetch("loopback")(`http://127.0.0.1:${port}/`)).rejects.toThrow(TypeError);
  });

  it("is plain HTTP's alone: HTTPS goes through the platform's fetch, never following a redirect", async () => {
    const calls: Array<RequestInit | undefined> = [];
    vi.stubGlobal("fetch", async (_input: unknown, init?: RequestInit) => { calls.push(init); return new Response("ok"); });
    try {
      await providerFetch("https://api.example.test/v1", "loopback")("https://api.example.test/v1/models", { headers: { "x-api-key": "k" } });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(calls).toEqual([{ headers: { "x-api-key": "k" }, redirect: "error" }]);
    vi.stubGlobal("fetch", async () => { throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") }); });
    try {
      await expect(providerFetch("https://api.example.test/v1", "loopback")("https://api.example.test/v1/models")).rejects.toThrow(/redirect.*change the address in the settings/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
