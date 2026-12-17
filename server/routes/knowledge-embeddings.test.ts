// K-17 routes: the owner reads the turn-on sheet, and nothing is fetched
// while the shipped manifest is unpinned or before an acceptance that
// matches the sheet. The fetch here is a stub that counts calls; nothing
// reaches the network.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { createComponentInstaller, createComponentLedger, type ComponentInstaller } from "../knowledge/components/download.ts";
import { SHIPPED_COMPONENT_MANIFEST } from "../knowledge/components/manifest.ts";
import type { RequestAuth } from "../request-auth.ts";
import { knowledgeRoutes } from "../../shared/api/knowledge.ts";
import { createKnowledgeEmbeddingsRoutes } from "./knowledge-embeddings.ts";
import { createEmbeddings, type Embeddings } from "../knowledge/embeddings.ts";
import { FAKE_MODEL_ID, fakeBackend } from "../knowledge/embedder/fake.ts";
import { bruteForceIndex } from "../knowledge/vector-index.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
const opened: Hdb[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const hdb of opened.splice(0)) hdb.close();
});

async function serve(options: { on?: boolean; scopes?: string[]; fromBot?: boolean; embeddings?: (hdb: Hdb, installer: ComponentInstaller) => Embeddings } = {}) {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-embeddings-db-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const fetched: string[] = [];
  const root = join(mkdtempSync(join(tmpdir(), "omb-embeddings-")), "components");
  const installer: ComponentInstaller = createComponentInstaller({
    root, platform: "darwin", arch: "arm64", manifest: SHIPPED_COMPONENT_MANIFEST, ledger: createComponentLedger(hdb.db),
    fetch: async (url) => { fetched.push(String(url)); throw new Error("no network in tests"); },
  });
  const embeddings = options.embeddings?.(hdb, installer) ?? null;
  const routes = [createKnowledgeEmbeddingsRoutes({ installer: () => options.on === false ? null : installer, embeddings: () => (options.on === false ? null : embeddings),
    fromBot: () => options.fromBot === true })];
  const auth = { kind: "loopback", scopes: options.scopes ?? ["admin"] } as unknown as RequestAuth;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, fetched, root, hdb };
}

const call = async (base: string, method: string, path: string, body?: unknown) => {
  const response = await fetch(`${base}${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
  return { status: response.status, body: await response.json() as any };
};
const PATH = "/api/knowledge/embeddings/components";

describe("vector search add-on routes (K-17)", () => {
  it("shows every component with its licences, and refuses to start while the manifest is unpinned, fetching nothing", async () => {
    const { base, fetched, hdb } = await serve();
    const read = await call(base, "GET", PATH);
    expect(read.status).toBe(200);
    const sheet = knowledgeRoutes.embeddingComponents.response.parse(read.body);
    expect(sheet.plan.platform).toBe("darwin-arm64");
    expect(sheet.plan.ready).toBe(false);
    expect(sheet.plan.blockers.length).toBeGreaterThan(0);
    expect(sheet.plan.components.map((item) => item.kind)).toEqual(["sqlite-vec", "runtime", "model"]);
    expect(sheet.plan.components.flatMap((item) => item.licences.map((licence) => licence.id))).toEqual(["sqlite-vec", "onnxruntime", "transformers.js", "gemma"]);
    expect(sheet.plan.components[2]!.licences[0]!.notice).toMatch(/Gemma Terms of Use/u);
    expect(sheet.job).toEqual({ state: "idle" });

    const licences = sheet.plan.components.flatMap((item) => item.licences.map(({ id, version }) => ({ id, version })));
    const refused = await call(base, "POST", `${PATH}/accept`, { totalBytes: sheet.plan.totalBytes, licences });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/not pinned|no pinned/u);
    expect(fetched).toEqual([]);
    expect(hdb.db.prepare("SELECT count(*) AS n FROM component_download").get()).toEqual({ n: 0 });
  });

  it("refuses a malformed acceptance with 400", async () => {
    const { base, fetched } = await serve();
    for (const body of [{}, { totalBytes: -1, licences: [] }, { totalBytes: 1, licences: [{ id: "x" }] }, { totalBytes: 1, licences: [], extra: true }]) {
      expect((await call(base, "POST", `${PATH}/accept`, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(fetched).toEqual([]);
  });

  it("deletes what is in place on request and says which", async () => {
    const { base, root } = await serve();
    mkdirSync(join(root, "model", "rev", "darwin-arm64"), { recursive: true });
    writeFileSync(join(root, "model", "rev", "darwin-arm64", "ready"), "{}");
    const removed = await call(base, "DELETE", PATH);
    expect(removed.status).toBe(200);
    expect(knowledgeRoutes.removeEmbeddingComponents.response.parse(removed.body).removed).toEqual(["model"]);
  });

  it("is the owner's only, and off while knowledge is off", async () => {
    for (const options of [{ scopes: [] as string[] }, { fromBot: true }]) {
      const { base } = await serve(options);
      expect((await call(base, "GET", PATH)).status).toBe(403);
      expect((await call(base, "POST", `${PATH}/accept`, { totalBytes: 0, licences: [] })).status).toBe(403);
      expect((await call(base, "DELETE", PATH)).status).toBe(403);
    }
    const { base } = await serve({ on: false });
    expect((await call(base, "GET", PATH)).status).toBe(409);
  });
});

describe("the vector search switch routes (K-19)", () => {
  /** The real switch over the fake embedder; components blocked as the
   * installer says, or as `blockers` overrides. */
  const withSwitch = (blockers?: string[]) => (hdb: Hdb, installer: ComponentInstaller) => {
    let answered = false;
    return createEmbeddings({
      db: hdb.db, pauseMs: 0,
      embedder: { embed: async (texts, mode) => { answered = true; return fakeBackend.embed(texts, mode); }, modelId: () => (answered ? FAKE_MODEL_ID : null),
        status: () => ({ state: answered ? "ready" : "stopped" }), reset: () => undefined, stop: () => undefined },
      components: { blockers: () => blockers ?? installer.plan().blockers, remove: (actor) => installer.remove(actor) },
      openIndex: () => bruteForceIndex(hdb.db),
    });
  };

  it("refuses to turn on while the shipped manifest is unpinned, saying why", async () => {
    const { base } = await serve({ embeddings: withSwitch() });
    const status = await call(base, "GET", "/api/knowledge/embeddings");
    expect(status.status).toBe(200);
    expect(knowledgeRoutes.embeddings.response.parse(status.body)).toMatchObject({ enabled: false, index: null });
    expect(status.body.blockers.length).toBeGreaterThan(0);
    const on = await call(base, "POST", "/api/knowledge/embeddings/on");
    expect(on.status).toBe(409);
    expect(on.body.error).toMatch(/^Vector search cannot be turned on yet: .*no pinned/);
  });

  it("turns on and off for the owner, with the answer the client parses", async () => {
    const { base, hdb } = await serve({ embeddings: withSwitch([]) });
    const on = await call(base, "POST", "/api/knowledge/embeddings/on");
    expect(on.status).toBe(200);
    expect(knowledgeRoutes.turnOnEmbeddings.response.parse(on.body)).toMatchObject({ enabled: true, modelId: FAKE_MODEL_ID, index: "brute-force" });
    expect((await call(base, "POST", "/api/knowledge/embeddings/off", {})).status).toBe(400);
    const off = await call(base, "POST", "/api/knowledge/embeddings/off", { deleteComponents: false });
    expect(off.status).toBe(200);
    expect(knowledgeRoutes.turnOffEmbeddings.response.parse(off.body)).toMatchObject({ enabled: false, removed: [] });
    expect(hdb.db.prepare("SELECT count(*) AS n FROM fact_embedding").get()).toEqual({ n: 0 });
  });

  it("is the owner's only, and off while knowledge is off", async () => {
    for (const options of [{ scopes: ["read"] }, { fromBot: true }]) {
      const { base } = await serve({ ...options, embeddings: withSwitch([]) });
      for (const [method, path] of [["GET", "/api/knowledge/embeddings"], ["POST", "/api/knowledge/embeddings/on"], ["POST", "/api/knowledge/embeddings/off"]] as const) {
        expect((await call(base, method, path, method === "POST" ? { deleteComponents: true } : undefined)).status).toBe(403);
      }
    }
    const { base } = await serve({ on: false, embeddings: withSwitch([]) });
    expect((await call(base, "GET", "/api/knowledge/embeddings")).status).toBe(409);
  });
});
