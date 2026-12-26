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
import { perLevel, type PoolEntry, type PoolResponse } from "../../shared/routing.ts";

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

  it("lists every model of every ready engine", async () => {
    const models = await catalogs();
    expect(models.opencode).toEqual(FREE_MODELS);
    await expect.poll(async () => (await pool()).entries.length, { timeout: 20_000 })
      .toBe(models.claude!.length + models.codex!.length + models.opencode!.length);
    const { entries } = await pool();
    for (const id of ["claude", "codex", "opencode"]) expect(of(entries, id).map((entry) => entry.model).sort()).toEqual([...models[id]!].sort());
    for (const entry of of(entries, "opencode")) expect(entry).toMatchObject({ status: "offered", addedReason: "seed", available: true });
  }, 40_000);

  it("refuses the edits of the time before levels: tiers, admission and rules", async () => {
    const before = await pool();
    for (const body of [{ tiers: ["low", "high"] }, { admitAll: { instanceId: "codex", tier: "standard" } }, { rules: { add: [{ instanceId: "opencode", tier: "economy" }] } }, { premiumTargetShare: 0.2 }]) {
      const refused = await patch(body);
      expect(refused.status, JSON.stringify(body)).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toContain("Send { groups?");
    }
    expect((await pool()).version).toBe(before.version);
  });

  it("an owner's removal and level survive a reseed and bump the version", async () => {
    const before = await pool();
    const [first, second] = of(before.entries, "claude");
    const res = await patch({ entries: [
      { instanceId: first!.instanceId, model: first!.model, status: "removed_by_owner" },
      { instanceId: second!.instanceId, model: second!.model, level: "hard" },
    ] });
    expect(res.status, await res.clone().text()).toBe(200);
    const after = await pool();
    expect(after.version).toBe(before.version + 1);
    expect(after.entries.find((entry) => entry.model === first!.model && entry.instanceId === first!.instanceId)).toMatchObject({ status: "removed_by_owner" });
    expect(after.entries.find((entry) => entry.model === second!.model && entry.instanceId === second!.instanceId)).toMatchObject({ placedBy: "owner", status: "offered" });
    // Placed by hand while Hattera's draft was shown, it goes last in its
    // level and the rest of the draft is saved with it (the levels brief,
    // rules 14 and 19a): nothing the owner saw is dropped.
    const moved = [first!, second!];
    const kept = (keys: PoolResponse["groups"]["hard"]) => keys.filter((key) => !moved.some((entry) => entry.instanceId === key.instanceId && entry.model === key.model));
    expect(before.draft).not.toBeNull();
    expect(after.groups).toEqual(perLevel((level) => [...kept(before.draft!.groups[level]), ...(level === "hard" ? [{ instanceId: second!.instanceId, model: second!.model, variant: "" }] : [])]));
    expect([after.groupsBy, after.draft]).toEqual(["owner", null]);
    // Every read reseeds; nothing the owner set moves.
    const again = await pool();
    expect([again.version, again.groups, again.entries]).toEqual([after.version, after.groups, after.entries]);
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
    expect((await patch({ entries: [{ instanceId: entry!.instanceId, model: entry!.model, level: "gold" }] })).status).toBe(400);
    expect((await patch("not an object")).status).toBe(400);
  });
});
