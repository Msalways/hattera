// Add provider, through its routes: each kind is created, edited and removed
// as its own instance; addresses and headers are checked; Test connection
// and Test launch answer from a fake HTTP server and a fake ACP agent; and
// what the owner says about a model reaches the router.
import { chmodSync, mkdtempSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { instanceRoutes } from "../../shared/api/instances.ts";
import type { InstanceConfigMap } from "../contracts.ts";
import { customProviderSettings, PROVIDER_KEY_ENV, withObservedModelFact } from "../custom-providers.ts";
import { OpenAICompatDriver } from "../drivers/openai-compat.ts";
import type { HostResolver } from "../provider-transport.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { catalogModelFacts } from "../routing/router.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createCustomProviderRoutes } from "./custom-providers.ts";
import { dispatchRoutes } from "./table.ts";

const FAKE_ACP = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-acp-cli.ts");
const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) { server.closeAllConnections(); await new Promise((done) => server.close(done)); }
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Names the fake DNS knows; anything else is not found. No real DNS. */
const NAMES: Record<string, string[]> = {
  "api.example.com": ["93.184.216.34"],
  "gpu-box.local": ["192.168.1.30"],
  "rebound.ts.net": ["100.100.1.2", "93.184.216.34"],
  "localhost": ["127.0.0.1", "::1"],
  "llm.localhost": ["127.0.0.1", "::1"],
  "dev-box.internal": ["127.0.0.1"],
};
/** A lookup the test holds open, to change the settings while an edit waits on it. */
let holdLookup: Promise<void> | null = null;
const fakeResolver: HostResolver = async (hostname) => {
  if (hostname === "slow.lan" && holdLookup) await holdLookup;
  const addresses = hostname === "slow.lan" ? ["192.168.7.7"] : NAMES[hostname];
  if (!addresses) throw new Error(`not found: ${hostname}`);
  return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));
};

async function serve(options: { scopes?: string[]; blocked?: string | null; beforeBlocked?: () => Promise<void> } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "omb-custom-providers-"));
  dirs.push(dataDir);
  let entries: InstanceConfigMap = { claude: { driver: "claudeAgent" } };
  const saved: string[] = [];
  const routes = [createCustomProviderRoutes({
    dataDir, hosted: false,
    instances: () => structuredClone(entries),
    persist: async (_id, next) => { entries = structuredClone(next); },
    describe: async () => [],
    exclusive: (work) => work(),
    blocked: async () => { await options.beforeBlocked?.(); return options.blocked ?? null; },
    saved: (id) => saved.push(id),
    testCwd: () => dataDir,
    resolve: fakeResolver,
  })];
  const auth = { kind: "loopback", scopes: options.scopes ?? ["admin"] } as unknown as RequestAuth;
  const base = await listen(createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  }));
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as any };
  };
  /** What the icon route (PATCH /api/instances/:id/icon) does to an instance. */
  const setIcon = (id: string, icon: NonNullable<InstanceConfigMap[string]["icon"]>) => { entries[id] = { ...entries[id]!, icon }; };
  /** What the server keeps when a running provider states a model's output cap. */
  const learn = (id: string, model: string, maxOutputTokens: number) => { entries[id] = withObservedModelFact(entries[id]!, model, { maxOutputTokens, address: String((entries[id]!.config as { url: string }).url) }, 1000); };
  return { call, entries: () => entries, saved, dataDir, setIcon, learn };
}

const openai = (extra: Record<string, unknown> = {}) => ({
  kind: "chat-completions", displayName: "LAN llama", url: "https://llm.example.test/v1", key: "sk-one",
  auth: { scheme: "bearer" }, headers: [{ name: "x-tenant", value: "team-a" }], listModels: false,
  models: [{ id: "llama-local", contextWindow: 131072, tools: true, images: false, price: { input: 0.2, output: 0.6 } }], ...extra,
});

describe("Add provider routes", () => {
  it("creates an OpenAI-compatible provider as its own isolated instance, with every secret in its environment", async () => {
    const api = await serve();
    const created = await api.call("POST", "/api/custom-providers", openai());
    expect(created.status).toBe(201);
    expect(instanceRoutes.createCustomProvider.response.parse(created.body).instanceId).toMatch(/^custom-/);
    const id = created.body.instanceId as string;
    const entry = api.entries()[id]!;
    expect(entry).toMatchObject({ driver: "openai-compat", customProvider: "chat-completions", accountProfile: "isolated", access: "api", displayName: "LAN llama",
      environment: { [PROVIDER_KEY_ENV]: "sk-one", HATTERA_PROVIDER_HEADER_0: "team-a" } });
    // No secret in the settings, and none shown back.
    expect(JSON.stringify(entry.config)).not.toContain("sk-one");
    expect(JSON.stringify(entry.config)).not.toContain("team-a");
    const settings = customProviderSettings(entry)!;
    expect(settings).toMatchObject({ kind: "chat-completions", hasKey: true, headers: [{ name: "x-tenant", stored: true }], insecure: false });
    expect(JSON.stringify(settings)).not.toContain("sk-one");
    expect(api.saved).toEqual([id]);
    // A second provider is a second instance.
    const second = await api.call("POST", "/api/custom-providers", openai({ displayName: "Other" }));
    expect(second.body.instanceId).not.toBe(id);
  });

  it("edits a provider keeping the secrets the edit leaves out, and removes it", async () => {
    const api = await serve();
    const id = (await api.call("POST", "/api/custom-providers", openai())).body.instanceId as string;
    const edited = await api.call("PATCH", `/api/custom-providers/${id}`, openai({ displayName: "Renamed", key: undefined, headers: [{ name: "x-tenant" }, { name: "x-extra", value: "2" }] }));
    expect(edited.status).toBe(200);
    expect(api.entries()[id]).toMatchObject({ displayName: "Renamed", environment: { [PROVIDER_KEY_ENV]: "sk-one", HATTERA_PROVIDER_HEADER_0: "team-a", HATTERA_PROVIDER_HEADER_1: "2" } });
    expect((await api.call("PATCH", `/api/custom-providers/${id}`, openai({ headers: [{ name: "x-new" }] }))).body.error).toMatch(/Enter a value for header x-new/);
    expect((await api.call("PATCH", `/api/custom-providers/${id}`, { ...openai(), kind: "messages" })).body.error).toMatch(/kind cannot change/);
    expect((await api.call("PATCH", "/api/custom-providers/claude", openai())).status).toBe(404);
    const removed = await api.call("DELETE", `/api/custom-providers/${id}`);
    expect(removed.status).toBe(200);
    expect(api.entries()[id]).toBeUndefined();
  });

  it("keeps an icon uploaded through the icon route across edits that leave the icon out, and drops it only when asked", async () => {
    const api = await serve();
    const id = (await api.call("POST", "/api/custom-providers", openai())).body.instanceId as string;
    const uploaded = { kind: "custom" as const, dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" };
    api.setIcon(id, uploaded);
    expect((await api.call("PATCH", `/api/custom-providers/${id}`, openai({ displayName: "Renamed" }))).status).toBe(200);
    expect(api.entries()[id]!.icon).toEqual(uploaded);
    expect((await api.call("PATCH", `/api/custom-providers/${id}`, openai({ icon: { kind: "preset", preset: "azure" } }))).status).toBe(200);
    expect(api.entries()[id]!.icon).toEqual({ kind: "preset", preset: "azure" });
    expect((await api.call("PATCH", `/api/custom-providers/${id}`, openai({ icon: null }))).status).toBe(200);
    expect(api.entries()[id]!.icon).toBeUndefined();
  });

  it("keeps output limits learned from the provider, shows them as learned, and drops them when the address changes", async () => {
    const api = await serve();
    const id = (await api.call("POST", "/api/custom-providers", openai({ kind: "messages", auth: { scheme: "header", header: "x-api-key" } }))).body.instanceId as string;
    api.learn(id, "small", 8192);
    api.learn(id, "small", 4096);
    api.learn(id, "other", 16000);
    expect(api.entries()[id]!.config).toMatchObject({ observedModels: [{ id: "small", maxOutputTokens: 4096, observedAt: 1000 }, { id: "other", maxOutputTokens: 16000, observedAt: 1000 }] });
    expect(customProviderSettings(api.entries()[id]!)).toMatchObject({ learned: [{ id: "small", maxOutputTokens: 4096 }, { id: "other", maxOutputTokens: 16000 }] });
    // An edit at the same address keeps them; the owner's own limit is a separate fact.
    await api.call("PATCH", `/api/custom-providers/${id}`, openai({ kind: "messages", auth: { scheme: "header", header: "x-api-key" }, models: [{ id: "small", maxOutputTokens: 2000 }] }));
    expect(api.entries()[id]!.config).toMatchObject({ ownerModels: [{ id: "small", maxOutputTokens: 2000 }], observedModels: [{ id: "small" }, { id: "other" }] });
    // Another address may serve other limits.
    await api.call("PATCH", `/api/custom-providers/${id}`, openai({ kind: "messages", url: "https://other.example.test", auth: { scheme: "header", header: "x-api-key" } }));
    expect(api.entries()[id]!.config).not.toHaveProperty("observedModels");
    expect(customProviderSettings(api.entries()[id]!)).not.toHaveProperty("learned");
  });

  it("never saves an edit over an output limit learned while the edit waited", async () => {
    let releaseBlocked = () => {};
    let waitBlocked: Promise<void> | null = null;
    const api = await serve({ beforeBlocked: () => waitBlocked ?? Promise.resolve() });
    const url = "http://slow.lan:8000/v1";
    const id = (await api.call("POST", "/api/custom-providers", openai({ kind: "messages", url, allowInsecureHttp: true, auth: { scheme: "header", header: "x-api-key" } }))).body.instanceId as string;
    api.learn(id, "small", 4096);

    // The edit waits on the address lookup (before the lock), and then on the
    // in-use check (inside it); a provider learns a cap during each wait.
    let releaseLookup = () => {};
    holdLookup = new Promise((resolve) => { releaseLookup = resolve; });
    waitBlocked = new Promise((resolve) => { releaseBlocked = resolve; });
    const edit = api.call("PATCH", `/api/custom-providers/${id}`, openai({ kind: "messages", url, allowInsecureHttp: true, displayName: "Renamed", auth: { scheme: "header", header: "x-api-key" } }));
    await new Promise((settle) => setTimeout(settle, 20));
    api.learn(id, "during-lookup", 2000);
    releaseLookup();
    holdLookup = null;
    await new Promise((settle) => setTimeout(settle, 20));
    api.learn(id, "during-check", 3000);
    releaseBlocked();
    expect((await edit).status).toBe(200);

    // Both kept: the edit, and every learned limit.
    const entry = api.entries()[id]!;
    expect(entry.displayName).toBe("Renamed");
    expect((entry.config as { observedModels: Array<{ id: string; maxOutputTokens: number }> }).observedModels.map((fact) => [fact.id, fact.maxOutputTokens]))
      .toEqual([["small", 4096], ["during-lookup", 2000], ["during-check", 3000]]);
    // A limit learned at an address the provider no longer has is not kept.
    const before = api.entries()[id]!;
    expect(withObservedModelFact(before, "late", { maxOutputTokens: 1, address: "http://elsewhere.lan/v1" })).toBe(before);
  });

  it("refuses removal while the provider is in use, and anyone but the administrator", async () => {
    const busy = await serve({ blocked: "Wait for work using this provider to finish before changing it." });
    const id = (await busy.call("POST", "/api/custom-providers", openai())).body.instanceId as string;
    expect(await busy.call("DELETE", `/api/custom-providers/${id}`)).toEqual({ status: 409, body: { error: "Wait for work using this provider to finish before changing it." } });
    const member = await serve({ scopes: ["read"] });
    expect((await member.call("POST", "/api/custom-providers", openai())).status).toBe(403);
  });

  it("takes plain HTTP to this computer with no warning, since nothing leaves the machine", async () => {
    const api = await serve();
    for (const url of ["http://127.0.0.1:11434/v1", "http://[::1]:8080/v1", "http://localhost:1234/v1", "http://llm.localhost:8000/v1", "http://dev-box.internal:8000/v1"]) {
      const created = await api.call("POST", "/api/custom-providers", openai({ url }));
      expect(created.status, url).toBe(201);
      // Allowed this computer only: the connection refuses anywhere else.
      expect(api.entries()[created.body.instanceId]!.config).not.toHaveProperty("insecureHttp");
      expect(customProviderSettings(api.entries()[created.body.instanceId]!)).toMatchObject({ url, insecure: false });
    }
  });

  it("judges a host name by the addresses it resolves to, not by how it sounds", async () => {
    const api = await serve();
    // A name resolving to the LAN needs the warning, like a LAN address.
    expect((await api.call("POST", "/api/custom-providers", openai({ url: "http://gpu-box.local:8000/v1" }))).body.error).toMatch(/Confirm the warning/);
    expect((await api.call("POST", "/api/custom-providers", openai({ url: "http://gpu-box.local:8000/v1", allowInsecureHttp: true }))).status).toBe(201);
    // A private-sounding name with a public address among its answers is refused, ticked or not.
    expect((await api.call("POST", "/api/custom-providers", openai({ url: "http://rebound.ts.net/v1", allowInsecureHttp: true }))).body.error).toMatch(/leads to a public internet address/);
    expect((await api.call("POST", "/api/custom-providers", openai({ url: "http://nowhere.home.arpa/v1", allowInsecureHttp: true }))).body.error).toMatch(/could not be found/);
    // Test connection applies the same check before sending anything.
    expect((await api.call("POST", "/api/custom-providers/test", { provider: openai({ url: "http://rebound.ts.net/v1", allowInsecureHttp: true }) })).body.result)
      .toEqual({ ok: false, error: expect.stringMatching(/leads to a public internet address/) });
  });

  it("refuses plain HTTP to a public host, and takes a LAN address only once the warning is confirmed", async () => {
    const api = await serve();
    expect((await api.call("POST", "/api/custom-providers", openai({ url: "http://api.example.com/v1", allowInsecureHttp: true }))).body.error).toMatch(/only for this computer and private networks/);
    expect((await api.call("POST", "/api/custom-providers", openai({ url: "http://8.8.8.8/v1", allowInsecureHttp: true }))).body.error).toMatch(/only for this computer and private networks/);
    expect((await api.call("POST", "/api/custom-providers", openai({ url: "http://192.168.1.20:8080/v1" }))).body.error).toMatch(/Confirm the warning/);
    const lan = await api.call("POST", "/api/custom-providers", openai({ url: "http://192.168.1.20:8080/v1", allowInsecureHttp: true }));
    expect(lan.status).toBe(201);
    expect(customProviderSettings(api.entries()[lan.body.instanceId]!)).toMatchObject({ url: "http://192.168.1.20:8080/v1", insecure: true });
    expect((await api.call("POST", "/api/custom-providers", openai({ url: "https://u:p@llm.example.test/v1" }))).body.error).toMatch(/Remove the user name/);
    expect((await api.call("POST", "/api/custom-providers", openai({ headers: [{ name: "Content-Type", value: "x" }] }))).status).toBe(400);
    expect((await api.call("POST", "/api/custom-providers", openai({ headers: [{ name: "x-a", value: "1\r\nInjected: 1" }] }))).status).toBe(400);
  });

  it("Test connection lists a provider's models with the right headers, OpenAI's and Anthropic's way", async () => {
    const seen: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
    const upstream = await listen(createServer((req, res) => {
      seen.push({ url: req.url ?? "", headers: req.headers });
      res.setHeader("content-type", "application/json");
      if (req.url === "/v1/models") return res.end(JSON.stringify({ object: "list", data: [{ id: "m-1" }, { id: "m-2" }] }));
      if (req.url === "/anthropic/v1/models?limit=1000") return res.end(JSON.stringify({ data: [{ type: "model", id: "claude-gw" }], has_more: false }));
      res.statusCode = 401;
      res.end("{}");
    }));
    const api = await serve();
    const tested = await api.call("POST", "/api/custom-providers/test", { provider: openai({ allowInsecureHttp: true, url: `${upstream}/v1`, auth: { scheme: "header", header: "api-key" } }) });
    expect(instanceRoutes.testCustomProvider.response.parse(tested.body)).toEqual({ result: { ok: true, kind: "chat-completions", models: ["m-1", "m-2"], insecure: true } });
    expect(seen[0]!.headers).toMatchObject({ "api-key": "sk-one", "x-tenant": "team-a" });
    expect(seen[0]!.headers.authorization).toBeUndefined();

    const gateway = { ...openai({ allowInsecureHttp: true, kind: "messages", url: `${upstream}/anthropic`, auth: { scheme: "header", header: "x-api-key" } }) };
    expect((await api.call("POST", "/api/custom-providers/test", { provider: gateway })).body.result).toEqual({ ok: true, kind: "messages", models: ["claude-gw"], insecure: true });
    expect(seen[1]!.headers).toMatchObject({ "x-api-key": "sk-one", "anthropic-version": "2023-06-01" });

    // A saved provider is tested with its stored key when the form leaves it out.
    const id = (await api.call("POST", "/api/custom-providers", openai({ allowInsecureHttp: true, url: `${upstream}/v1` }))).body.instanceId;
    expect((await api.call("POST", "/api/custom-providers/test", { instanceId: id, provider: openai({ allowInsecureHttp: true, url: `${upstream}/v1`, key: undefined, headers: [{ name: "x-tenant" }] }) })).body.result.ok).toBe(true);
    expect(seen.at(-1)!.headers).toMatchObject({ authorization: "Bearer sk-one", "x-tenant": "team-a" });

    const refused = await api.call("POST", "/api/custom-providers/test", { provider: openai({ allowInsecureHttp: true, url: `${upstream}/nope` }) });
    expect(refused.body.result).toEqual({ ok: false, error: "The provider refused the key or headers.", status: 401 });
  });

  it("creates an own CLI agent and Test launch does an ACP initialize handshake with it", async () => {
    chmodSync(FAKE_ACP, 0o755);
    const api = await serve();
    const agent = { kind: "acp", displayName: "My agent", command: FAKE_ACP, args: ["acp"], cwd: { mode: "thread" },
      env: [{ name: "FAKE_ACP_AGENT_NAME", value: "Fixture agent" }, { name: "MY_AGENT_TOKEN", value: "tok" }], version: { command: FAKE_ACP, args: ["--version"] } };
    const tested = await api.call("POST", "/api/custom-providers/test", { provider: agent });
    expect(instanceRoutes.testCustomProvider.response.parse(tested.body).result).toEqual({ ok: true, kind: "acp", agent: { name: "Fixture agent", version: "test" }, protocolVersion: 1, authMethods: ["cached_token"] });
    const created = await api.call("POST", "/api/custom-providers", agent);
    const entry = api.entries()[created.body.instanceId]!;
    expect(entry).toMatchObject({ driver: "customAcp", customProvider: "acp", access: "custom", environment: { MY_AGENT_TOKEN: "tok" },
      config: { cli: FAKE_ACP, args: ["acp"], version: { command: FAKE_ACP, args: ["--version"] } } });
    expect(entry.accountProfile).toBeUndefined();
    expect(customProviderSettings(entry)).toMatchObject({ env: [{ name: "FAKE_ACP_AGENT_NAME", stored: true }, { name: "MY_AGENT_TOKEN", stored: true }] });
    expect((await api.call("POST", "/api/custom-providers", { ...agent, cwd: { mode: "fixed", path: "relative/dir" } })).body.error).toMatch(/full path/);
    const second = await api.call("POST", "/api/custom-providers", { ...agent, displayName: "Second agent", cwd: { mode: "fixed", path: api.dataDir } });
    expect(api.entries()[second.body.instanceId]!.config).toMatchObject({ workspace: api.dataDir });
    expect((await api.call("DELETE", `/api/custom-providers/${created.body.instanceId}`)).status).toBe(200);
  });

  it("an owner's prices, context windows, tools and images reach the router as owner facts, with no seeded rows", async () => {
    const api = await serve();
    const id = (await api.call("POST", "/api/custom-providers", openai())).body.instanceId as string;
    const entry = api.entries()[id]!;
    const instance = await OpenAICompatDriver.create({ instanceId: id, displayName: entry.displayName, enabled: true, environment: entry.environment!, config: OpenAICompatDriver.decodeConfig(entry.config) });
    try {
      expect(instance.models.options.map((option) => option.id)).toEqual(["llama-local"]);
      const facts = catalogModelFacts([{ instanceId: id, driverKind: "openai-compat", snapshot: { state: "available", authenticated: true }, models: instance.models }]);
      expect(facts({ instanceId: id, model: "llama-local", variant: "" })).toMatchObject({
        price: { basis: "metered", usdPerMTok: { input: 0.2, output: 0.6 }, source: "owner" }, contextWindow: 131072, tools: true, images: false,
      });
    } finally { await instance.dispose(); }
  });
});
