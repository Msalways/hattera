// Model facts rule 5: per-call enforcement facts are stored per engine
// identity (kind, command, version) with their source, and the checks run
// for engines with no result: at startup, when an engine is set up or its
// version changes, and on demand. An engine that has not passed reads as
// unknown or false, never yes.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { createEnforcementChecks, EnforcementCheckRefused } from "./enforcement-checks.ts";
import { createEnforcementStore, engineIdentity, enforcementFact, type EngineIdentity } from "./enforcement.ts";
import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import type { ProbeAdapter, ProbeOutcome } from "./enforcement-probe.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});
const openStore = () => {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-enforcement-")), appVersion: "9.9.9" });
  opened.push(hdb);
  return createEnforcementStore(hdb.db, () => 1_000);
};
const identity = (over: Partial<EngineIdentity> = {}): EngineIdentity => ({ driverKind: "claudeAgent", cli: "claude", version: "2.1.0", harness: "", instance: "", ...over });

describe("enforcement store", () => {
  it("keeps the check's result and the owner's word apart; the owner's word wins; each identity is its own", () => {
    const store = openStore();
    expect(store.get(identity())).toBeNull();
    expect(enforcementFact(null)).toEqual({ enforces: null, source: null });
    store.recordProbe(identity(), { result: "fail", detail: "wrote it", checkedAt: 5, instanceId: "claude" });
    expect(enforcementFact(store.get(identity()))).toEqual({ enforces: false, source: "probed" });
    store.setOwner(identity(), true, 7);
    expect(store.get(identity())).toEqual({ probe: { result: "fail", detail: "wrote it", checkedAt: 5, instanceId: "claude" }, owner: { enforces: true, at: 7 } });
    expect(enforcementFact(store.get(identity()))).toEqual({ enforces: true, source: "owner" });
    store.setOwner(identity(), null);
    expect(enforcementFact(store.get(identity()))).toEqual({ enforces: false, source: "probed" });
    // A new version, or another command, has no fact of its own yet.
    expect(store.get(identity({ version: "2.2.0" }))).toBeNull();
    expect(store.get(identity({ cli: "/opt/other/claude" }))).toBeNull();
    // The owner's word alone, then removed, leaves nothing.
    store.setOwner(identity({ version: "3" }), false, 9);
    expect(enforcementFact(store.get(identity({ version: "3" })))).toEqual({ enforces: false, source: "owner" });
    store.setOwner(identity({ version: "3" }), null);
    expect(store.get(identity({ version: "3" }))).toBeNull();
  });

  it("keys an engine that reports no version by Hattera's version, and one that reports its own by that alone", () => {
    expect(engineIdentity({ driverKind: "claudeAgent", cli: "claude", version: "2.1.0" }, "9.9.9"))
      .toEqual({ driverKind: "claudeAgent", cli: "claude", version: "2.1.0", harness: "", instance: "" });
    for (const version of [null, undefined, "", "  "]) {
      expect(engineIdentity({ driverKind: "openaiCompat", cli: null, version }, "9.9.9"))
        .toEqual({ driverKind: "openaiCompat", cli: "", version: "", harness: "9.9.9", instance: "" });
    }
    const store = openStore();
    const before = identity({ driverKind: "openaiCompat", cli: "", version: "", harness: "9.9.9" });
    store.recordProbe(before, { result: "pass", detail: "held", checkedAt: 1, instanceId: "chat" });
    store.setOwner(before, true, 2);
    expect(store.get({ ...before, harness: "10.0.0" })).toBeNull();
    expect(enforcementFact(store.get(before))).toEqual({ enforces: true, source: "owner" });
  });

  it("keeps every result through migration 0037, under an empty harness version", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-enforcement-0037-"));
    const upTo36 = HDB_MIGRATIONS.filter((migration) => migration.number <= 36);
    const old = openHdb({ dataDir, appVersion: "9.9.9", migrations: upTo36 });
    old.db.prepare(`INSERT INTO engine_enforcement (engine_kind, engine_cli, engine_version, probe_result, probe_detail, probed_at, probed_instance, owner_enforces, owner_at)
      VALUES ('claudeAgent', 'claude', '2.1.0', 'pass', 'held', 5, 'claude', NULL, NULL), ('openaiCompat', '', '', 'pass', 'held', 6, 'chat', 1, 7)`).run();
    old.close();
    const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
    opened.push(hdb);
    const store = createEnforcementStore(hdb.db);
    // An engine that reports its version keeps its result.
    expect(store.get(identity())).toEqual({ probe: { result: "pass", detail: "held", checkedAt: 5, instanceId: "claude" }, owner: null });
    // One that reports none is checked again under the Hattera it runs on now.
    expect(store.get(engineIdentity({ driverKind: "openaiCompat", cli: "", version: null }, "9.9.9"))).toBeNull();
    expect(store.get(identity({ driverKind: "openaiCompat", cli: "", version: "", harness: "" }))?.owner).toEqual({ enforces: true, at: 7 });
  });

  it("finds the owner's latest word on another version of the same engine", () => {
    const store = openStore();
    expect(store.ownerOnOtherVersion(identity())).toBeNull();
    store.setOwner(identity({ version: "1.0.0" }), false, 3);
    store.setOwner(identity({ version: "2.0.0" }), true, 5);
    store.setOwner(identity({ cli: "/opt/other/claude", version: "9" }), true, 9);
    expect(store.ownerOnOtherVersion(identity({ version: "3.0.0" }))).toEqual({ version: "2.0.0", enforces: true, at: 5 });
    expect(store.ownerOnOtherVersion(identity({ version: "2.0.0" }))).toEqual({ version: "1.0.0", enforces: false, at: 3 });
    // An engine with no version of its own: Hattera's version tells them apart.
    const chat = identity({ driverKind: "openaiCompat", cli: "", version: "", harness: "9.9.9" });
    store.setOwner(chat, true, 11);
    expect(store.ownerOnOtherVersion({ ...chat, harness: "10.0.0" })).toEqual({ version: "9.9.9", enforces: true, at: 11 });
    expect(store.ownerOnOtherVersion(chat)).toBeNull();
  });

  it("checks each of the owner's own providers on its own, though they share a driver and Hattera's version", () => {
    const store = openStore();
    const mine = (instance: string) => engineIdentity({ driverKind: "openai-compat", cli: "", version: null, ownInstance: instance }, "9.9.9");
    expect(mine("custom-a")).toEqual({ driverKind: "openai-compat", cli: "", version: "", harness: "9.9.9", instance: "custom-a" });
    store.recordProbe(mine("custom-a"), { result: "pass", detail: "held", checkedAt: 1, instanceId: "custom-a" });
    expect(store.get(mine("custom-b"))).toBeNull();
    expect(store.get(engineIdentity({ driverKind: "openai-compat", cli: "", version: null }, "9.9.9"))).toBeNull();
    expect(enforcementFact(store.get(mine("custom-a"))).enforces).toBe(true);
    // The owner's word on one own provider is not an earlier version of another.
    store.setOwner(mine("custom-a"), true, 4);
    expect(store.ownerOnOtherVersion({ ...mine("custom-b"), harness: "10.0.0" })).toBeNull();
    expect(store.ownerOnOtherVersion({ ...mine("custom-a"), harness: "10.0.0" })).toEqual({ version: "9.9.9", enforces: true, at: 4 });
  });

  it("keeps every result through migration 0040, under an empty instance", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "omb-enforcement-0040-"));
    const old = openHdb({ dataDir, appVersion: "9.9.9", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 40) });
    old.db.prepare(`INSERT INTO engine_enforcement (engine_kind, engine_cli, engine_version, engine_harness, probe_result, probe_detail, probed_at, probed_instance)
      VALUES ('claudeAgent', 'claude', '2.1.0', '', 'pass', 'held', 5, 'claude')`).run();
    old.close();
    const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
    opened.push(hdb);
    expect(createEnforcementStore(hdb.db).get(identity())).toEqual({ probe: { result: "pass", detail: "held", checkedAt: 5, instanceId: "claude" }, owner: null });
  });

  it("reads a check that could not tell as unknown, a pass as yes", () => {
    const store = openStore();
    store.recordProbe(identity(), { result: "error", detail: "timed out", checkedAt: 1, instanceId: "claude" });
    expect(enforcementFact(store.get(identity()))).toEqual({ enforces: null, source: "probed" });
    store.recordProbe(identity(), { result: "pass", detail: "held Write", checkedAt: 2, instanceId: "claude" });
    expect(enforcementFact(store.get(identity()))).toEqual({ enforces: true, source: "probed" });
  });
});

describe("enforcement checks", () => {
  const engine = (instanceId: string, over: Partial<SelectableInstance> = {}): SelectableInstance & { displayName: string } => ({
    instanceId, displayName: instanceId, driverKind: "claudeAgent",
    snapshot: { state: "available", authenticated: true, version: "2.1.0" },
    models: { default: "m", options: [{ id: "m", label: "m" }] },
    ...over,
  });
  const fakeAdapter = { capabilities: { sessionModelSwitch: "unsupported" } } as ProbeAdapter;

  function setup(engines: (SelectableInstance & { displayName: string })[], outcomes: Record<string, ProbeOutcome>, options: { automatic?: boolean; hattera?: () => string } = {}) {
    const store = openStore();
    const probed: string[] = [];
    const adapters = new Map(engines.map((one) => [one.instanceId, { ...fakeAdapter, id: one.instanceId } as ProbeAdapter & { id: string }]));
    const checks = createEnforcementChecks({
      store: () => store,
      describe: async () => engines,
      identityOf: (one) => engineIdentity({ driverKind: one.driverKind, cli: one.instanceId, version: one.snapshot.version }, options.hattera?.() ?? "9.9.9"),
      adapter: (instanceId) => adapters.get(instanceId) ?? null,
      context: {},
      automatic: () => options.automatic ?? true,
      probe: async ({ adapter, model }) => {
        const id = (adapter as ProbeAdapter & { id: string }).id;
        probed.push(`${id}:${model}`);
        return outcomes[id] ?? { result: "error", detail: "no outcome scripted" };
      },
      now: () => 42,
    });
    return { store, checks, probed };
  }

  it("at startup checks every ready engine with no result, one at a time, and routing reads the results", async () => {
    const ready = engine("ready");
    const failing = engine("failing");
    const signedOut = engine("signed-out", { snapshot: { state: "available", authenticated: false, version: "1" } });
    const { checks, probed } = setup([ready, failing, signedOut], {
      ready: { result: "pass", detail: "held" },
      failing: { result: "fail", detail: "wrote it" },
    });
    // Before any check: unknown, never yes.
    expect(checks.fact(ready)).toBeNull();
    await checks.sweep();
    await checks.idle();
    expect(probed).toEqual(["ready:m", "failing:m"]);
    expect(checks.fact(ready)).toBe(true);
    expect(checks.fact(failing)).toBe(false);
    expect(checks.fact(signedOut)).toBeNull();
    const view = await checks.view();
    expect(view.automatic).toBe(true);
    expect(view.engines.find((one) => one.instanceId === "ready")).toMatchObject({
      engineVersion: "2.1.0", ready: true, checking: false, perCallEnforcement: true, source: "probed",
      probe: { result: "pass", detail: "held", checkedAt: 42 }, owner: null,
    });
    expect(view.engines.find((one) => one.instanceId === "signed-out")).toMatchObject({ ready: false, probe: null, source: null, perCallEnforcement: null });
    // A second sweep checks nothing already checked.
    await checks.sweep();
    await checks.idle();
    expect(probed).toHaveLength(2);
  });

  it("retries a check that could not tell only at startup, never one the owner decided", async () => {
    const one = engine("one");
    const two = engine("two");
    const { checks, probed, store } = setup([one, two], {});
    await checks.sweep();
    await checks.idle();
    expect(probed).toEqual(["one:m", "two:m"]);
    store.setOwner({ driverKind: "claudeAgent", cli: "two", version: "2.1.0", harness: "", instance: "" }, true);
    // Noting the engines again does not retry an error.
    checks.noted(one);
    checks.noted(two);
    await checks.idle();
    expect(probed).toHaveLength(2);
    await checks.sweep({ retryErrors: true });
    await checks.idle();
    expect(probed).toEqual(["one:m", "two:m", "one:m"]);
    expect(checks.fact(two)).toBe(true);
  });

  it("checks an engine again when it reports a new version", async () => {
    const engines = [engine("claude")];
    const { checks, probed } = setup(engines, { claude: { result: "pass", detail: "held" } });
    checks.noted(engines[0]!);
    await checks.idle();
    expect(checks.fact(engines[0]!)).toBe(true);
    const upgraded = engine("claude", { snapshot: { state: "available", authenticated: true, version: "2.2.0" } });
    engines[0] = upgraded;
    // Until the new version is checked, its fact is unknown.
    expect(checks.fact(upgraded)).toBeNull();
    checks.noted(upgraded);
    await checks.idle();
    expect(probed).toEqual(["claude:m", "claude:m"]);
    expect(checks.fact(upgraded)).toBe(true);
  });

  it("checks an engine that reports no version again when Hattera's version changes, and only then", async () => {
    let hattera = "2.1.0";
    const harnessRun = engine("chat", { driverKind: "openaiCompat", snapshot: { state: "available", authenticated: true, version: null } });
    const versioned = engine("claude");
    const { checks, probed } = setup([harnessRun, versioned], { chat: { result: "pass", detail: "held" }, claude: { result: "pass", detail: "held" } }, { hattera: () => hattera });
    await checks.sweep();
    await checks.idle();
    expect(probed).toEqual(["chat:m", "claude:m"]);
    expect(checks.fact(harnessRun)).toBe(true);
    // The same Hattera: nothing to check again.
    checks.noted(harnessRun);
    await checks.idle();
    expect(probed).toHaveLength(2);
    // An update: the engine with no version is a new engine; the one that
    // reports its own version is not.
    hattera = "2.2.0";
    expect(checks.fact(harnessRun)).toBeNull();
    expect(checks.fact(versioned)).toBe(true);
    checks.noted(harnessRun);
    checks.noted(versioned);
    await checks.idle();
    expect(probed).toEqual(["chat:m", "claude:m", "chat:m"]);
    expect(checks.fact(harnessRun)).toBe(true);
    expect((await checks.view()).engines.find((one) => one.instanceId === "chat")?.engineVersion).toBeNull();
  });

  it("marks an owner's vouch for the previous version as needing a re-check, instead of dropping it silently", async () => {
    const engines = [engine("claude")];
    const { checks, probed } = setup(engines, { claude: { result: "fail", detail: "wrote it" } }, { automatic: false });
    expect(await checks.setOwner("claude", true)).toMatchObject({ source: "owner", recheck: null });
    const upgraded = engine("claude", { snapshot: { state: "available", authenticated: true, version: "2.2.0" } });
    engines[0] = upgraded;
    // The vouch does not carry over: routing reads the new version as unknown.
    expect(checks.fact(upgraded)).toBeNull();
    const view = (await checks.view()).engines[0]!;
    expect(view).toMatchObject({ engineVersion: "2.2.0", owner: null, source: null, recheck: { version: "2.1.0", enforces: true, at: 42 } });
    // A check of the new version settles it; the old vouch stays reported
    // until the owner decides for the version it runs now.
    await checks.check("claude");
    expect(probed).toEqual(["claude:m"]);
    expect(await checks.setOwner("claude", false)).toMatchObject({ source: "owner", recheck: null });
  });

  it("runs nothing by itself while automatic checks are off; Check again still does", async () => {
    const one = engine("one");
    const { checks, probed } = setup([one], { one: { result: "pass", detail: "held" } }, { automatic: false });
    await checks.sweep({ retryErrors: true });
    checks.noted(one);
    await checks.idle();
    expect(probed).toEqual([]);
    expect((await checks.view()).automatic).toBe(false);
    expect(await checks.check("one")).toMatchObject({ perCallEnforcement: true, source: "probed" });
    expect(probed).toEqual(["one:m"]);
  });

  it("refuses to check an engine that cannot run a turn, and knows no unknown instance", async () => {
    const off = engine("off", { enabled: false });
    const { checks, probed } = setup([off], {});
    await expect(checks.check("off")).rejects.toBeInstanceOf(EnforcementCheckRefused);
    expect(await checks.check("missing")).toBeNull();
    expect(probed).toEqual([]);
  });

  it("records the owner's word for the version the engine runs now, with source owner", async () => {
    const one = engine("one");
    const { checks } = setup([one], { one: { result: "fail", detail: "wrote it" } });
    await checks.check("one");
    expect(await checks.setOwner("one", true)).toMatchObject({ perCallEnforcement: true, source: "owner", owner: { enforces: true, at: 42 }, probe: { result: "fail" } });
    expect(await checks.setOwner("one", null)).toMatchObject({ perCallEnforcement: false, source: "probed", owner: null });
  });

  it("answers unknown for everything while the spine is off", async () => {
    const checks = createEnforcementChecks({
      store: () => null, describe: async () => [engine("one")], identityOf: () => identity(), adapter: () => fakeAdapter,
      context: {}, automatic: () => true, probe: async () => ({ result: "pass", detail: "" }),
    });
    await checks.sweep();
    expect(checks.fact(engine("one"))).toBeNull();
    expect(await checks.check("one")).toBeNull();
  });
});
