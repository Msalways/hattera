// H-1 end to end on an isolated fixture with the routing spine on: a
// package that declares roles and folders imports as before (Ask, skills
// off, nothing bound, no folder) and answers with one setup to confirm; the
// admin's confirmation binds the roles through the same role store Settings
// uses, switches the skills on and sets the folders. A package without
// roles imports exactly as before, with nothing to confirm.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

import { launchVerificationServer } from "../scripts/control-hattera.ts";

const skill = (name: string) => ({ name, description: "Fixture instructions.", instructions: `---\nname: ${name}\ndescription: Fixture instructions.\n---\nFollow the factory.\n` });
const agent = (key: string, name: string, extra: Record<string, unknown>) => ({ key, name, appearance: { color: "cyan" }, approval: "ask", skills: ["delivery"], ...extra });
const factory = (agents: unknown[]) => ({
  format: "openmaus.package", version: 2,
  package: {
    id: "fixture-factory", release: "1.0.0", name: "Fixture factory", tagline: "A lead, a builder and a verifier.", summary: "Builds and verifies.",
    category: "Testing", author: { name: "Fixture" }, license: "MIT", outcomes: ["Verified changes."], setupMinutes: 5,
    requirements: { apps: [], capabilities: [] },
    team: { name: "Fixture factory", leader: "lead" },
    agents,
    skills: { version: 1, entries: [skill("delivery")] },
  },
});

it("a package's roles, skills and folders apply only after one admin confirmation; an old package imports as before", async () => {
  const fixture = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, [], undefined, { routingSpine: true, enforcementAutoCheck: false });
  const base = mkdtempSync(join(tmpdir(), "omb-import-setup-e2e-"));
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() as any };
  };
  const roleBots = async (roleId: string) => ((await call("GET", "/api/routing/roles")).body.roles as any[]).find((role) => role.roleId === roleId).bots as string[];
  const skillsOf = async (botId: string) => ((await call("GET", `/api/bots/${botId}/skills`)).body.skills as any[]).map((entry) => [entry.name, entry.enabled]);
  const botOf = async (botId: string) => ((await call("GET", "/api/bots?messages=0")).body.bots as any[]).find((bot) => bot.id === botId);
  try {
    const imported = await call("POST", "/api/teams/import", factory([
      agent("lead", "Atlas", { role: "lead" }),
      agent("builder", "Forge", { role: "builder", workingFolder: "slices/forge" }),
      agent("verifier", "Verity", { role: "verifier", workingFolder: "slices/verity" }),
    ]));
    expect(imported.status, JSON.stringify(imported.body)).toBe(201);
    const id = (name: string) => (imported.body.bots as any[]).find((bot) => bot.name === name).id as string;
    const [atlas, forge, verity] = [id("Atlas"), id("Forge"), id("Verity")];
    const setup = imported.body.setup;
    expect(setup).toMatchObject({ installId: imported.body.installId, lead: { botId: atlas, engineOffers: true, alreadyAtLeast: false } });
    expect(setup.roles.map((row: any) => [row.botName, row.roleId])).toEqual([["Forge", "builder"], ["Verity", "verifier"]]);
    expect(setup.skills.map((row: any) => row.botName)).toEqual(["Atlas", "Forge", "Verity"]);
    expect(setup.folders.map((row: any) => [row.botName, row.folder])).toEqual([["Forge", "slices/forge"], ["Verity", "slices/verity"]]);

    // Without the confirmation the import is as before: nothing bound, skills off, no folder, Ask.
    expect(await roleBots("builder")).toEqual([]);
    expect(await roleBots("verifier")).toEqual([]);
    expect(await skillsOf(forge)).toEqual([["delivery", false]]);
    expect((await botOf(forge)).cwd ?? null).toBeNull();
    for (const botId of [atlas, forge, verity]) expect((await botOf(botId)).approvalMode ?? "ask").toBe("ask");
    // The Chief already serves the lead role by default, so that row is not listed.
    expect(await roleBots("lead")).toContain(atlas);

    const confirmed = await call("POST", `/api/teams/imports/${setup.installId}/setup`, { folder: base });
    expect(confirmed.status, JSON.stringify(confirmed.body)).toBe(200);
    expect(await roleBots("builder")).toEqual([forge]);
    expect(await roleBots("verifier")).toEqual([verity]);
    for (const botId of [atlas, forge, verity]) expect(await skillsOf(botId)).toEqual([["delivery", true]]);
    expect((await botOf(forge)).cwd).toBe(join(base, "slices/forge"));
    expect((await botOf(verity)).cwd).toBe(join(base, "slices/verity"));
    expect(existsSync(join(base, "slices/forge"))).toBe(true);
    // The lead stays on its own level: its option was left unticked.
    expect((await botOf(atlas)).approvalMode ?? "ask").toBe("ask");
    expect((await call("GET", `/api/teams/imports/${setup.installId}/setup`)).body.setup).toBeNull();
    expect((await call("POST", `/api/teams/imports/${setup.installId}/setup`, {})).status).toBe(409);

    // An older package (no roles, no folders) imports as before, with nothing to confirm.
    const old = await call("POST", "/api/teams/import", factory([agent("lead", "Atlas", {}), agent("builder", "Forge", {})]));
    expect(old.status, JSON.stringify(old.body)).toBe(201);
    expect(old.body.setup).toBeNull();
    const oldForge = (old.body.bots as any[]).find((bot) => bot.name.startsWith("Forge")).id;
    expect(await skillsOf(oldForge)).toEqual([["delivery", false]]);
    expect(await roleBots("builder")).toEqual([forge]);
  } finally {
    await fixture.close();
    rmSync(base, { recursive: true, force: true });
  }
}, 120_000);
