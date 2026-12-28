// Hattera keeps the levels up to date (rules 14, 18 to 20, 19a) on the real
// spine, with accounts of two or three makers and real entries of the public
// list. No server.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SelectableInstance } from "../default-model-selection.ts";
import { makerIndex } from "../model-catalog/makers.ts";
import { knownBy, option, testAccount } from "../testing/named-accounts.ts";
import { publicList } from "../testing/public-list.ts";
import { LEVELS, perLevel, type Level, type PoolGroups, type PoolKey, type PoolPatch, type PoolResponse } from "../../shared/routing.ts";
import { deliveredNotices } from "../workspaces/notices.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

afterEach(() => stopRoutingSpine());

const key = (instanceId: string, model: string): PoolKey => ({ instanceId, model, variant: "" });
const claude = (...models: string[]) => testAccount("claude", models);
const grok = (...models: string[]) => testAccount("grok", models);
const CLAUDE = ["claude-opus-5-5", "claude-sonnet-5-5"];

function start(engines: SelectableInstance[]) {
  const world = { engines, list: publicList() };
  const known = knownBy(() => world.engines, () => makerIndex(world.list));
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-upkeep-")), appVersion: "9.9.9", identifyName: known.identify, identifyRun: known.identifyRun, modelFacts: known.facts, accountName: (id) => `My ${id}` });
  spine.outbox.handle("notify_owner", () => {});
  const list = (next = world.engines): PoolResponse => { world.engines = next; spine.pool.sync(next); return spine.pool.list(next); };
  const patch = (edit: PoolPatch) => { spine.pool.patch(edit, world.engines); return list(); };
  const accept = () => { const { draft, version } = list(); return patch({ groups: draft!.groups, version }); };
  const notices = () => deliveredNotices(spine.hdb.db, 0).map(({ notice }) => notice.message);
  return { spine, world, list, patch, accept, notices };
}
/** Each level as "account/model", "!" when it is the owner's, in brackets behind a newer one. */
const shown = (pool: PoolResponse, groups: PoolGroups = pool.groups) => Object.fromEntries(LEVELS.filter((level) => groups[level].length).map((level) => [level, groups[level].map((item) => {
  const entry = pool.entries.find((found) => found.instanceId === item.instanceId && found.model === item.model)!;
  const text = `${item.model}${entry.placedBy === "owner" ? "!" : ""}`;
  return entry.olderThan ? `(${text})` : text;
}).join(" ")]));
const changes = (pool: PoolResponse) => pool.levelChanges.map(({ key: { model }, from, to, undone }) => `${model} ${from ?? "-"}>${to}${undone ? " undone" : ""}`);
const at = (levels: Partial<Record<Level, PoolKey[]>>) => perLevel((level) => levels[level] ?? []);

describe("the draft until it is accepted", () => {
  it("is shown beside the defaults that work runs on; accepted as it is, its places stay Hattera's", () => {
    const { list, accept } = start([claude(...CLAUDE, "claude-opus-5"), grok("grok-4.7")]);
    const pool = list();
    expect(shown(pool)).toEqual({ normal: "claude-opus-5-5 grok-4.7" });
    expect(shown(pool, pool.draft!.groups)).toEqual({ hard: "claude-opus-5-5 (claude-opus-5)", normal: "claude-sonnet-5-5 grok-4.7" });
    expect(pool.groupsBy).toBe("hattera");
    const saved = accept();
    expect([saved.groupsBy, saved.draft, saved.waiting, saved.levelChanges]).toEqual(["owner", null, [], []]);
    expect(shown(saved)).toEqual({ hard: "claude-opus-5-5 (claude-opus-5)", normal: "claude-sonnet-5-5 grok-4.7" });
  });

  it("the one the owner drags is theirs, and one they take out is left out by them", () => {
    const { list, patch } = start([claude(...CLAUDE), grok("grok-4.7", "grok-4.3")]);
    list();
    const saved = patch({ groups: at({ hard: [key("claude", "claude-opus-5-5"), key("grok", "grok-4.7")], normal: [key("claude", "claude-sonnet-5-5")] }) });
    expect(shown(saved)).toEqual({ hard: "claude-opus-5-5 grok-4.7!", normal: "claude-sonnet-5-5" });
    expect(saved.entries.find((entry) => entry.model === "grok-4.3")).toMatchObject({ placedBy: "owner", suggestedGroup: null });
  });

  it("an entry the owner drags to where it runs now, away from its place in the draft, is theirs", () => {
    const { list, patch } = start([claude(...CLAUDE), grok("grok-4.7")]);
    const { draft } = list();
    expect(shown(patch({ groups: at({ normal: [key("claude", "claude-sonnet-5-5"), key("grok", "grok-4.7"), key("claude", "claude-opus-5-5")] }) }))).toEqual({ normal: "claude-sonnet-5-5 grok-4.7 claude-opus-5-5!" });
    expect(draft!.groups.hard).toHaveLength(1);
  });

  it("holds the models of an account that waits for a yes to money; accepted, they wait in their places", () => {
    const paid = testAccount("gpt", ["gpt-6.3-astra", "gpt-6.2-sol"], { snapshot: { state: "available", authenticated: true, billing: "metered" } });
    const { accept, patch } = start([claude(...CLAUDE), paid]);
    const saved = accept();
    expect(shown(saved)).toEqual({ hard: "claude-opus-5-5 gpt-6.3-astra", normal: "claude-sonnet-5-5 gpt-6.2-sol" });
    expect(saved.entries.filter((entry) => entry.whyNot === "needs-yes").map((entry) => entry.model)).toEqual(["gpt-6.3-astra", "gpt-6.2-sol"]);
    expect(patch({ accountYes: { instanceId: "gpt", yes: true } }).entries.every((entry) => entry.usable)).toBe(true);
  });

  it("a stale list is refused, and the draft can be made again at any time, every place Hattera's", () => {
    const { spine, world, list, patch } = start([claude(...CLAUDE), grok("grok-4.7", "grok-4.6")]);
    const { version } = list();
    patch({ groups: at({ very_easy: [key("claude", "claude-opus-5-5")] }) });
    patch({ entries: [{ ...key("grok", "grok-4.6"), status: "removed_by_owner" }] });
    expect(() => spine.pool.patch({ startFromDraft: true, version }, world.engines)).toThrow("read it again");
    expect(() => spine.pool.patch({ startFromDraft: true, groups: at({}) }, world.engines)).toThrow("without groups");
    const now = spine.pool.draft(world.engines);
    expect(now.version).toBe(spine.pool.version());
    const again = patch({ startFromDraft: true, version: now.version });
    expect(again.groups).toEqual(now.draft.groups);
    expect(shown(again)).toEqual({ hard: "claude-opus-5-5", normal: "claude-sonnet-5-5 grok-4.7" });
    expect(again.entries.find((entry) => entry.model === "grok-4.6")).toMatchObject({ whyNot: "removed" });
  });
});

describe("a new model after an update", () => {
  it("takes the place of the older version Hattera had put there, or goes last in its level; each is told once", () => {
    const { list, accept } = start([claude(...CLAUDE), grok("grok-4.6")]);
    accept();
    const later = list([claude(...CLAUDE, "claude-opus-5-6", "claude-fable-5-2"), grok("grok-4.6", "grok-4.7")]);
    expect(shown(later)).toEqual({ hard: "claude-opus-5-6 (claude-opus-5-5) claude-fable-5-2", normal: "claude-sonnet-5-5 grok-4.7 (grok-4.6)" });
    expect(changes(later).sort()).toEqual(["claude-fable-5-2 ->hard", "claude-opus-5-6 ->hard", "grok-4.7 ->normal"]);
    // Nothing is told or moved twice.
    expect(changes(list())).toHaveLength(3);
    expect(list().entries.find((entry) => entry.model === "claude-opus-5-6")).toMatchObject({ placedBy: "hattera", isNew: false, suggestedGroup: null });
  });

  it("never moves or folds what the owner placed, and a removed one never comes back", () => {
    const { list, patch } = start([claude(...CLAUDE), grok("grok-4.6")]);
    list();
    patch({ groups: at({ easy: [key("claude", "claude-opus-5-5")], normal: [key("claude", "claude-sonnet-5-5")], hard: [key("grok", "grok-4.6")] }) });
    patch({ entries: [{ ...key("claude", "claude-sonnet-5-5"), status: "removed_by_owner" }] });
    const later = list([claude(...CLAUDE, "claude-opus-5-6"), grok("grok-4.6", "grok-4.7")]);
    expect(shown(later)).toEqual({ hard: "grok-4.6!", normal: "claude-opus-5-6 grok-4.7", easy: "claude-opus-5-5!" });
  });

  it("undone, it is left out for good, and what it had moved for stands where it stood", () => {
    const { list, accept, patch } = start([claude("claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"), grok("grok-4.6")]);
    accept();
    patch({ groups: at({ hard: [key("claude", "claude-opus-5-5")], normal: [key("claude", "claude-sonnet-5-5"), key("grok", "grok-4.6"), key("claude", "claude-opus-5")] }) });
    patch({ startFromDraft: true });
    const engines = [claude("claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5", "claude-opus-5-6"), grok("grok-4.6", "grok-4.7")];
    const later = list(engines);
    expect(shown(later).hard).toBe("claude-opus-5-6 (claude-opus-5-5) (claude-opus-5)");
    const change = later.levelChanges.find((found) => found.key.model === "claude-opus-5-6")!;
    const undone = patch({ undoChange: change.id });
    expect(shown(undone)).toEqual({ hard: "claude-opus-5-5 (claude-opus-5)", normal: "claude-sonnet-5-5 grok-4.7 (grok-4.6)" });
    expect(undone.entries.find((entry) => entry.model === "claude-opus-5-6")).toMatchObject({ placedBy: "owner", suggestedGroup: null });
    expect(changes(undone)).toContain("claude-opus-5-6 ->hard undone");
    expect(() => patch({ undoChange: change.id })).toThrow("not where Hattera put it");
    expect(() => patch({ undoChange: "nothing" })).toThrow("there is no change");
    expect(shown(list())).toEqual(shown(undone));
  });

  it("confirmed, its place is the owner's: a still newer one does not take it", () => {
    const { list, accept, patch } = start([claude(...CLAUDE), grok("grok-4.6")]);
    accept();
    const later = list([claude(...CLAUDE, "claude-opus-5-6"), grok("grok-4.6", "grok-4.7")]);
    const confirmed = patch({ confirmChanges: later.levelChanges.filter(({ key: { instanceId } }) => instanceId === "grok").map(({ id }) => id) });
    expect(shown(confirmed)).toEqual({ hard: "claude-opus-5-6 (claude-opus-5-5)", normal: "claude-sonnet-5-5 grok-4.7! (grok-4.6)" });
  });

  it("asked first, it waits with the suggestion and takes no work; confirmed by hand the older one stands behind it", () => {
    const { list, accept, patch } = start([claude(...CLAUDE), grok("grok-4.6")]);
    accept();
    patch({ keepUpToDate: false });
    const later = list([claude(...CLAUDE, "claude-opus-5-6", "claude-opus-9"), grok("grok-4.6", "grok-4.7")]);
    expect(shown(later)).toEqual({ hard: "claude-opus-5-5", normal: "claude-sonnet-5-5 grok-4.6" });
    expect([later.keepUpToDate, later.levelChanges]).toEqual([false, []]);
    expect(later.waiting).toEqual([
      { key: key("claude", "claude-opus-5-6"), suggestedGroup: "hard", replaces: key("claude", "claude-opus-5-5") },
      { key: key("grok", "grok-4.7"), suggestedGroup: "normal", replaces: key("grok", "grok-4.6") },
      { key: key("claude", "claude-opus-9"), suggestedGroup: null, replaces: null },
    ]);
    // What the screen sends for Confirm: the new one in the older one's place.
    const confirmed = patch({ groups: at({ hard: [key("claude", "claude-opus-5-6"), key("claude", "claude-opus-5-5")], normal: later.groups.normal }) });
    expect(shown(confirmed).hard).toBe("claude-opus-5-6! (claude-opus-5-5)");
    // Left out.
    expect(patch({ entries: [{ ...key("grok", "grok-4.7"), level: null }] }).waiting.map(({ key: { model } }) => model)).toEqual(["claude-opus-9"]);
    // Told to place by itself again, it places what still waits and nobody left out.
    expect(shown(patch({ keepUpToDate: true })).normal).toBe("claude-sonnet-5-5 grok-4.6");
  });

  it("the public list does not have yet is placed by itself once it does", () => {
    const { world, list, accept } = start([claude(...CLAUDE), grok("grok-4.7")]);
    const full = world.list;
    const { "claude-opus-5-6": _missing, ...older } = full.anthropic!.models;
    world.list = { ...full, anthropic: { ...full.anthropic!, models: older } };
    accept();
    const later = list([claude(...CLAUDE, "claude-opus-5-6"), grok("grok-4.7")]);
    expect(later.entries.find((entry) => entry.model === "claude-opus-5-6")).toMatchObject({ isNew: true, placedBy: null, suggestedGroup: null, usable: true });
    world.list = full;
    expect(shown(list())).toEqual({ hard: "claude-opus-5-6 (claude-opus-5-5)", normal: "claude-sonnet-5-5 grok-4.7" });
  });

  it("nothing of an account that needs a yes for money is placed before the yes, and all of it after", () => {
    const paid = testAccount("gpt", ["gpt-6.3-astra", "gpt-6.2-sol"], { snapshot: { state: "available", authenticated: true, billing: "metered" } });
    const { list, accept, patch } = start([claude(...CLAUDE), grok("grok-4.7")]);
    accept();
    const later = list([claude(...CLAUDE), grok("grok-4.7"), paid]);
    expect(shown(later)).toEqual({ hard: "claude-opus-5-5", normal: "claude-sonnet-5-5 grok-4.7" });
    expect(shown(patch({ accountYes: { instanceId: "gpt", yes: true } }))).toEqual({ hard: "claude-opus-5-5 gpt-6.3-astra", normal: "claude-sonnet-5-5 grok-4.7 gpt-6.2-sol" });
  });
});

describe("by hand", () => {
  it("the first one placed while the draft is shown goes last in its level, and the rest of the draft is saved with it, through every refresh", () => {
    const { list, patch } = start([claude("claude-fable-5-1", "claude-fable-5", "claude-opus-5-5", "claude-opus-5", "claude-sonnet-5-5"), grok("grok-4.7")]);
    const before = list();
    expect(shown(before, before.draft!.groups)).toEqual({ hard: "claude-fable-5-1 (claude-fable-5)", normal: "claude-opus-5-5 (claude-opus-5) grok-4.7", easy: "claude-sonnet-5-5" });
    const after = patch({ entries: [{ ...key("claude", "claude-fable-5-1"), status: "removed_by_owner" }, { ...key("claude", "claude-fable-5"), level: "normal" }] });
    expect([after.groupsBy, after.draft]).toEqual(["owner", null]);
    expect(shown(after)).toEqual({ normal: "claude-opus-5-5 (claude-opus-5) grok-4.7 claude-fable-5!", easy: "claude-sonnet-5-5" });
    for (let refresh = 0; refresh < 3; refresh += 1) expect(list()).toEqual(after);
  });

  it("a free model the owner placed that starts to cost says so and waits for the yes, beside an account that needs none; Keep clears the notice", () => {
    const local = (input: number) => testAccount("local", [{ id: "pickle", label: "Pickle", custom: true, price: input ? { basis: "metered", usdPerMTok: { input, output: 2 }, source: "owner" } : { basis: "free", source: "owner" } }], { snapshot: { state: "available", authenticated: true } });
    const { list, patch } = start([local(0), grok("grok-4.7")]);
    list();
    const pickle = (pool: PoolResponse) => pool.entries.find((entry) => entry.model === "pickle");
    expect(pickle(patch({ entries: [{ ...key("local", "pickle"), level: "normal" }] }))).toMatchObject({ status: "offered", usable: true, placedBy: "owner", priceChange: null });
    const paid = list([local(1), grok("grok-4.7")]);
    expect(pickle(paid)).toMatchObject({ usable: false, whyNot: "needs-yes", placedBy: "owner", priceChange: { from: "free", to: "metered" } });
    expect(paid.entries.find((entry) => entry.model === "grok-4.7")).toMatchObject({ usable: true, priceChange: null });
    expect(pickle(patch({ entries: [{ ...key("local", "pickle"), status: "in_pool" }] }))).toMatchObject({ placedBy: "owner", whyNot: "needs-yes", priceChange: null });
  });

  it("an older version is split off its newer one where it stands, and one whose newer version is removed takes its position", () => {
    const { accept, patch } = start([claude("claude-opus-5-6", "claude-opus-5-5", "claude-opus-5"), grok("grok-4.7")]);
    expect(shown(accept())).toEqual({ normal: "claude-opus-5-6 (claude-opus-5-5) (claude-opus-5) grok-4.7" });
    expect(shown(patch({ entries: [{ ...key("claude", "claude-opus-5-5"), level: "normal" }] }))).toEqual({ normal: "claude-opus-5-6 claude-opus-5-5! (claude-opus-5) grok-4.7" });
    expect(shown(patch({ entries: [{ ...key("claude", "claude-opus-5-6"), status: "removed_by_owner" }] }))).toEqual({ normal: "claude-opus-5-5! (claude-opus-5) grok-4.7" });
  });

  it("a stack that is moved whole stays one", () => {
    const { list, accept, patch } = start([claude("claude-opus-5-6", "claude-opus-5-5", "claude-sonnet-5-6"), grok("grok-4.7")]);
    accept();
    const moved = patch({ groups: at({ extra_hard: [key("grok", "grok-4.7"), key("claude", "claude-opus-5-6"), key("claude", "claude-opus-5-5")], normal: [key("claude", "claude-sonnet-5-6")] }) });
    expect(shown(moved)).toEqual({ extra_hard: "grok-4.7! claude-opus-5-6! (claude-opus-5-5!)", normal: "claude-sonnet-5-6" });
    expect(shown(list())).toEqual(shown(moved));
  });
});

describe("a model its program does not offer any more", () => {
  it("keeps its place, and the owner is told once what takes the work when nothing else in the level can run", () => {
    const { list, accept, notices } = start([claude(...CLAUDE), grok("grok-4.7")]);
    accept();
    const later = list([claude("claude-sonnet-5-5"), grok("grok-4.7")]);
    expect(shown(later)).toEqual({ hard: "claude-opus-5-5", normal: "claude-sonnet-5-5 grok-4.7" });
    expect(later.entries.find((entry) => entry.model === "claude-opus-5-5")).toMatchObject({ usable: false, whyNot: "unavailable" });
    list();
    expect(notices()).toEqual(["Claude Opus 5.5 in My claude: not offered any more, and nothing else in the level hard can run. Claude Sonnet 5.5 in My claude, from normal, takes its work."]);
  });

  it("a short name that runs another model now keeps its place and says so", () => {
    const opus = (runs: string) => option("claude", "opus", { resolvesTo: runs, listedAs: runs });
    const { list, accept } = start([testAccount("claude", [opus("claude-opus-5-5")]), grok("grok-4.7")]);
    accept();
    const later = list([testAccount("claude", [opus("claude-opus-5-6")]), grok("grok-4.7")]);
    expect(shown(later)).toEqual({ normal: "opus grok-4.7" });
    expect(later.entries[0]).toMatchObject({ shownAs: { name: "Claude Opus 5.6" }, modelChange: { from: "claude-opus-5-5", to: "claude-opus-5-6" } });
  });
});
