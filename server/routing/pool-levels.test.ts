// The owner's levels in the pool store (pool.ts, migration 0103): what an
// install that exists gets, what is in use before the owner has saved any,
// saving them whole or one entry by hand, and who placed what. Two accounts
// at least throughout. Neutral names (P1-02).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import { HDB_MIGRATIONS } from "../hdb/migrations/index.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { LEVEL_TEXT_MAX, LEVELS, perLevel, type Level, type PoolGroups, type PoolKey, type PoolResponse } from "../../shared/routing.ts";
import { saveLevels } from "../testing/pool-admission.ts";
import { LEVEL_TEXT } from "./levels.ts";
import { createPoolStore, PoolEditError, type PoolStore } from "./pool.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});
const tempDir = () => mkdtempSync(join(tmpdir(), "omb-levels-"));
function openPool(dataDir = tempDir()): PoolStore {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
  opened.push(hdb);
  return createPoolStore(hdb);
}
const engine = (instanceId: string, models: string[], preferred = models[0] ?? ""): SelectableInstance => ({
  instanceId, driverKind: `${instanceId}-driver`, snapshot: { state: "available", authenticated: true, billing: "subscription" }, models: { default: preferred, options: models.map((id) => ({ id, label: id })) },
});
const ONE = engine("one", ["big", "mid", "small"], "mid");
const TWO = engine("two", ["large", "medium"]);
const BOTH = [ONE, TWO];
const key = (instanceId: string, model: string): PoolKey => ({ instanceId, model, variant: "" });
/** The levels that hold something, as "account/model". */
const shown = (groups: PoolGroups) => Object.fromEntries(LEVELS.filter((level) => groups[level].length).map((level) => [level, groups[level].map((item) => `${item.instanceId}/${item.model}`)]));
const placed = (pool: PoolResponse) => Object.fromEntries(pool.entries.map((entry) => [`${entry.instanceId}/${entry.model}`, entry.placedBy]));
const groups = (levels: Partial<Record<Level, PoolKey[]>>): PoolGroups => perLevel((level) => levels[level] ?? []);
const synced = () => {
  const pool = openPool();
  pool.sync(BOTH);
  return pool;
};

describe("before the owner has saved levels", () => {
  it("each account's own default model is normal work, in the order the accounts were added, and they are Hattera's", () => {
    const list = synced().list(BOTH);
    expect([list.groupsBy, shown(list.groups)]).toEqual(["hattera", { normal: ["one/mid", "two/large"] }]);
    // Added first stays first, however the engines are listed.
    const pool = openPool();
    pool.sync([TWO]);
    pool.sync(BOTH);
    expect(shown(pool.list(BOTH).groups)).toEqual({ normal: ["two/large", "one/mid"] });
  });

  it("the same again when the owner empties every level: ordinary, never an error", () => {
    const pool = synced();
    saveLevels(pool, BOTH, { hard: [["one", "big"]] });
    expect(pool.list(BOTH).groupsBy).toBe("owner");
    saveLevels(pool, BOTH, {});
    expect([pool.list(BOTH).groupsBy, shown(pool.list(BOTH).groups)]).toEqual(["hattera", { normal: ["one/mid", "two/large"] }]);
  });

  it("a removed default is left out", () => {
    const pool = synced();
    pool.patch({ entries: [{ ...key("one", "mid"), status: "removed_by_owner" }] });
    expect(shown(pool.list(BOTH).groups)).toEqual({ normal: ["two/large"] });
  });
});

describe("saving the levels", () => {
  it("takes entries of any provider into any level, each in its own order; any level may be empty, normal too", () => {
    const pool = synced();
    const before = pool.version();
    saveLevels(pool, BOTH, { extra_hard: [["two", "large"], ["one", "big"]], very_easy: [["one", "small"], ["two", "medium"]] });
    const list = pool.list(BOTH);
    expect([list.groupsBy, list.version, shown(list.groups)]).toEqual(["owner", before + 1, { extra_hard: ["two/large", "one/big"], very_easy: ["one/small", "two/medium"] }]);
  });

  it("refuses levels made from a list that has changed, with 409", () => {
    const pool = synced();
    const { version } = pool.list(BOTH);
    const status = (work: () => unknown) => {
      try {
        work();
      } catch (error) {
        return error instanceof PoolEditError ? error.status : error;
      }
      return 200;
    };
    pool.patch({ entries: [{ ...key("one", "small"), status: "removed_by_owner" }] });
    expect(status(() => pool.patch({ groups: groups({ normal: [key("one", "mid")] }), version }, BOTH))).toBe(409);
    expect(status(() => pool.patch({ groups: groups({ normal: [key("one", "small")] }) }, BOTH))).toBe(409);
    expect(status(() => pool.patch({ groups: groups({ normal: [key("one", "nowhere")] }) }, BOTH))).toBe(409);
    expect(status(() => pool.patch({ groups: groups({ normal: [key("one", "mid")] }), version: pool.version() }, BOTH))).toBe(200);
  });

  it("refuses what is not the five levels, or an entry in two of them, with 400, and changes nothing", () => {
    const pool = synced();
    const before = pool.list(BOTH);
    for (const bad of [{ normal: [] }, { ...groups({}), sometimes: [] }, groups({ hard: [key("one", "mid")], easy: [key("one", "mid")] }), { ...groups({}), hard: [{ model: "mid" }] }]) {
      expect(() => pool.patch({ groups: bad as PoolGroups }, BOTH)).toThrow(expect.objectContaining({ status: 400 }));
    }
    expect(pool.list(BOTH)).toEqual(before);
  });

  it("keeps apart what Hattera placed and what the owner moved: moving one entry makes that one theirs, not those it passed", () => {
    const dataDir = tempDir();
    const old = openHdb({ dataDir, appVersion: "3.1.0", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 102) });
    const insert = old.db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, tier, tier_source, tier_basis, status, place, added_at, added_reason, updated_at)
      VALUES (?, ?, '', 'standard', 'owner', 'owner', 'in_pool', 'host', ?, 'seed', 1)`);
    [["one", "big"], ["one", "mid"], ["two", "large"], ["two", "medium"]].forEach(([instanceId, model], index) => insert.run(instanceId!, model!, index));
    old.close();
    const pool = openPool(dataDir);
    expect(shown(pool.list(BOTH).groups)).toEqual({ normal: ["one/big", "one/mid", "two/large", "two/medium"] });
    // Accepted as it is: still Hattera's places, in the owner's levels.
    pool.patch({ groups: pool.list(BOTH).groups }, BOTH);
    expect(pool.list(BOTH).groupsBy).toBe("owner");
    expect(new Set(Object.values(placed(pool.list(BOTH))))).toEqual(new Set(["hattera"]));
    // The last of three goes first; one is taken out.
    saveLevels(pool, BOTH, { normal: [["two", "medium"], ["one", "big"], ["one", "mid"]] });
    expect(placed(pool.list(BOTH))).toEqual({ "one/big": "hattera", "one/mid": "hattera", "two/large": "owner", "two/medium": "owner" });
    // One goes to another level; two change places, and either may have moved.
    pool.patch({ entries: [{ ...key("two", "large"), level: "hard" }] }, BOTH);
    saveLevels(pool, BOTH, { hard: [["two", "large"]], normal: [["two", "medium"], ["one", "mid"], ["one", "big"]] });
    expect(new Set(Object.values(placed(pool.list(BOTH))))).toEqual(new Set(["owner"]));
  });
});

describe("one entry by hand", () => {
  it("goes last in the level it is put in, or out of every level; the place is the owner's, and work keeps the entries it ran on", () => {
    const pool = synced();
    pool.patch({ entries: [{ ...key("two", "medium"), level: "normal" }] }, BOTH);
    expect(shown(pool.list(BOTH).groups)).toEqual({ normal: ["one/mid", "two/large", "two/medium"] });
    expect(placed(pool.list(BOTH))).toMatchObject({ "one/mid": "hattera", "two/medium": "owner", "one/big": null });
    pool.patch({ entries: [{ ...key("one", "mid"), level: null }] }, BOTH);
    expect(shown(pool.list(BOTH).groups)).toEqual({ normal: ["two/large", "two/medium"] });
    expect(placed(pool.list(BOTH))["one/mid"]).toBe("owner");
    // Placed where it stands: it stays there, as the owner's.
    pool.patch({ entries: [{ ...key("two", "large"), level: "normal" }] }, BOTH);
    expect(shown(pool.list(BOTH).groups)).toEqual({ normal: ["two/large", "two/medium"] });
    expect(() => pool.patch({ entries: [{ ...key("two", "large"), level: "huge" as Level }] }, BOTH)).toThrow(/level is one of/);
  });

  it("removed, it leaves its level; restored, it is usable at once and stands in none", () => {
    const pool = synced();
    saveLevels(pool, BOTH, { hard: [["one", "big"], ["two", "large"]] });
    pool.patch({ entries: [{ ...key("one", "big"), status: "removed_by_owner" }] });
    expect(shown(pool.list(BOTH).groups)).toEqual({ hard: ["two/large"] });
    pool.patch({ entries: [{ ...key("one", "big"), status: "in_pool" }] });
    expect(shown(pool.list(BOTH).groups)).toEqual({ hard: ["two/large"] });
    expect(pool.list(BOTH).entries.find((entry) => entry.model === "big")).toMatchObject({ usable: true, whyNot: null });
  });
});

describe("removed models brought back into a level", () => {
  it("by one edit each stand where that edit puts them, also after every model was removed", () => {
    const pool = synced();
    const all = BOTH.flatMap((account) => account.models.options.map((option) => key(account.instanceId, option.id)));
    saveLevels(pool, BOTH, { normal: [["one", "mid"], ["two", "large"]] });
    pool.patch({ entries: all.map((entry) => ({ ...entry, status: "removed_by_owner" as const })) }, BOTH);
    expect(shown(pool.list(BOTH).groups)).toEqual({});
    pool.patch({ entries: [
      { ...key("one", "small"), level: "easy", status: "in_pool" }, { ...key("two", "large"), level: "normal", status: "in_pool" }, { ...key("one", "big"), level: "hard", status: "in_pool" },
      { ...key("one", "mid"), status: "removed_by_owner" },
    ] }, BOTH);
    pool.sync(BOTH);
    expect(shown(pool.list(BOTH).groups)).toEqual({ hard: ["one/big"], normal: ["two/large"], easy: ["one/small"] });
    expect(() => pool.patch({ entries: [{ ...key("one", "mid"), level: "normal" }] }, BOTH)).toThrow("restore it first");
  });
});

describe("a model nobody admitted", () => {
  it("is usable at once; one that comes later is marked new until it is placed, and moves nothing", () => {
    const pool = synced();
    expect(pool.list(BOTH).entries.every((entry) => entry.usable && !entry.isNew)).toBe(true);
    saveLevels(pool, BOTH, { normal: [["one", "mid"], ["two", "large"]] });
    const later = [engine("one", ["big", "mid", "small", "newest"], "mid"), TWO];
    pool.sync(later);
    const list = pool.list(later);
    expect(list.entries.filter((entry) => entry.isNew).map((entry) => [entry.model, entry.usable])).toEqual([["newest", true]]);
    expect(shown(list.groups)).toEqual({ normal: ["one/mid", "two/large"] });
    pool.patch({ entries: [{ ...key("one", "newest"), level: "hard" }] }, later);
    expect(pool.list(later).entries.some((entry) => entry.isNew)).toBe(false);
  });

  it("one an engine no longer lists keeps its place and cannot run", () => {
    const pool = synced();
    saveLevels(pool, BOTH, { normal: [["one", "mid"], ["two", "large"]] });
    const without = [engine("one", ["big"]), TWO];
    pool.sync(without);
    expect(shown(pool.list(without).groups)).toEqual({ normal: ["one/mid", "two/large"] });
    expect(pool.list(without).entries.find((entry) => entry.model === "mid")).toMatchObject({ usable: false, whyNot: "unavailable" });
  });
});

describe("what each level is for", () => {
  it("is Hattera's text until the owner writes their own, and again when they empty it", () => {
    const pool = synced();
    expect(pool.list(BOTH).levelText).toEqual(LEVEL_TEXT);
    pool.patch({ levelText: { hard: " anything that touches payments " } });
    expect(pool.list(BOTH).levelText).toEqual({ ...LEVEL_TEXT, hard: "anything that touches payments" });
    pool.patch({ levelText: { hard: "" } });
    expect(pool.list(BOTH).levelText).toEqual(LEVEL_TEXT);
    for (const bad of [{ hard: "x".repeat(LEVEL_TEXT_MAX + 1) }, { hard: "two\nlines" }, { huge: "x" }]) expect(() => pool.patch({ levelText: bad as Record<Level, string> })).toThrow(expect.objectContaining({ status: 400 }));
  });
});

describe("migration 0103 on installs that exist", () => {
  interface OldRow {
    at: string;
    tier: string | null;
    status?: string;
    source?: "owner" | "suggested";
    rule?: string;
  }
  function upgraded(rows: readonly OldRow[], prepare: (hdb: Hdb) => void = () => {}): PoolStore {
    const dataDir = tempDir();
    const old = openHdb({ dataDir, appVersion: "3.1.0", migrations: HDB_MIGRATIONS.filter((migration) => migration.number < 102) });
    prepare(old);
    const insert = old.db.prepare(`INSERT INTO pool_entries (instance_id, model, variant, tier, tier_source, tier_basis, status, place, added_at, added_reason, updated_at, admitted_by_rule)
      VALUES (?, ?, '', ?, ?, ?, ?, 'host', ?, 'seed', 1, ?)`);
    rows.forEach(({ at, tier, status = "in_pool", source = "owner", rule = null }, index) => {
      const [instanceId, model] = at.split("/") as [string, string];
      insert.run(instanceId, model, tier, source, source === "owner" ? "owner" : tier === null ? "no_price" : "price", status, index, rule);
    });
    old.close();
    return openPool(dataDir);
  }

  it("tiers become levels in the order entries were added, and stay Hattera's proposal; removed and never admitted ones stand in none", () => {
    const pool = upgraded([
      { at: "two/medium", tier: "standard" }, { at: "one/big", tier: "premium", source: "suggested" }, { at: "one/mid", tier: "standard" }, { at: "one/small", tier: "economy", rule: "r" },
      { at: "two/large", tier: "premium", status: "removed_by_owner" }, { at: "two/extra", tier: null, status: "offered", source: "suggested" },
    ], (hdb) => { hdb.db.prepare("INSERT INTO pool_admission_rules (id, instance_id, price_basis, tier, created_at) VALUES ('r', 'one', 'subscription', 'economy', 1)").run(); });
    const list = pool.list(BOTH);
    expect([list.groupsBy, shown(list.groups)]).toEqual(["hattera", { hard: ["one/big"], normal: ["two/medium", "one/mid"], easy: ["one/small"] }]);
    expect(placed(list)).toEqual({ "two/medium": "hattera", "two/large": null, "two/extra": null, "one/big": "hattera", "one/mid": "hattera", "one/small": "hattera" });
  });

  it("follows the owner's own tiers and the general role's default among them; several above or below it share one level", () => {
    const pool = upgraded([{ at: "one/a", tier: "t1" }, { at: "one/b", tier: "t2" }, { at: "two/c", tier: "t3" }, { at: "two/d", tier: "t4" }], (hdb) => {
      hdb.db.prepare("UPDATE pool_meta SET tiers_json = ?").run(JSON.stringify(["t1", "t2", "t3", "t4"]));
      hdb.db.prepare("UPDATE role_policy SET default_tier = 't3' WHERE role_id = 'general'").run();
    });
    expect(shown(pool.list(BOTH).groups)).toEqual({ hard: ["two/d"], normal: ["two/c"], easy: ["one/a", "one/b"] });
  });

  it("an install that admitted nothing, or has no models at all, starts on the accounts' own default models", () => {
    const pool = upgraded([{ at: "one/mid", tier: null, status: "offered", source: "suggested" }, { at: "two/large", tier: null, status: "offered", source: "suggested" }]);
    expect([pool.list(BOTH).groupsBy, shown(pool.list(BOTH).groups)]).toEqual(["hattera", { normal: ["one/mid", "two/large"] }]);
    expect(shown(upgraded([]).list([]).groups)).toEqual({});
  });

  it("what was admitted on an account that charges per use keeps its place and keeps running, by itself", () => {
    const paid: SelectableInstance = { ...ONE, snapshot: { ...ONE.snapshot, billing: "metered" } };
    const pool = upgraded([{ at: "one/mid", tier: "standard" }, { at: "one/big", tier: null, status: "offered", source: "suggested" }, { at: "two/large", tier: "standard" }]);
    const list = pool.list([paid, TWO]);
    expect(shown(list.groups)).toEqual({ normal: ["one/mid", "two/large"] });
    expect(list.entries.map((entry) => [entry.model, entry.whyNot])).toEqual([["mid", null], ["big", "needs-yes"], ["large", null]]);
  });
});
