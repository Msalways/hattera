// P1-11 acceptance, end to end: the real harness server on a throwaway home
// with the routing spine on and a fake engine, read and edited through
// GET/PATCH /api/routing/roles. A bot's turn capability (minted through the
// fixture-only test route) is refused, so only the owner sets the lead's
// selection and its backups.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { admitOfferedModels } from "../testing/pool-admission.ts";
import { freePortBlock } from "../testing/ports.ts";
import type { PoolResponse, RolesResponse } from "../../shared/routing.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const fake = (name: string) => join(SERVER_DIR, "testing", name);
const posixOnly = describe.skipIf(process.platform === "win32");
const FREE_MODELS = ["fixture/alpha-free", "fixture/beta-free"];
const TEST_CAPABILITY_KEY = "routing-roles-fixture-capability-key";

posixOnly("GET/PATCH /api/routing/roles (fake no-login engine)", () => {
  let child: ChildProcess;
  let home: string;
  let base = "";
  let stderr = "";

  beforeAll(async () => {
    chmodSync(fake("fake-acp-cli.ts"), 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-routing-roles-"));
    mkdirSync(join(home, ".openmausbot"), { recursive: true });
    writeFileSync(join(home, ".openmausbot", "config.json"), JSON.stringify({
      instances: { free: { driver: "opencodeGo", environment: { FAKE_ACP_MODELS: FREE_MODELS.join(",") }, config: { cli: fake("fake-acp-cli.ts") } } },
      features: { routingSpine: true, enforcementAutoCheck: false },
    }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, OMB_LOOPBACK_TRUST: "owner", OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
      OMB_TEST_HARNESS: "1", OMB_TEST_INTERNAL_CAPABILITY_KEY: TEST_CAPABILITY_KEY };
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

  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const roles = async (): Promise<RolesResponse> => {
    const { status, body } = await api("GET", "/api/routing/roles");
    expect(status, JSON.stringify(body)).toBe(200);
    return body as RolesResponse;
  };
  const newBot = async (name: string): Promise<string> => {
    const created = (await api("POST", "/api/bots", {})).body.bot;
    expect((await api("PATCH", `/api/bots/${created.id}`, { name })).status).toBe(200);
    return created.id as string;
  };

  it("seeds the roles on the pool's tiers and binds the lead role to the Chief of Staff", async () => {
    const chief = await newBot("Chief");
    expect((await api("PATCH", `/api/bots/${chief}`, { chiefOfStaff: true })).status).toBe(200);
    const response = await roles();
    expect(response.tiers).toEqual(["economy", "standard", "premium"]);
    expect(response.roles.find((role) => role.roleId === "lead")).toMatchObject({ defaultTier: "premium", bots: [chief], botsSource: "default" });
    expect(response.roles.find((role) => role.roleId === "mechanical")).toMatchObject({ defaultTier: "economy", bots: [] });
  }, 30_000);

  it("round-trips a role and the lead's selection; refuses a role naming a model and a lead selection outside the pool", async () => {
    const worker = await newBot("Builder");
    let res = await api("PATCH", "/api/routing/roles", { roles: [{ roleId: "builder", defaultTier: "economy", bots: [worker] }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect((res.body as RolesResponse).roles.find((role) => role.roleId === "builder")).toMatchObject({ defaultTier: "economy", bots: [worker], botsSource: "owner" });
    expect((await api("PATCH", "/api/routing/roles", { roles: [{ roleId: "builder", model: FREE_MODELS[0] }] })).status).toBe(400);
    expect((await api("PATCH", "/api/routing/roles", { roles: [{ roleId: "builder", defaultTier: FREE_MODELS[0] }] })).status).toBe(400);

    await expect.poll(async () => ((await api("GET", "/api/routing/pool")).body as PoolResponse).entries.length, { timeout: 20_000 }).toBe(2);
    // Free or not, the models wait for the owner to admit them (model facts).
    await admitOfferedModels(base);
    res = await api("PATCH", "/api/routing/roles", { lead: { selection: { instanceId: "free", model: "fixture/not-offered" } } });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/not in the model pool/);
    expect(res.body.error).toContain(`free · ${FREE_MODELS[0]}`);
    res = await api("PATCH", "/api/routing/roles", { lead: { selection: { instanceId: "free", model: FREE_MODELS[0] }, backups: [{ instanceId: "free", model: FREE_MODELS[1] }] } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const { lead } = await roles();
    expect(lead.selection).toMatchObject({ instanceId: "free", model: FREE_MODELS[0], poolStatus: "in_pool", available: true });
    expect(lead.backups.map((backup) => backup.model)).toEqual([FREE_MODELS[1]]);
  }, 40_000);

  it("refuses a bot's internal capability with 403: only the owner route changes the lead's selection", async () => {
    const bot = await newBot("Mallory");
    const threadId = (await api("GET", "/api/bots?messages=0")).body.bots.find((candidate: { id: string }) => candidate.id === bot).threadId as string;
    const minted = await api("POST", "/api/testing/internal-capability", { botId: bot, threadId }, { "x-openmausbot-test-capability": TEST_CAPABILITY_KEY });
    expect(minted.status, JSON.stringify(minted.body)).toBe(201);
    const before = (await roles()).lead;
    const res = await api("PATCH", "/api/routing/roles", { lead: { selection: { instanceId: "free", model: FREE_MODELS[1] }, backups: [] } },
      { authorization: `Bearer ${minted.body.token}` });
    expect(res.status).toBe(403);
    expect((await roles()).lead).toEqual(before);
  }, 30_000);
});
