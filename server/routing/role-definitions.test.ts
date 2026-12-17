// P2-16 acceptance tests: RoleDefinition v1. Versions are append-only, the
// current one is the highest, a run records the version it started with, and
// 0066 carries 0029's writer classes over. Each test opens hattera.db in its
// own temporary data folder. Neutral placeholders only: routing code and its
// tests name no engine, vendor or model.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { createDelegations } from "./delegate.ts";
import { createModelChangeLedger } from "./model-changes.ts";
import { createRoleStore, type RoleEditContext, type RoleStore } from "./roles.ts";
import { createRunStore, type RunStore } from "./runs.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function open(dataDir = mkdtempSync(join(tmpdir(), "omb-role-defs-")), migrations = HDB_MIGRATIONS): { hdb: Hdb; roles: RoleStore; runs: RunStore; dataDir: string } {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9", migrations });
  opened.push(hdb);
  return { hdb, roles: createRoleStore(hdb, createModelChangeLedger(hdb)), runs: createRunStore(hdb), dataDir };
}

const selection = { instanceId: "instance-a", model: "model-y" } as const;
const READ = { chiefBotIds: ["chief"] };

function editContext(roles: RoleStore): RoleEditContext {
  const tiers = [...new Set(roles.list(READ).flatMap((role) => role.allowedTiers))];
  return { tiers, botExists: () => true };
}

describe("role definitions (P2-16)", () => {
  it("carries every role over as version 1 with 0029's writer class; only the lead may delegate; one result shape", () => {
    const { hdb, roles } = open();
    const definitions = Object.fromEntries(roles.list(READ).map((role) => [role.roleId, [role.version, role.writerClass, role.mayDelegate, role.outputSchema]]));
    expect(definitions).toEqual({
      builder: [1, "writer", false, "submit_result"],
      designer: [1, "reader", false, "submit_result"],
      general: [1, "none", false, "submit_result"],
      knowledge: [1, "none", false, "submit_result"],
      lead: [1, "none", true, "submit_result"],
      mechanical: [1, "writer", false, "submit_result"],
      planner: [1, "none", false, "submit_result"],
      verifier: [1, "reader", false, "submit_result"],
    });
    expect(roles.versions("builder").map((version) => version.createdBy)).toEqual(["seed"]);
    // The class has one home: role_policy no longer carries it.
    const policyColumns = (hdb.db.prepare("PRAGMA table_info(role_policy)").all() as { name: string }[]).map((column) => column.name);
    expect(policyColumns).not.toContain("writer_class");
  });

  it("keeps a role the owner made before 0066 with the writer class they gave it", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-role-defs-"));
    const before = open(dataDir, HDB_MIGRATIONS.filter((migration) => migration.number < 66));
    before.hdb.db.prepare(`INSERT INTO role_policy (role_id, default_tier, allowed_tiers_json, high_risk_tiers_json, diversity_json, required_json,
      writer_class, bots_set_by_owner, source, created_at, updated_at) VALUES ('auditor', 'standard', '["standard"]', '[]', '[]', '{}', 'reader', 0, 'owner', 1, 1)`).run();
    before.hdb.close();
    opened.splice(opened.indexOf(before.hdb), 1);
    const { roles } = open(dataDir);
    expect(roles.versions("auditor")).toEqual([expect.objectContaining({ version: 1, writerClass: "reader", mayDelegate: false, createdBy: "owner" })]);
  });

  it("writes a new version when the owner changes the definition, and none for a routing-only edit", () => {
    const { roles } = open();
    const context = editContext(roles);
    roles.patchRoles([{ roleId: "designer", allowedTiers: roles.get("designer", READ)!.allowedTiers.slice(0, 2), defaultTier: roles.get("designer", READ)!.allowedTiers[0]! }], context);
    expect(roles.get("designer", READ)!.version).toBe(1);
    roles.patchRoles([{ roleId: "designer", writerClass: "writer" }], context);
    roles.patchRoles([{ roleId: "designer", mayDelegate: true }], context);
    // Saying the same thing again is not a new version.
    roles.patchRoles([{ roleId: "designer", writerClass: "writer", mayDelegate: true }], context);
    expect(roles.versions("designer").map((version) => [version.version, version.writerClass, version.mayDelegate, version.createdBy])).toEqual([
      [1, "reader", false, "seed"],
      [2, "writer", false, "owner"],
      [3, "writer", true, "owner"],
    ]);
    expect(roles.get("designer", READ)).toMatchObject({ version: 3, writerClass: "writer", mayDelegate: true });
    // A new role starts at version 1 with the strict defaults.
    roles.patchRoles([{ roleId: "scribe", defaultTier: context.tiers[0]!, allowedTiers: [context.tiers[0]!] }], context);
    expect(roles.versions("scribe")).toEqual([expect.objectContaining({ version: 1, writerClass: "writer", mayDelegate: false, outputSchema: "submit_result", createdBy: "owner" })]);
  });

  it("refuses updates and deletes of definition history", () => {
    const { hdb } = open();
    expect(() => hdb.db.prepare("UPDATE role_definitions SET writer_class = 'none' WHERE role_id = 'builder'").run()).toThrow(/append-only/);
    expect(() => hdb.db.prepare("DELETE FROM role_definitions WHERE role_id = 'builder'").run()).toThrow(/append-only/);
  });

  it("runs keep the version they started with; an edit applies from the next run, and a redo keeps its run's version", () => {
    const { roles, runs } = open();
    const first = runs.create({ kind: "delegation", requested: selection, selectionSource: "router_top", roleId: "builder", botId: "bot-1", threadId: "t-1", sessionKey: "t-1" });
    expect(first.roleVersion).toBe(1);
    roles.patchRoles([{ roleId: "builder", writerClass: "reader" }], editContext(roles));
    const second = runs.create({ kind: "delegation", requested: selection, selectionSource: "router_top", roleId: "builder", botId: "bot-2", threadId: "t-2", sessionKey: "t-2" });
    expect([runs.get(first.id)!.roleVersion, second.roleVersion]).toEqual([1, 2]);
    runs.transition(first.id, "running");
    runs.transition(first.id, "failed", { failureClass: "engine_error" });
    const redo = runs.retryWith(first.id, { requested: { instanceId: "instance-b", model: "model-z" }, selectionSource: "recovery" });
    expect(redo.roleVersion).toBe(1);
    // A run without a role, or naming a role nobody defined, records none.
    expect(runs.create({ kind: "lead_turn", requested: selection, selectionSource: "lead" }).roleVersion).toBeNull();
    expect(runs.create({ kind: "delegation", requested: selection, selectionSource: "lead", roleId: "nobody", threadId: "t-3", sessionKey: "t-3" }).roleVersion).toBeNull();
  });

  it("delegate with a reader role records that role version on the run", () => {
    const { roles, runs } = open();
    const delegations = createDelegations(runs, () => false);
    const run = delegations.open({ botId: "bot-1", roleId: "verifier", threadId: "t-verify", requested: selection, audience: ["owner"] });
    expect(run.roleVersion).toBe(1);
    const recorded = roles.versions("verifier").find((version) => version.version === run.roleVersion);
    expect(recorded?.writerClass).toBe("reader");
  });
});
