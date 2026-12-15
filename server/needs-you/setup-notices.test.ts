// Setup notices (model facts in Needs you): which pool entries and engines
// make an item, one per engine or model per condition, with the Settings spot
// it links to; and when each leaves, with the condition that made it.
import { describe, expect, it } from "vitest";

import type { EngineEnforcementView, PoolEntry } from "../../shared/routing.ts";
import { setupNotices, type SetupFacts } from "./setup-notices.ts";

function poolEntry(overrides: Partial<PoolEntry> & Pick<PoolEntry, "instanceId" | "model">): PoolEntry {
  return {
    variant: "", vendor: null, vendorSource: "engine", tier: "economy", tierSource: "owner", tierBasis: "owner", check: false,
    status: "in_pool", place: "host", addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null,
    auth: { value: "unknown", source: "unknown" }, admittedByRule: null, priceChange: null, modelChange: null, ...overrides,
  } as PoolEntry;
}

function engineView(overrides: Partial<EngineEnforcementView> & Pick<EngineEnforcementView, "instanceId">): EngineEnforcementView {
  return {
    driverKind: "kind-x", displayName: `Engine ${overrides.instanceId}`, engineVersion: "1.0.0", ready: true, checking: false,
    probe: null, owner: null, perCallEnforcement: null, source: null, ...overrides,
  };
}

const facts = (pool: PoolEntry[], engines: EngineEnforcementView[] = []): SetupFacts => ({
  pool, engines, engineName: (instanceId) => `Engine ${instanceId}`,
});

const refusal = (refusedAt: number, by: "observed" | "probed" = "observed") => ({
  auth: { value: "missing" as const, source: by },
  authEvidence: { refusedAt, lastCheck: null, checking: false },
});

describe("setup notices", () => {
  it("a hand-admitted model whose free price changed: one item per model, linked to its pool entry", () => {
    const items = setupNotices(facts([
      poolEntry({ instanceId: "oc", model: "big-pickle", priceChange: { from: "free", to: "metered", at: 500 } }),
      poolEntry({ instanceId: "oc", model: "big-pickle", variant: "high", priceChange: { from: "free", to: "metered", at: 400 } }),
      // Offered or removed: not in the pool, nothing to tell.
      poolEntry({ instanceId: "oc", model: "other", status: "offered", priceChange: { from: "free", to: "gone", at: 400 } }),
      poolEntry({ instanceId: "oc", model: "steady" }),
    ]));
    expect(items).toEqual([{
      id: "setup:price_change:oc:big-pickle:400",
      kind: "price_change",
      where: null,
      subject: { instanceId: "oc", engine: "Engine oc", model: "big-pickle", became: "metered" },
      link: "/?settings=routing#routing-pool-oc%2Fbig-pickle",
      createdAt: 400,
      mode: "both",
      blocking: true,
      durable: true,
    }]);
    expect(items[0]).not.toHaveProperty("botId");
  });

  it("a hand-admitted model whose name now runs another model: one item per model, linked to its pool entry, gone once the owner acts", () => {
    const changed = { from: "Fixture One", to: "Fixture Two", at: 600 };
    const items = setupNotices(facts([
      poolEntry({ instanceId: "cc", model: "alias", modelChange: changed }),
      poolEntry({ instanceId: "cc", model: "alias", variant: "high", modelChange: { ...changed, at: 650 } }),
      // A rule's entry the change sent back to offered waits on the pool page.
      poolEntry({ instanceId: "cc", model: "by-rule", status: "offered", modelChange: changed }),
      poolEntry({ instanceId: "cc", model: "steady" }),
    ]));
    expect(items).toEqual([{
      id: "setup:model_change:cc:alias:600",
      kind: "model_change",
      where: null,
      subject: { instanceId: "cc", engine: "Engine cc", model: "alias", ran: "Fixture One", runs: "Fixture Two" },
      link: "/?settings=routing#routing-pool-cc%2Falias",
      createdAt: 600,
      mode: "both",
      blocking: true,
      durable: true,
    }]);
    // Keep, a tier or removal clears the entry's modelChange (pool.ts).
    expect(setupNotices(facts([poolEntry({ instanceId: "cc", model: "alias" })]))).toEqual([]);
    // Moved again later: a new item, not the one the owner saw.
    expect(setupNotices(facts([poolEntry({ instanceId: "cc", model: "alias", modelChange: { from: "Fixture Two", to: "Fixture Three", at: 900 } })]))
      .map((item) => item.id)).toEqual(["setup:model_change:cc:alias:900"]);
  });

  it("a model whose sign-in a run or a check refused: one item per model; a catalog's own word is not a refusal", () => {
    const items = setupNotices(facts([
      poolEntry({ instanceId: "oc", model: "paid", ...refusal(700) }),
      poolEntry({ instanceId: "oc", model: "paid", variant: "high", ...refusal(700) }),
      poolEntry({ instanceId: "oc", model: "checked", ...refusal(800, "probed"),
        authEvidence: { refusedAt: 800, lastCheck: { outcome: "refused", detail: "401 from the provider", checkedAt: 800, automatic: true }, checking: false } }),
      poolEntry({ instanceId: "oc", model: "listed", auth: { value: "missing", source: "provider-listed" } }),
      poolEntry({ instanceId: "oc", model: "offered", status: "offered", ...refusal(700) }),
    ]));
    expect(items.map((item) => [item.id, item.kind, item.subject, item.link, item.createdAt, item.blocking, item.text])).toEqual([
      ["setup:sign_in_blocked:oc:paid:700", "sign_in_blocked", { instanceId: "oc", engine: "Engine oc", model: "paid" }, "/?settings=routing#routing-pool-oc%2Fpaid", 700, false, undefined],
      ["setup:sign_in_blocked:oc:checked:800", "sign_in_blocked", { instanceId: "oc", engine: "Engine oc", model: "checked" }, "/?settings=routing#routing-pool-oc%2Fchecked", 800, false, "401 from the provider"],
    ]);
  });

  it("an engine that can run and did not pass its permission check, while the owner has not decided for it", () => {
    const items = setupNotices(facts([], [
      engineView({ instanceId: "pi", probe: { result: "fail", detail: "wrote native.txt", checkedAt: 900 }, perCallEnforcement: false, source: "probed" }),
      engineView({ instanceId: "oc", engineVersion: null, probe: { result: "error", detail: "no tool call", checkedAt: 950 }, source: "probed" }),
      engineView({ instanceId: "claude", probe: { result: "pass", detail: "held", checkedAt: 900 }, perCallEnforcement: true, source: "probed" }),
      // Not checked yet: nothing failed.
      engineView({ instanceId: "new" }),
      // Cannot run now: it takes no role at all, and Settings folds it.
      engineView({ instanceId: "off", ready: false, probe: { result: "fail", detail: "", checkedAt: 900 } }),
      // The owner decided, either way.
      engineView({ instanceId: "vouched", probe: { result: "fail", detail: "", checkedAt: 900 }, owner: { enforces: true, at: 990 } }),
      engineView({ instanceId: "kept", probe: { result: "error", detail: "", checkedAt: 900 }, owner: { enforces: false, at: 990 } }),
      // Updated since the owner vouched: Re-check needed, checked or not.
      engineView({ instanceId: "updated", engineVersion: "2.0.0", recheck: { version: "1.0.0", enforces: true, at: 800 } }),
      engineView({ instanceId: "updated-failed", engineVersion: "2.0.0", probe: { result: "fail", detail: "wrote", checkedAt: 990 }, recheck: { version: "1.0.0", enforces: true, at: 800 } }),
      // Updated and passed since: nothing to decide.
      engineView({ instanceId: "updated-passed", engineVersion: "2.0.0", probe: { result: "pass", detail: "held", checkedAt: 990 }, recheck: { version: "1.0.0", enforces: true, at: 800 } }),
    ]));
    expect(items.map((item) => [item.id, item.subject, item.link, item.createdAt, item.blocking, item.text])).toEqual([
      ["setup:permission_check:pi:1.0.0:fail", { instanceId: "pi", engine: "Engine pi", check: "fail" }, "/?settings=routing#routing-enforcement-pi", 900, false, "wrote native.txt"],
      ["setup:permission_check:oc::error", { instanceId: "oc", engine: "Engine oc", check: "error" }, "/?settings=routing#routing-enforcement-oc", 950, false, "no tool call"],
      ["setup:permission_check:updated:2.0.0:unchecked", { instanceId: "updated", engine: "Engine updated", recheck: "1.0.0" }, "/?settings=routing#routing-enforcement-updated", 800, false, undefined],
      ["setup:permission_check:updated-failed:2.0.0:fail", { instanceId: "updated-failed", engine: "Engine updated-failed", check: "fail", recheck: "1.0.0" }, "/?settings=routing#routing-enforcement-updated-failed", 990, false, "wrote"],
    ]);
  });

  it("each item leaves when its condition clears, and the same condition read again keeps its id", () => {
    const changed = poolEntry({ instanceId: "oc", model: "beta", priceChange: { from: "free", to: "unknown", at: 100 } });
    const blocked = poolEntry({ instanceId: "oc", model: "paid", ...refusal(200) });
    const failed = engineView({ instanceId: "pi", probe: { result: "fail", detail: "wrote", checkedAt: 300 } });
    const ids = (f: SetupFacts) => setupNotices(f).map((item) => item.id);
    const before = ids(facts([changed, blocked], [failed]));
    expect(before).toHaveLength(3);

    // Read again, nothing moved (a re-check failing the same way): same ids.
    expect(ids(facts([changed, blocked], [{ ...failed, probe: { ...failed.probe!, checkedAt: 400 } }]))).toEqual(before);

    // Listed free again, or kept or removed by the owner: priceChange cleared.
    expect(ids(facts([{ ...changed, priceChange: null }, blocked], [failed]))).not.toContain(before[0]);
    expect(ids(facts([{ ...changed, status: "removed_by_owner" }, blocked], [failed]))).not.toContain(before[0]);
    // A run or a sign-in check got through: the refusal is gone.
    expect(ids(facts([changed, { ...blocked, auth: { value: "unknown", source: "unknown" }, authEvidence: { refusedAt: null, lastCheck: null, checking: false } }], [failed])))
      .not.toContain(before[1]);
    // The check passed, or the owner vouched for the engine.
    expect(ids(facts([changed, blocked], [{ ...failed, probe: { result: "pass", detail: "held", checkedAt: 500 } }]))).not.toContain(before[2]);
    expect(ids(facts([changed, blocked], [{ ...failed, owner: { enforces: true, at: 500 } }]))).not.toContain(before[2]);

    // The condition back later is a new item, not one the owner already saw.
    expect(ids(facts([{ ...changed, priceChange: { from: "free", to: "metered", at: 900 } }], []))).toEqual(["setup:price_change:oc:beta:900"]);
    expect(ids(facts([{ ...blocked, ...refusal(950) }], []))).toEqual(["setup:sign_in_blocked:oc:paid:950"]);
    expect(ids(facts([], [{ ...failed, engineVersion: "2.0.0" }]))).toEqual(["setup:permission_check:pi:2.0.0:fail"]);
  });
});
