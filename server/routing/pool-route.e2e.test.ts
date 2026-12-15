// P1-05 acceptance, end to end: the real harness server on a throwaway home
// with the routing spine on and three fake engines (an account engine, a
// second account engine and a no-login engine with two free models), read
// and edited through GET/PATCH /api/routing/pool.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { freePortBlock } from "../testing/ports.ts";
import type { PoolEntry, PoolResponse } from "../../shared/routing.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const fake = (name: string) => join(SERVER_DIR, "testing", name);
const posixOnly = describe.skipIf(process.platform === "win32");

const FREE_MODELS = ["fixture/alpha-free", "fixture/beta-free"];
const INSTANCES = {
  claude: { driver: "claudeAgent", environment: {}, config: { cli: fake("fake-claude-cli.ts") } },
  codex: { driver: "codex", environment: {}, config: { cli: fake("fake-codex-app-server.ts") } },
  opencode: { driver: "opencodeGo", environment: { FAKE_ACP_MODELS: FREE_MODELS.join(",") }, config: { cli: fake("fake-acp-cli.ts") } },
};

posixOnly("GET/PATCH /api/routing/pool (fake Claude, Codex and no-login OpenCode)", () => {
  let child: ChildProcess;
  let home: string;
  let base = "";
  let stderr = "";

  beforeAll(async () => {
    for (const cli of ["fake-claude-cli.ts", "fake-codex-app-server.ts", "fake-acp-cli.ts"]) chmodSync(fake(cli), 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-routing-pool-"));
    mkdirSync(join(home, ".openmausbot"), { recursive: true });
    writeFileSync(join(home, ".openmausbot", "config.json"), JSON.stringify({ instances: INSTANCES, features: { routingSpine: true, enforcementAutoCheck: false } }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, OMB_LOOPBACK_TRUST: "owner", OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1) };
    if (process.env.PATH) env.PATH = process.env.PATH;
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) break;
      } catch {}
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }, 40_000);

  afterAll(async () => {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    if (home) await removeTempDir(home);
  });

  const pool = async (): Promise<PoolResponse> => {
    const res = await fetch(`${base}/api/routing/pool`);
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as PoolResponse;
  };
  const patch = (body: unknown) => fetch(`${base}/api/routing/pool`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const catalogs = async (): Promise<Record<string, string[]>> => {
    const { instances } = (await (await fetch(`${base}/api/instances`)).json()) as { instances: { instanceId: string; models: { options: { id: string }[] } }[] };
    return Object.fromEntries(instances.map((instance) => [instance.instanceId, instance.models.options.map((option) => option.id)]));
  };
  const of = (entries: PoolEntry[], instanceId: string) => entries.filter((entry) => entry.instanceId === instanceId);

  it("lists every model of every ready engine as offered: free or not, every model waits for the owner", async () => {
    const models = await catalogs();
    expect(models.opencode).toEqual(FREE_MODELS);
    await expect.poll(async () => (await pool()).entries.length, { timeout: 20_000 })
      .toBe(models.claude!.length + models.codex!.length + models.opencode!.length);
    const { entries } = await pool();
    for (const id of ["claude", "codex", "opencode"]) expect(of(entries, id).map((entry) => entry.model).sort()).toEqual([...models[id]!].sort());
    for (const entry of of(entries, "opencode")) expect(entry).toMatchObject({ tierSource: "suggested", status: "offered", addedReason: "seed", available: true });
    // No price in their catalogs: offered, with no tier until the owner admits them.
    for (const entry of [...of(entries, "claude"), ...of(entries, "codex")]) {
      expect(entry).toMatchObject({ tier: null, tierSource: "suggested", tierBasis: "no_price", status: "offered" });
    }
  }, 40_000);

  it("admits every offered model of one engine at the tier the owner gives, and none without one (S1 admission)", async () => {
    const before = await pool();
    const refused = await patch({ admitAll: { instanceId: "codex" } });
    expect(refused.status).toBe(400);
    expect(((await refused.json()) as { error: string }).error).toContain("no known price");
    expect((await patch({ admitAll: { instanceId: "codex", tier: 7 } })).status).toBe(400);
    const res = await patch({ admitAll: { instanceId: "codex", tier: "standard" } });
    expect(res.status, await res.clone().text()).toBe(200);
    const after = (await res.json()) as PoolResponse;
    expect(after.version).toBe(before.version + 1);
    for (const entry of of(after.entries, "codex")) expect(entry).toMatchObject({ status: "in_pool", tier: "standard", tierSource: "owner" });
    for (const entry of of(after.entries, "claude")) expect(entry).toMatchObject({ status: "offered" });
    expect((await patch({ admitAll: { instanceId: "codex", tier: "standard" } })).status).toBe(404);
  });

  it("stores the owner's admission rules: the PATCH's own sync admits what a new rule matches, and removing it takes nothing out", async () => {
    expect((await patch({ rules: { add: [{ instanceId: "opencode", tier: "gold" }] } })).status).toBe(400);
    expect((await patch({ rules: { add: [{ instanceId: "opencode", tier: "economy", priceSource: "guessed" }] } })).status).toBe(400);
    expect((await patch({ rules: { add: "everything" } })).status).toBe(400);
    expect((await patch({ rules: { remove: ["no-such-rule"] } })).status).toBe(404);
    expect((await pool()).rules).toEqual([]);
    const res = await patch({ rules: { add: [{ instanceId: "opencode", tier: "economy" }] } });
    expect(res.status, await res.clone().text()).toBe(200);
    const after = (await res.json()) as PoolResponse;
    expect(after.rules).toEqual([expect.objectContaining({ instanceId: "opencode", priceBasis: null, priceSource: null, auth: null, tier: "economy" })]);
    for (const entry of of(after.entries, "opencode")) expect(entry).toMatchObject({ status: "in_pool", tier: "economy", tierSource: "owner" });
    // Another engine's offered models are not the rule's.
    for (const entry of of(after.entries, "claude")) expect(entry).toMatchObject({ status: "offered" });
    const removed = await patch({ rules: { remove: [after.rules![0]!.id] } });
    expect(removed.status).toBe(200);
    const left = (await removed.json()) as PoolResponse;
    expect(left.rules).toEqual([]);
    for (const entry of of(left.entries, "opencode")) expect(entry).toMatchObject({ status: "in_pool" });
  });

  it("an owner's removal and tier survive a reseed and bump the version", async () => {
    const before = await pool();
    const [first, second] = of(before.entries, "claude");
    const res = await patch({ entries: [
      { instanceId: first!.instanceId, model: first!.model, status: "removed_by_owner" },
      { instanceId: second!.instanceId, model: second!.model, tier: "premium", status: "in_pool" },
    ] });
    expect(res.status, await res.clone().text()).toBe(200);
    const after = await pool();
    expect(after.version).toBe(before.version + 1);
    expect(after.entries.find((entry) => entry.model === first!.model && entry.instanceId === first!.instanceId)).toMatchObject({ status: "removed_by_owner" });
    expect(after.entries.find((entry) => entry.model === second!.model && entry.instanceId === second!.instanceId)).toMatchObject({ tier: "premium", tierSource: "owner", status: "in_pool" });
    // Every read reseeds; nothing the owner set moves.
    expect((await pool()).entries).toEqual(after.entries);
  });

  // A2: the engine's vendor arrives with the catalog; the owner's survives every refresh.
  it("takes the vendor the engine reports, and keeps the owner's vendor across reseeds", async () => {
    const before = await pool();
    // OpenCode names each model's provider (its providerID).
    for (const entry of of(before.entries, "opencode")) expect(entry).toMatchObject({ vendor: "fixture", vendorSource: "engine" });
    const [target] = of(before.entries, "codex");
    const res = await patch({ entries: [{ instanceId: target!.instanceId, model: target!.model, vendor: "vendor-own" }] });
    expect(res.status, await res.clone().text()).toBe(200);
    const after = await pool();
    expect(after.version).toBe(before.version + 1);
    const find = (entries: PoolEntry[]) => entries.find((entry) => entry.instanceId === target!.instanceId && entry.model === target!.model);
    expect(find(after.entries)).toMatchObject({ vendor: "vendor-own", vendorSource: "owner" });
    expect(find((await pool()).entries)).toMatchObject({ vendor: "vendor-own", vendorSource: "owner" });
    expect((await patch({ entries: [{ instanceId: target!.instanceId, model: target!.model, vendor: "two\nlines" }] })).status).toBe(400);
    // Null hands it back: the PATCH's own reseed fills in what the engine reports.
    const handedBack = await patch({ entries: [{ instanceId: target!.instanceId, model: target!.model, vendor: null }] });
    expect(handedBack.status).toBe(200);
    expect(find(((await handedBack.json()) as PoolResponse).entries)).toMatchObject({ vendor: target!.vendor, vendorSource: "engine" });
  });

  it("refuses an edit naming no entry, and an unknown tier", async () => {
    expect((await patch({ entries: [{ instanceId: "claude", model: "no-such-model" }] })).status).toBe(404);
    const [entry] = of((await pool()).entries, "codex");
    expect((await patch({ entries: [{ instanceId: entry!.instanceId, model: entry!.model, tier: "gold" }] })).status).toBe(400);
    expect((await patch("not an object")).status).toBe(400);
  });
});
