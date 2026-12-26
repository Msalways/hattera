// P1-11 acceptance tests: role tiers, bot roles, and the lead's constant
// selection and backup list, through GET/PATCH /api/routing/roles over a real
// hattera.db in a temporary data folder. Engines are plain SelectableInstance
// records with neutral names (routing code and its tests name no engine).
// "Seed data contains no model, vendor or engine literal" is the P1-02 rule:
// pnpm check:model-literals guards server/routing/ and the 0006 seed.
import { mkdtempSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import { json, readBody } from "../harness/http.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import type { RequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { createRoutingRolesRoutes } from "../routes/routing-roles.ts";
import type { RolesResponse } from "../../shared/routing.ts";
import { createModelChangeLedger, type ModelChangeLedger } from "./model-changes.ts";
import { createPoolStore, PoolEditError, type PoolStore } from "./pool.ts";
import { createRoleStore, type RoleStore } from "./roles.ts";
import { admitOfferedInStore } from "../testing/pool-admission.ts";

const opened: Hdb[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const hdb of opened.splice(0)) hdb.close();
});

function engine(instanceId: string, models: string[], overrides: Partial<SelectableInstance> = {}): SelectableInstance {
  const options = models.map((id) => ({ id, label: id }));
  return { instanceId, driverKind: `${instanceId}-driver`, snapshot: { state: "available", authenticated: true }, models: { default: options[0]?.id ?? "", options }, ...overrides };
}

const ENGINES = [engine("account-a", ["a-one", "a-two"]), engine("account-b", ["b-one"])];
const BOTS = new Set(["chief", "ada", "grace"]);
const BOT_BEARER = "Bearer bot-turn-capability";

interface Fixture {
  base: string;
  pool: PoolStore;
  roles: RoleStore;
  modelChanges: ModelChangeLedger;
}

async function serve(options: { scopes?: RequestAuth["scopes"]; spineOff?: boolean } = {}): Promise<Fixture> {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-roles-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const modelChanges = createModelChangeLedger(hdb);
  const roles = createRoleStore(hdb, modelChanges);
  const pool = createPoolStore(hdb, Date.now, { tiersNamedElsewhere: () => roles.tiersInUse() });
  pool.sync(ENGINES);
  admitOfferedInStore(pool, ENGINES);
  const routes = [createRoutingRolesRoutes({
    spine: () => (options.spineOff ? null : { pool, roles }),
    describe: async () => ENGINES,
    facts: (instanceId) => (ENGINES.some((candidate) => candidate.instanceId === instanceId) ? { effortLevels: ["low", "high"], variants: [] } : null),
    botExists: (botId) => BOTS.has(botId),
    chiefBotIds: () => ["chief"],
    fromBot: (req: IncomingMessage) => req.headers.authorization === BOT_BEARER,
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const auth = { kind: "loopback", scopes: options.scopes ?? ["admin", "client"] } as RequestAuth;
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { from: "inline routes" });
    } catch (error) {
      json(res, 500, { error: String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, pool, roles, modelChanges };
}

const get = async (base: string): Promise<RolesResponse> => {
  const res = await fetch(`${base}/api/routing/roles`);
  expect(res.status, await res.clone().text()).toBe(200);
  return (await res.json()) as RolesResponse;
};
const patch = (base: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}/api/routing/roles`, {
  method: "PATCH", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
});
const role = (response: RolesResponse, roleId: string) => response.roles.find((candidate) => candidate.roleId === roleId);

describe("role tiers, bot roles and the lead's selection (P1-11)", () => {
  it("seeds the six roles, the general role (A6) and the knowledge role (K-04) as tiers taken from the pool's own labels, never a model", async () => {
    const { base } = await serve();
    const response = await get(base);
    expect(response.tiers).toEqual(["economy", "standard", "premium"]);
    expect(response.roles.map((candidate) => [candidate.roleId, candidate.defaultTier])).toEqual([
      ["builder", "standard"], ["designer", "standard"], ["general", "standard"], ["knowledge", "economy"], ["lead", "premium"], ["mechanical", "economy"], ["planner", "premium"],
      ["verifier", "standard"],
    ]);
    // A bot with no role routes as the general role: the standard tier, on any tier.
    expect(role(response, "general")).toMatchObject({ allowedTiers: ["economy", "standard", "premium"], highRiskTiers: [], diversity: [], bots: [], source: "seed" });
    // Knowledge work: the cheapest tier first, any tier allowed, one call with no session.
    expect(role(response, "knowledge")).toMatchObject({ allowedTiers: ["economy", "standard", "premium"], highRiskTiers: [], diversity: [], required: { oneShot: true }, bots: [], source: "seed" });
    // Review roles: the middle tier, the top one only for a high-risk brief.
    expect(role(response, "verifier")).toMatchObject({
      allowedTiers: ["economy", "standard"], highRiskTiers: ["premium"],
      diversity: [{ differentFrom: "builder", level: "vendor", required: false }], source: "seed",
    });
    expect(role(response, "builder")).toMatchObject({ allowedTiers: ["economy", "standard", "premium"], highRiskTiers: [] });
    // Each role's level is its default tier's, against the general role's (0103).
    expect(Object.fromEntries(response.roles.map((seeded) => [seeded.roleId, seeded.level]))).toEqual({ builder: "normal", designer: "normal", general: "normal", knowledge: "easy", lead: "hard", mechanical: "easy", planner: "hard", verifier: "normal" });
    for (const seeded of response.roles) expect(Object.keys(seeded).sort()).toEqual(
      ["allowedTiers", "assurance", "bots", "botsSource", "defaultTier", "diversity", "highRiskTiers", "level", "mayDelegate", "outputSchema", "required", "roleId", "source", "updatedAt", "version", "writerClass"],
    );
  });

  it("seeds each role's writer class; the owner may change it; a new role writes unless told otherwise (P2-23)", async () => {
    const { base } = await serve();
    expect(Object.fromEntries((await get(base)).roles.map((candidate) => [candidate.roleId, candidate.writerClass]))).toEqual({
      builder: "writer", mechanical: "writer", designer: "reader", verifier: "reader", lead: "none", planner: "none", general: "none", knowledge: "none",
    });
    expect((await patch(base, { roles: [{ roleId: "designer", writerClass: "writer" }, { roleId: "scribe", defaultTier: "standard", allowedTiers: ["standard"] },
      { roleId: "auditor", defaultTier: "standard", allowedTiers: ["standard"], writerClass: "reader" }] })).status).toBe(200);
    const after = await get(base);
    expect([role(after, "designer")?.writerClass, role(after, "scribe")?.writerClass, role(after, "auditor")?.writerClass]).toEqual(["writer", "writer", "reader"]);
    // Binding a bot keeps the class.
    expect((await patch(base, { roles: [{ roleId: "auditor", bots: ["ada"] }] })).status).toBe(200);
    expect(role(await get(base), "auditor")?.writerClass).toBe("reader");
    expect((await patch(base, { roles: [{ roleId: "builder", writerClass: "sometimes" }] })).status).toBe(400);
  });

  it("lists a role's definition versions through the route; a definition edit through PATCH writes the next one (P2-16)", async () => {
    const { base } = await serve();
    expect((await patch(base, { roles: [{ roleId: "verifier", mayDelegate: true }] })).status).toBe(200);
    const response = await fetch(`${base}/api/routing/roles/verifier/versions`);
    expect(response.status).toBe(200);
    const body = await response.json() as { roleId: string; versions: { version: number; mayDelegate: boolean; createdBy: string }[] };
    expect(body.roleId).toBe("verifier");
    expect(body.versions.map((version) => [version.version, version.mayDelegate, version.createdBy])).toEqual([[1, false, "seed"], [2, true, "owner"]]);
    expect(role(await get(base), "verifier")).toMatchObject({ version: 2, mayDelegate: true });
    expect((await fetch(`${base}/api/routing/roles/nobody/versions`)).status).toBe(404);
    expect((await patch(base, { roles: [{ roleId: "verifier", outputSchema: "free_text" }] })).status).toBe(400);
  });

  it("binds the lead role to the Chief of Staff until the owner binds it", async () => {
    const { base } = await serve();
    expect(role(await get(base), "lead")).toMatchObject({ bots: ["chief"], botsSource: "default" });
    expect(role(await get(base), "builder")).toMatchObject({ bots: [], botsSource: "none" });
    expect((await patch(base, { roles: [{ roleId: "lead", bots: ["ada"] }] })).status).toBe(200);
    expect(role(await get(base), "lead")).toMatchObject({ bots: ["ada"], botsSource: "owner" });
    expect((await patch(base, { roles: [{ roleId: "lead", bots: [] }] })).status).toBe(200);
    expect(role(await get(base), "lead")).toMatchObject({ bots: [], botsSource: "owner" });
  });

  it("round-trips roles and tiers through the API, and creates a new role", async () => {
    const { base } = await serve();
    const res = await patch(base, { roles: [
      { roleId: "builder", defaultTier: "economy", allowedTiers: ["economy", "standard"], highRiskTiers: ["premium"], bots: ["ada", "grace"],
        required: { images: true, minContext: 100_000, toolScope: "mcp" } },
      { roleId: "reviewer", defaultTier: "standard", allowedTiers: ["standard"], diversity: [{ differentFrom: "builder", level: "account", required: true }] },
    ] });
    expect(res.status, await res.clone().text()).toBe(200);
    const after = await get(base);
    expect(role(after, "builder")).toMatchObject({
      defaultTier: "economy", allowedTiers: ["economy", "standard"], highRiskTiers: ["premium"], bots: ["ada", "grace"], botsSource: "owner",
      required: { images: true, minContext: 100_000, toolScope: "mcp" }, source: "owner",
    });
    expect(role(after, "reviewer")).toMatchObject({ defaultTier: "standard", allowedTiers: ["standard"], highRiskTiers: [], bots: [], source: "owner" });
    expect(await get(base)).toEqual(after);
  });

  it("refuses a role that names a model, an unknown tier, a default outside its tiers, or an unknown bot", async () => {
    const { base } = await serve();
    const refused = async (body: unknown, status: number, pattern: RegExp) => {
      const res = await patch(base, body);
      expect(res.status).toBe(status);
      expect(((await res.json()) as { error: string }).error).toMatch(pattern);
    };
    await refused({ roles: [{ roleId: "builder", model: "a-one" }] }, 400, /model|unrecognized|send/i);
    await refused({ roles: [{ roleId: "builder", selection: { instanceId: "account-a", model: "a-one" } }] }, 400, /send/i);
    await refused({ roles: [{ roleId: "builder", defaultTier: "a-one" }] }, 400, /a-one is not a tier; the tiers are economy, standard, premium/);
    await refused({ roles: [{ roleId: "builder", allowedTiers: ["economy", "a-two"] }] }, 400, /a-two is not a tier/);
    await refused({ roles: [{ roleId: "builder", defaultTier: "premium", allowedTiers: ["economy"] }] }, 400, /default tier premium is not one of its allowed tiers/);
    await refused({ roles: [{ roleId: "verifier", highRiskTiers: ["standard"] }] }, 400, /already allowed/);
    await refused({ roles: [{ roleId: "builder", bots: ["nobody"] }] }, 404, /no bot nobody/);
    await refused({ roles: [{ roleId: "fresh-role", defaultTier: "standard" }] }, 400, /new role fresh-role needs defaultTier and allowedTiers/);
    await refused({ roles: [{ roleId: "Bad Id", defaultTier: "standard", allowedTiers: ["standard"] }] }, 400, /send/i);
    await refused({ roles: [{ roleId: "verifier", diversity: [{ differentFrom: "verifier", level: "vendor", required: true }] }] }, 400, /differ from itself/);
    // Nothing above changed anything.
    expect(role(await get(base), "builder")).toMatchObject({ defaultTier: "standard", source: "seed" });
  });

  it("refuses to drop a pool tier a role still names", async () => {
    const { pool } = await serve();
    expect(() => pool.patch({ tiers: ["economy", "standard"] })).toThrow(PoolEditError);
    expect(() => pool.patch({ tiers: ["economy", "standard"] })).toThrow(/premium/);
  });

  it("sets the lead's selection and ordered backups through the owner route", async () => {
    const { base } = await serve();
    expect((await get(base)).lead).toEqual({ selection: null, backups: [], updatedAt: null });
    const res = await patch(base, { lead: {
      selection: { instanceId: "account-a", model: "a-two", effort: "high" },
      backups: [{ instanceId: "account-b", model: "b-one" }, { instanceId: "account-a", model: "a-one", effort: "low" }],
    } });
    expect(res.status, await res.clone().text()).toBe(200);
    const { lead } = await get(base);
    expect(lead.selection).toEqual({ instanceId: "account-a", model: "a-two", effort: "high", poolStatus: "in_pool", available: true });
    expect(lead.backups.map((backup) => `${backup.instanceId}/${backup.model}`)).toEqual(["account-b/b-one", "account-a/a-one"]);
    expect(lead.updatedAt).toEqual(expect.any(Number));
  });

  it("records each change of the lead's selection or a backup position as one person row in the ModelChange ledger (P1-09)", async () => {
    const { base, modelChanges } = await serve();
    const A_ONE = { instanceId: "account-a", model: "a-one" };
    const A_TWO = { instanceId: "account-a", model: "a-two" };
    const B_ONE = { instanceId: "account-b", model: "b-one" };
    expect((await patch(base, { lead: { selection: A_TWO, backups: [B_ONE] } })).status).toBe(200);
    const rows = (from = 0) => modelChanges.list({ scope: "lead" }).slice(from).map(({ scopeId, from: before, to, source, actor }) => ({ scopeId, from: before, to, source, actor }));
    expect(rows()).toEqual([
      { scopeId: "selection", from: null, to: A_TWO, source: "person", actor: "person" },
      { scopeId: "backup-1", from: null, to: B_ONE, source: "person", actor: "person" },
    ]);
    // The same lead again changes nothing and records nothing; a new
    // selection with one more backup records the two positions that moved.
    expect((await patch(base, { lead: { selection: A_TWO, backups: [B_ONE] } })).status).toBe(200);
    expect(rows(2)).toEqual([]);
    expect((await patch(base, { lead: { selection: A_ONE, backups: [B_ONE, A_TWO] } })).status).toBe(200);
    expect(rows(2)).toEqual([
      { scopeId: "selection", from: A_TWO, to: A_ONE, source: "person", actor: "person" },
      { scopeId: "backup-2", from: null, to: A_TWO, source: "person", actor: "person" },
    ]);
    // Clearing the lead ends every position. A refused edit records nothing.
    expect((await patch(base, { lead: { selection: null } })).status).toBe(200);
    expect(rows(4)).toEqual([
      { scopeId: "selection", from: A_ONE, to: null, source: "person", actor: "person" },
      { scopeId: "backup-1", from: B_ONE, to: null, source: "person", actor: "person" },
      { scopeId: "backup-2", from: A_TWO, to: null, source: "person", actor: "person" },
    ]);
    expect((await patch(base, { lead: { selection: { instanceId: "account-a", model: "not-a-model" } } })).status).toBe(409);
    expect(modelChanges.list({ scope: "lead" })).toHaveLength(7);
    expect(modelChanges.list().every((row) => row.scope === "lead")).toBe(true);
  });

  it("refuses a lead selection that is not in the pool, with the pool's alternatives", async () => {
    const { base, pool } = await serve();
    let res = await patch(base, { lead: { selection: { instanceId: "account-a", model: "not-a-model" } } });
    expect(res.status).toBe(409);
    let error = ((await res.json()) as { error: string }).error;
    expect(error).toMatch(/account-a · not-a-model cannot be used: it is not in the model pool/);
    expect(error).toMatch(/account-a · a-one/);
    expect(error).toMatch(/account-b · b-one/);
    // A removed entry is out of the pool too, and so is a backup.
    pool.patch({ entries: [{ instanceId: "account-b", model: "b-one", status: "removed_by_owner" }] });
    res = await patch(base, { lead: { selection: { instanceId: "account-a", model: "a-one" }, backups: [{ instanceId: "account-b", model: "b-one" }] } });
    expect(res.status).toBe(409);
    error = ((await res.json()) as { error: string }).error;
    expect(error).toMatch(/backup 1, account-b · b-one cannot be used: the owner removed it from the model pool/);
    expect(error).not.toMatch(/- account-b · b-one/);
    // Effort the engine does not take, a duplicate, and nothing changed.
    expect((await patch(base, { lead: { selection: { instanceId: "account-a", model: "a-one", effort: "max" } } })).status).toBe(400);
    expect((await patch(base, { lead: { selection: { instanceId: "account-a", model: "a-one" }, backups: [{ instanceId: "account-a", model: "a-one" }] } })).status).toBe(400);
    expect((await get(base)).lead.selection).toBeNull();
  });

  it("lets only the owner change the lead's selection: a bot's capability call and a client session are refused with 403", async () => {
    const { base } = await serve();
    const body = { lead: { selection: { instanceId: "account-a", model: "a-one" } } };
    const fromBot = await patch(base, body, { authorization: BOT_BEARER });
    expect(fromBot.status).toBe(403);
    expect(((await fromBot.json()) as { error: string }).error).toMatch(/only the owner/i);
    expect((await patch(base, { roles: [{ roleId: "builder", defaultTier: "economy" }] }, { authorization: BOT_BEARER })).status).toBe(403);
    const client = await serve({ scopes: ["client"] });
    expect((await patch(client.base, body)).status).toBe(403);
    expect((await get(base)).lead.selection).toBeNull();
  });

  it("answers 409 while the routing spine is off", async () => {
    const { base } = await serve({ spineOff: true });
    expect((await fetch(`${base}/api/routing/roles`)).status).toBe(409);
  });
});

describe("binding one bot from Needs you (reviewer lookup 4.3, S13) and the verifier's class (S15)", () => {
  const bind = (base: string, roleId: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}/api/routing/roles/${roleId}/bots`, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });

  it("adds one binding and keeps every other, so a Settings edit open at the same time loses nothing; a second bind changes nothing", async () => {
    const { base } = await serve();
    expect((await patch(base, { roles: [{ roleId: "verifier", bots: ["ada"] }] })).status).toBe(200);
    const res = await bind(base, "verifier", { botId: "grace" });
    expect([res.status, await res.json()]).toEqual([200, { roleId: "verifier", botId: "grace", added: true }]);
    expect(await (await bind(base, "verifier", { botId: "grace" })).json()).toEqual({ roleId: "verifier", botId: "grace", added: false });
    expect(role(await get(base), "verifier")).toMatchObject({ bots: ["ada", "grace"], botsSource: "owner" });
  });

  it("is the owner's: a bot's capability and a client session are refused; a bad body, an unknown bot or role, the lead role and a spine that is off are refused", async () => {
    const { base, roles } = await serve();
    expect((await bind(base, "verifier", { botId: "ada" }, { authorization: BOT_BEARER })).status).toBe(403);
    expect((await bind((await serve({ scopes: ["client"] })).base, "verifier", { botId: "ada" })).status).toBe(403);
    expect((await bind(base, "verifier", {})).status).toBe(400);
    expect((await bind(base, "verifier", { botId: "nobody" })).status).toBe(404);
    expect((await bind(base, "nosuchrole", { botId: "ada" })).status).toBe(404);
    expect((await bind(base, "lead", { botId: "ada" })).status).toBe(409);
    expect((await bind((await serve({ spineOff: true })).base, "verifier", { botId: "ada" })).status).toBe(409);
    expect(roles.list({ chiefBotIds: ["chief"] }).find((found) => found.roleId === "verifier")!.bots).toEqual([]);
  });

  it("refuses an edit that makes the verifier write, through the owner route", async () => {
    const { base } = await serve();
    const res = await patch(base, { roles: [{ roleId: "verifier", writerClass: "writer" }] });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("writer class stays reader");
    expect(role(await get(base), "verifier")?.writerClass).toBe("reader");
  });
});
