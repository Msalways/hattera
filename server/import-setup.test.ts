// H-1: the one confirmation after a package import, on in-memory stand-ins
// for the store, the skills and the role store, and through its route with
// an admin, a client-only session and a bot's turn capability.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { BotLevels } from "./approve-for-me.ts";
import { json, readBody } from "./harness/http.ts";
import { applyImportSetup, ImportSetupError, planImportSetup, type ImportSetupDeps } from "./import-setup.ts";
import { requiredScope, type RequestAuth } from "./request-auth.ts";
import { createImportSetupRoutes } from "./routes/import-setup.ts";
import { dispatchRoutes } from "./routes/table.ts";
import type { BotRecord } from "./store.ts";
import type { InstalledPackageMetadata } from "../shared/wire.ts";
import type { RolePatch, RolePolicy } from "../shared/routing.ts";
import { DOING_ASSURANCE } from "./routing/assurance.ts";

const temps: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const INSTALL = "install-1";
const role = (roleId: string, bots: string[] = []): RolePolicy => ({
  roleId, defaultTier: "standard", writerClass: roleId === "builder" ? "writer" : roleId === "lead" ? "none" : "reader", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE, allowedTiers: ["standard"],
  highRiskTiers: [], diversity: [], required: {}, bots, botsSource: bots.length ? "owner" : "none", source: "seed", updatedAt: 1,
});

interface World {
  bots: BotRecord[];
  skills: Map<string, Array<{ name: string; enabled: boolean }>>;
  roles: RolePolicy[] | null;
  raised: string[];
  driverKind: Record<string, string>;
  deps: ImportSetupDeps;
}

/** Atlas (lead), Forge (builder, folder slices/forge) and Verity (verifier),
 * as a file import left them: on Ask, skills off, nothing bound. Otto was
 * here before and already serves the builder role. */
function world(options: { spineOff?: boolean; suggested?: boolean; computer?: BotRecord["computer"]; leadEngine?: string } = {}): World {
  const suggested = options.suggested ?? true;
  const pkg = (agentKey: string, extra: Partial<InstalledPackageMetadata>): InstalledPackageMetadata => ({
    id: "factory", name: "Factory", release: "2.1.1", requiredApps: [], source: "file", installId: INSTALL, agentKey, ...(suggested ? extra : {}),
  });
  const bot = (id: string, name: string, extra: Partial<BotRecord> = {}): BotRecord => ({ id, name, ...extra }) as BotRecord;
  const bots = [
    bot("otto", "Otto"),
    bot("atlas", "Atlas", { chiefOfStaff: true, computer: options.computer ?? "off", installedPackage: pkg("lead", { suggestedRole: "lead", packageSkills: ["design-to-delivery"] }) }),
    bot("forge", "Forge", { installedPackage: pkg("builder", { suggestedRole: "builder", suggestedFolder: "slices/forge", packageSkills: ["design-to-delivery", "gates"] }) }),
    bot("verity", "Verity", { installedPackage: pkg("verifier", { suggestedRole: "verifier", suggestedFolder: "slices/verity", packageSkills: ["gates"] }) }),
  ];
  const skills = new Map([
    ["atlas", [{ name: "design-to-delivery", enabled: false }]],
    ["forge", [{ name: "design-to-delivery", enabled: false }, { name: "gates", enabled: false }]],
    ["verity", [{ name: "gates", enabled: false }]],
  ]);
  const state: World = {
    bots, skills, raised: [],
    roles: options.spineOff ? null : [role("lead"), role("builder", ["otto"]), role("verifier"), role("designer")],
    driverKind: { atlas: options.leadEngine ?? "claudeAgent" },
    deps: undefined as unknown as ImportSetupDeps,
  };
  state.deps = {
    bots: () => state.bots,
    skills: (botId) => state.skills.get(botId) ?? [],
    setSkillEnabled: (botId, name, enabled) => {
      const skill = state.skills.get(botId)?.find((candidate) => candidate.name === name);
      if (!skill) return { error: "no such skill" };
      skill.enabled = enabled;
      return skill;
    },
    roles: () => state.roles,
    bindRoles: (patches: readonly RolePatch[]) => {
      for (const patch of patches) state.roles!.find((candidate) => candidate.roleId === patch.roleId)!.bots = [...patch.bots!];
    },
    levels: (record): BotLevels => ({ id: record.id, name: record.name, mode: record.approvalMode ?? "ask", threadModes: [], driverKind: state.driverKind[record.id],
      local: record.computer === "local", confirming: false }),
    raiseToApproveForMe: (botId) => {
      state.raised.push(botId);
      state.bots.find((candidate) => candidate.id === botId)!.approvalMode = "auto";
    },
    patchBot: (botId, patch) => {
      const index = state.bots.findIndex((candidate) => candidate.id === botId);
      state.bots[index] = { ...state.bots[index]!, ...patch };
    },
    leadRole: "lead",
  };
  return state;
}
const botsOf = (state: World, roleId: string) => state.roles!.find((candidate) => candidate.roleId === roleId)!.bots;
const base = () => {
  const dir = mkdtempSync(join(tmpdir(), "omb-import-setup-"));
  temps.push(dir);
  return dir;
};

describe("the import's setup plan (H-1)", () => {
  it("lists role bindings, skills still off, folders and the lead; nothing is applied by listing it", () => {
    const state = world();
    const plan = planImportSetup(state.deps, INSTALL)!;
    expect(plan.roles).toEqual([
      { botId: "atlas", botName: "Atlas", roleId: "lead", unknownRole: false, spineOff: false, alreadyBound: false, current: [] },
      { botId: "forge", botName: "Forge", roleId: "builder", unknownRole: false, spineOff: false, alreadyBound: false, current: ["Otto"] },
      { botId: "verity", botName: "Verity", roleId: "verifier", unknownRole: false, spineOff: false, alreadyBound: false, current: [] },
    ]);
    expect(plan.skills).toEqual([
      { botId: "atlas", botName: "Atlas", names: ["design-to-delivery"] },
      { botId: "forge", botName: "Forge", names: ["design-to-delivery", "gates"] },
      { botId: "verity", botName: "Verity", names: ["gates"] },
    ]);
    expect(plan.folders).toEqual([{ botId: "forge", botName: "Forge", folder: "slices/forge" }, { botId: "verity", botName: "Verity", folder: "slices/verity" }]);
    expect(plan.lead).toEqual({ botId: "atlas", botName: "Atlas", engineOffers: true, alreadyAtLeast: false, local: false });
    expect(botsOf(state, "builder")).toEqual(["otto"]);
    expect([...state.skills.values()].flat().every((skill) => !skill.enabled)).toBe(true);
  });

  it("a package that declares no roles or folders has nothing to confirm, even with skills: it imports as before", () => {
    const state = world({ suggested: false });
    for (const bot of state.bots) if (bot.installedPackage) bot.installedPackage.packageSkills = ["gates"];
    expect(planImportSetup(state.deps, INSTALL)).toBeNull();
    expect(planImportSetup(state.deps, "no-such-install")).toBeNull();
    expect(planImportSetup(state.deps, "../etc")).toBeNull();
  });

  it("with the routing spine off, roles are listed as not settable and skipped; skills and folders still apply", () => {
    const state = world({ spineOff: true });
    const plan = planImportSetup(state.deps, INSTALL)!;
    expect(plan.roles.every((row) => row.spineOff)).toBe(true);
    const folder = base();
    const result = applyImportSetup(state.deps, INSTALL, { folder });
    expect(result.bound).toEqual([]);
    expect(result.skillsOn).toHaveLength(3);
    expect(result.folders.map((entry) => entry.cwd)).toEqual([join(folder, "slices/forge"), join(folder, "slices/verity")]);
  });
});

describe("confirming the import's setup (H-1)", () => {
  it("one confirmation binds every role, turns the skills on, makes and sets the folders, and is not offered again", () => {
    const state = world();
    const folder = base();
    const result = applyImportSetup(state.deps, INSTALL, { folder });
    // Otto keeps the builder role: replacing needs the person's own yes.
    expect(botsOf(state, "builder")).toEqual(["otto", "forge"]);
    expect(botsOf(state, "verifier")).toEqual(["verity"]);
    expect(botsOf(state, "lead")).toEqual(["atlas"]);
    expect(result.bound).toEqual([
      { botId: "atlas", roleId: "lead", replaced: [] }, { botId: "forge", roleId: "builder", replaced: [] }, { botId: "verity", roleId: "verifier", replaced: [] },
    ]);
    expect([...state.skills.values()].flat().every((skill) => skill.enabled)).toBe(true);
    for (const [botId, sub] of [["forge", "slices/forge"], ["verity", "slices/verity"]] as const) {
      expect(state.bots.find((bot) => bot.id === botId)!.cwd).toBe(join(folder, sub));
      expect(existsSync(join(folder, sub))).toBe(true);
    }
    // Imported bots stay on their own level unless the lead option is ticked.
    expect(state.raised).toEqual([]);
    expect(result.leadRaised).toBe(false);
    expect(planImportSetup(state.deps, INSTALL)).toBeNull();
    expect(() => applyImportSetup(state.deps, INSTALL, {})).toThrow(expect.objectContaining({ status: 409 }));
  });

  it("replaces a role's current bots only for the roles the person names", () => {
    const state = world();
    const result = applyImportSetup(state.deps, INSTALL, { replaceRoles: ["builder"] });
    expect(botsOf(state, "builder")).toEqual(["forge"]);
    expect(result.bound.find((row) => row.roleId === "builder")).toEqual({ botId: "forge", roleId: "builder", replaced: ["otto"] });
    // No folder chosen: folders stay unset.
    expect(state.bots.find((bot) => bot.id === "forge")!.cwd).toBeUndefined();
    expect(() => applyImportSetup(world().deps, INSTALL, { replaceRoles: ["designer"] })).toThrow(ImportSetupError);
  });

  it("puts the lead on Approve for me only when ticked, only where its engine has a reviewer, and on this computer only after the warning", () => {
    const ticked = world();
    expect(applyImportSetup(ticked.deps, INSTALL, { leadApproveForMe: true }).leadRaised).toBe(true);
    expect(ticked.raised).toEqual(["atlas"]);

    const local = world({ computer: "local" });
    expect(planImportSetup(local.deps, INSTALL)!.lead).toMatchObject({ local: true });
    expect(() => applyImportSetup(local.deps, INSTALL, { leadApproveForMe: true })).toThrow(/acknowledgeLocalAuto/);
    // A refusal changes nothing.
    expect(botsOf(local, "builder")).toEqual(["otto"]);
    expect([...local.skills.values()].flat().some((skill) => skill.enabled)).toBe(false);
    expect(applyImportSetup(local.deps, INSTALL, { leadApproveForMe: true, acknowledgeLocalAuto: true }).leadRaised).toBe(true);

    const noReviewer = world({ leadEngine: "geminiAgent" });
    expect(planImportSetup(noReviewer.deps, INSTALL)!.lead).toMatchObject({ engineOffers: false });
    expect(() => applyImportSetup(noReviewer.deps, INSTALL, { leadApproveForMe: true })).toThrow(/no reviewer/);
    expect(noReviewer.raised).toEqual([]);
  });

  it("refuses a folder that does not exist, and a suggested folder that would leave the chosen one", () => {
    const state = world();
    expect(() => applyImportSetup(state.deps, INSTALL, { folder: join(base(), "missing") })).toThrow(/doesn't exist/);
    const escaping = world();
    escaping.bots[2] = { ...escaping.bots[2]!, installedPackage: { ...escaping.bots[2]!.installedPackage!, suggestedFolder: "../../outside" } };
    expect(() => applyImportSetup(escaping.deps, INSTALL, { folder: base() })).toThrow(/plain relative folder/);
    expect(botsOf(escaping, "builder")).toEqual(["otto"]);
  });
});

describe("the setup route (H-1)", () => {
  async function serve(scopes: RequestAuth["scopes"], state = world(), working = false) {
    const routes = [createImportSetupRoutes({
      setup: () => state.deps,
      fromBot: (req: IncomingMessage) => req.headers.authorization === "Bearer bot-turn",
      widenRefused: () => working,
    })];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const auth = { kind: "loopback", scopes } as RequestAuth;
      if (!(await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody }))) json(res, 404, {});
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/teams/imports/${INSTALL}/setup`;
  }
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("is an admin route: a client session and a bot are refused and nothing changes; an admin confirms", async () => {
    expect(requiredScope("POST", `/api/teams/imports/${INSTALL}/setup`)).toBe("admin");
    expect(requiredScope("GET", `/api/teams/imports/${INSTALL}/setup`)).toBe("admin");
    const state = world();
    const client = await serve(["client"], state);
    expect((await post(client, {})).status).toBe(403);
    expect((await fetch(client)).status).toBe(403);
    const admin = await serve(["admin", "client"], state);
    expect((await post(admin, {}, { authorization: "Bearer bot-turn" })).status).toBe(403);
    expect(botsOf(state, "verifier")).toEqual([]);
    const plan = await (await fetch(admin)).json() as { setup: { roles: unknown[] } };
    expect(plan.setup.roles).toHaveLength(3);
    expect((await post(admin, { leadApproveForMe: "yes" })).status).toBe(400);
    const confirmed = await post(admin, { replaceRoles: ["builder"] });
    expect(confirmed.status, await confirmed.clone().text()).toBe(200);
    expect(botsOf(state, "builder")).toEqual(["forge"]);
    expect(((await (await fetch(admin)).json()) as { setup: unknown }).setup).toBeNull();
  });

  it("while a bot works, a confirmation that cannot prove a person made it is refused", async () => {
    const state = world();
    const url = await serve(["admin", "client"], state, true);
    expect((await post(url, {})).status).toBe(409);
    expect([...state.skills.values()].flat().some((skill) => skill.enabled)).toBe(false);
  });
});
