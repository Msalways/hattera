// @vitest-environment happy-dom
// The Models screen: what chats start on, the question about money, and one
// group per level of difficulty with models from several providers side by
// side. Every request goes to an in-process fake of the pool API that keeps
// versions and refuses a stale save, as the server does. Names of accounts and
// models are neutral placeholders from that fake, never the screen's.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serveFakeApi } from "@/testing/fake-api";
import { requestSettingsSpot } from "@/lib/settings-spot";
import { fitGroups } from "@/lib/model-groups";
import * as stubbedStore from "@/state/store";
import { createServerCache, ServerCacheContext } from "@/state/server-cache";
import { useRoutingPool } from "@/state/routing-reads";
import { LEVELS, type Level, type PoolAccount, type PoolEntry, type PoolGroups, type PoolKey, type PoolPatch, type PoolResponse } from "../../shared/routing";
import { settingsSpot } from "../../shared/app-paths";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const store = vi.hoisted(() => ({ dispatch: vi.fn(), instances: [] as unknown[] }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", () => ({ useStore: () => ({ state: { instances: store.instances }, dispatch: store.dispatch }) }));
vi.mock("./ProviderIcons", async () => {
  const { createElement: h } = await import("react");
  return { InstanceProviderMark: ({ instance }: { instance: { driverKind: string } }) => h("i", { "data-icon": instance.driverKind }) };
});
const { ModelPoolSettings } = await import("./ModelPoolSettings");

// "a:big" is the model big in account a.
const key = (name: string): PoolKey => ({ instanceId: name.split(":")[0]!, model: name.split(":")[1]!, variant: "" });
const nameOf = (item: PoolKey) => `${item.instanceId}:${item.model}`;
const setupOf = (levels: Partial<Record<Level, string>>): PoolGroups =>
  Object.fromEntries(LEVELS.map((level) => [level, (levels[level] ?? "").split(" ").filter(Boolean).map(key)])) as PoolGroups;
const textOf = (groups: PoolGroups) => Object.fromEntries(LEVELS.flatMap((level) => (groups[level].length ? [[level, groups[level].map(nameOf).join(" ")]] : [])));
const entry = (name: string, overrides: Partial<PoolEntry> = {}): PoolEntry => ({
  ...key(name), vendor: "vendor-x", vendorSource: "engine", status: "in_pool", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null,
  usable: true, whyNot: null, isNew: false, suggestedGroup: null, olderThan: null, placedBy: null, alsoAs: [],
  shownAs: { name: name === "a:big" ? "Big One" : key(name).model, exactId: null, from: "listing", disagrees: false }, ...overrides,
});
const account = (instanceId: string, overrides: Partial<PoolAccount> = {}): PoolAccount => ({ instanceId, billing: "subscription", yesAt: null, needsYes: false, ...overrides });
const LEVEL_TEXT: Record<Level, string> = { extra_hard: "words extra hard", hard: "words hard", normal: "words normal", easy: "words easy", very_easy: "words very easy" };

let pool: PoolResponse;
let calls: Array<{ method: string; path: string; body: PoolPatch | undefined }>;
/** Runs once, just before the next PATCH is answered: what somebody else did. */
let meanwhile: (() => void) | null;
let draftNow: PoolGroups;
let refuse: { status: number; message: string } | null;
let host: HTMLDivElement;
let root: Root;

const refusal = (status: number, message: string) => Object.assign(new Error(message), { status });
const patchEntry = (match: PoolKey, change: Partial<PoolEntry>) => pool.entries.map((item) => (nameOf(item) === nameOf(match) ? { ...item, ...change } : item));

function answer(path: string, method: string, body: PoolPatch): unknown {
  calls.push({ method, path, body });
  if (path === "/api/routing/pool/draft") return { version: pool.version, draft: { groups: draftNow, notPlaced: [] } };
  if (path !== "/api/routing/pool") throw new Error(`unexpected ${method} ${path}`);
  if (method === "GET") return pool;
  if (refuse) throw refusal(refuse.status, refuse.message);
  const change = meanwhile;
  meanwhile = null;
  change?.();
  if (body.undoLearned) return pool = { ...pool, learnedLevels: [] };
  if (body.startFromDraft) {
    if (body.version !== pool.version) throw refusal(409, "The models changed since the draft was made.");
    pool = { ...pool, groups: draftNow, groupsBy: "owner" };
  }
  if (body.groups) {
    if (body.version !== undefined && body.version !== pool.version) throw refusal(409, "The models changed since you read them.");
    pool = { ...pool, groups: body.groups, groupsBy: "owner", draft: null, waiting: pool.waiting.filter((waits) => !Object.values(body.groups!).flat().some((other) => nameOf(other) === nameOf(waits.key))) };
  }
  for (const edit of body.entries ?? []) {
    const { status, vendor, level } = edit;
    if (level !== undefined) {
      const item = pool.entries.find((candidate) => nameOf(candidate) === nameOf({ variant: "", ...edit }))!;
      const there = level !== null && pool.groups[level].some((other) => nameOf(other) === nameOf(item));
      const rest = Object.fromEntries(LEVELS.map((name) => [name, pool.groups[name].filter((other) => there || nameOf(other) !== nameOf(item))])) as PoolGroups;
      if (level !== null && !there) rest[level] = [...rest[level], key(nameOf(item))];
      pool = { ...pool, groups: rest, waiting: pool.waiting.filter((waits) => nameOf(waits.key) !== nameOf(item)), entries: patchEntry(item, { placedBy: "owner", olderThan: null }) };
    }
    if (status) pool = { ...pool, entries: patchEntry({ variant: "", ...edit }, { status, modelChange: null, priceChange: null, usable: status === "in_pool", whyNot: status === "in_pool" ? null : "removed" }) };
    if (vendor !== undefined) pool = { ...pool, entries: patchEntry({ variant: "", ...edit }, { vendor, vendorSource: vendor === null ? "engine" : "owner" }) };
  }
  if (body.accountYes) {
    const { instanceId, yes } = body.accountYes;
    pool = { ...pool, accounts: pool.accounts.map((item) => (item.instanceId === instanceId ? { ...item, yesAt: yes ? Date.UTC(2026, 11, 26, 12) : null, needsYes: !yes } : item)),
      entries: pool.entries.map((item) => (item.instanceId === instanceId && item.whyNot !== "removed" ? { ...item, usable: yes, whyNot: yes ? null : "needs-yes" } : item)) };
  }
  if (body.keepUpToDate !== undefined) pool = { ...pool, keepUpToDate: body.keepUpToDate };
  for (const change of pool.levelChanges.filter((item) => body.confirmChanges?.includes(item.id) || item.id === body.undoChange)) {
    pool = { ...pool, entries: patchEntry(change.key, { placedBy: "owner" }), levelChanges: pool.levelChanges.map((item) => (item.id === body.undoChange ? { ...item, undone: true } : item)) };
  }
  for (const [level, words] of Object.entries(body.levelText ?? {})) pool = { ...pool, levelText: { ...pool.levelText, [level]: words || LEVEL_TEXT[level as Level] } };
  pool = { ...pool, version: pool.version + 1, groups: fitGroups(pool.groups, pool) };
  return pool;
}
serveFakeApi(answer);

const engine = (instanceId: string, displayName: string, labels: Record<string, string> = {}) =>
  ({ instanceId, displayName, driverKind: `kind-${instanceId}`, models: { default: "", options: Object.entries(labels).map(([id, label]) => ({ id, label })) } });

function Page() {
  const read = useRoutingPool();
  return read.data ? createElement(ModelPoolSettings, { pool: read.data, onChange: read.set }) : null;
}
const show = async () => {
  await act(async () => root.unmount());
  root = createRoot(host);
  await act(async () => root.render(createElement(ServerCacheContext.Provider, { value: createServerCache() }, createElement(Page))));
  calls.length = 0;
};

beforeEach(() => {
  store.dispatch.mockReset();
  store.instances = [engine("a", "Alpha", { big: "Big One" }), engine("b", "Beta"), engine("c", "Gamma")];
  meanwhile = null;
  refuse = null;
  calls = [];
  // Three providers side by side; two levels left empty.
  pool = {
    version: 1, levelText: LEVEL_TEXT, keepUpToDate: true, waiting: [], levelChanges: [], groupsBy: "owner", draft: null,
    entries: ["a:big", "b:big", "a:mid", "c:mid", "b:small"].map((name) => entry(name)),
    groups: setupOf({ hard: "a:big b:big", normal: "a:mid c:mid", easy: "b:small" }),
    accounts: [account("a"), account("b"), account("c")],
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const q = <T extends Element = HTMLElement>(selector: string, scope: ParentNode = host) => scope.querySelector<T>(selector);
const qa = (selector: string, scope: ParentNode = host) => [...scope.querySelectorAll<HTMLElement>(selector)];
const level = (name: Level) => q(`[data-model-group="${name}"]`)!;
const row = (name: string) => q(`[data-model-row="${name.replace(":", "/")}/"]`)!;
const rowsIn = (scope: ParentNode) => qa("[data-model-row]", scope).map((item) => item.dataset.modelRow!.replace("/", ":").replace(/\/$/, ""));
const button = (label: string, scope: ParentNode = host) => qa("button", scope).find((item) => item.textContent === label || item.getAttribute("aria-label") === label)! as HTMLButtonElement;
const click = (item: HTMLElement) => act(async () => item.click());
const handle = (name: string) => q("[data-control=handle]", row(name))!;
const press = (item: HTMLElement, pressed: string) => act(async () => { item.dispatchEvent(new KeyboardEvent("keydown", { key: pressed, bubbles: true, cancelable: true })); });
const menu = async (name: string, item: string) => {
  await click(q("[data-control=menu] button", row(name))!);
  await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((option) => option.textContent === item)!);
};
const levelMenu = async (name: string, item: string) => {
  await click(button(`Options for ${name}`));
  await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((option) => option.textContent === item)!);
};
const pickLevel = async (label: string, name: string) => {
  await click(button(label));
  await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((option) => option.textContent === `Move to ${name}`)!);
};
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
  field.dispatchEvent(new Event("input", { bubbles: true }));
});
const said = () => q("[data-models-said]")!.textContent;
const patches = () => calls.filter((call) => call.method === "PATCH").map((call) => call.body!);
const lastGroups = () => textOf(patches().at(-1)!.groups!);
/** A drag of a row onto another element, dropped on its lower or upper half. */
const drag = async (name: string, onto: HTMLElement, half: "upper" | "lower" = "upper") => {
  const dataTransfer = { setData: vi.fn(), setDragImage: vi.fn(), effectAllowed: "", dropEffect: "" };
  onto.getBoundingClientRect = () => ({ top: 100, height: 40, bottom: 140, left: 0, right: 100, width: 100, x: 0, y: 100, toJSON: () => ({}) });
  const fire = (item: HTMLElement, kind: string) => act(async () => {
    item.dispatchEvent(Object.assign(new Event(kind, { bubbles: true, cancelable: true }), { dataTransfer, clientY: half === "upper" ? 105 : 135 }));
  });
  await fire(handle(name), "dragstart");
  await fire(onto, "dragover");
  await fire(onto, "drop");
  await fire(handle(name), "dragend");
};

describe("the Models screen", () => {
  it("says first what chats start on, and shows each level with the providers that work in it", async () => {
    await show();
    expect(q("[data-models-chats]")!.textContent).toBe("Chats start on mid, in Alpha");
    expect(qa("[data-model-group]").map((item) => item.dataset.modelGroup)).toEqual(["extra_hard", "hard", "normal", "easy", "very_easy"]);
    expect(rowsIn(level("hard"))).toEqual(["a:big", "b:big"]);
    expect(qa("[data-group-provider]", level("hard")).map((item) => item.textContent)).toEqual(["Alpha", "Beta"]);
    expect(qa("[data-group-provider]", level("normal")).map((item) => item.textContent)).toEqual(["Alpha", "Gamma"]);
    // The model by its listed name, and the program it runs in with its icon.
    expect(q("[data-model-name]", row("a:big"))!.textContent).toBe("Big One");
    expect(row("a:big").textContent).toContain("Alpha");
    expect(q("[data-icon=kind-a]", row("a:big"))).not.toBeNull();
    // The owner's setup has nothing to accept, and nothing speaks of tiers or admission.
    expect(q("[data-models-accept]")).toBeNull();
    expect(host.textContent).not.toMatch(/\btier|admit|pool\b/i);
  });

  it("shows an empty level as one line that says where its work goes, with no warning", async () => {
    await show();
    for (const [empty, goes] of [["extra_hard", "Extra hardgoes to Hard"], ["very_easy", "Very easygoes to Easy"]] as const) {
      expect(level(empty).textContent).toBe(goes);
      expect(qa("button, [role=alert]", level(empty))).toEqual([]);
    }
    pool = { ...pool, groups: setupOf({ hard: "a:big b:big a:mid c:mid", very_easy: "b:small" }) };
    await show();
    expect(level("normal").textContent).toBe("Normalgoes to Hard");
    expect(level("easy").textContent).toBe("Easygoes to Hard");
    expect(q("[data-models-chats]")!.textContent).toBe("Chats start on Big One, in Alpha");
  });

  it("works with one provider, and with one model", async () => {
    pool = { ...pool, entries: [entry("a:big")], groups: setupOf({ normal: "a:big" }), accounts: [account("a")] };
    await show();
    expect(q("[data-models-chats]")!.textContent).toBe("Chats start on Big One, in Alpha");
    expect(qa("[data-level-empty]").map((item) => q("p", item)!.textContent)).toEqual(Array(4).fill("goes to Normal"));
    await press(handle("a:big"), "ArrowDown");
    expect(lastGroups()).toEqual({ easy: "a:big" });
  });

  it("tells a person with no account where to sign in, and one who removed every model how to get one back", async () => {
    pool = { ...pool, entries: [], groups: setupOf({}), accounts: [] };
    await show();
    expect(q("[data-models-empty]")!.textContent).toContain("No models yet.");
    expect(q("[data-model-group]")).toBeNull();
    await click(button("Open Model providers"));
    expect(store.dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "engines" });
    pool = { ...pool, entries: [entry("a:big", { status: "removed_by_owner", usable: false, whyNot: "removed" })] };
    await show();
    expect(q("[data-models-empty]")!.textContent).toBe("You removed every model. Restore one below.");
    expect(button("Removed (1)")).toBeDefined();
  });
});

describe("moving a model", () => {
  it("moves with the arrow keys, over a level's edge and into an empty one, keeps the keyboard on it and says where it is", async () => {
    await show();
    handle("b:big").focus();
    expect(handle("b:big").getAttribute("aria-label")).toBe("Move big in Beta. Number 2 of 2 in Hard. Use the up and down arrow keys.");
    await press(handle("b:big"), "ArrowUp");
    expect(lastGroups()).toEqual({ hard: "b:big a:big", normal: "a:mid c:mid", easy: "b:small" });
    expect(q("[role=status][data-models-said]")!.textContent).toBe("big is now number 1 of 2 in Hard.");
    expect(document.activeElement).toBe(handle("b:big"));
    await press(handle("b:big"), "ArrowUp");
    expect(said()).toBe("big is now number 1 of 1 in Extra hard.");
    expect(rowsIn(level("extra_hard"))).toEqual(["b:big"]);
    expect(document.activeElement).toBe(handle("b:big"));
    // The top is the end: nothing is sent.
    const sent = patches().length;
    await press(handle("b:big"), "ArrowUp");
    expect(patches()).toHaveLength(sent);
    // Moves of one model in a row are one thing to undo.
    await click(button("Undo"));
    expect(lastGroups()).toEqual({ hard: "a:big b:big", normal: "a:mid c:mid", easy: "b:small" });
    expect(said()).toBe("Undone.");
    await click(button("Close"));
    expect(said()).toBe("");
  });

  it("moves from the row's menu: a step, to a level, and out of all", async () => {
    await show();
    await menu("c:mid", "Move up");
    expect(lastGroups().normal).toBe("c:mid a:mid");
    await menu("c:mid", "Move to Very easy");
    expect(lastGroups()).toEqual({ hard: "a:big b:big", normal: "a:mid", easy: "b:small", very_easy: "c:mid" });
    expect(document.activeElement).toBe(q("[data-control=menu] button", row("c:mid")));
    await menu("c:mid", "Take out of the levels");
    expect(lastGroups()).toEqual({ hard: "a:big b:big", normal: "a:mid", easy: "b:small" });
    expect(rowsIn(q('[data-models-section="not-placed"]')!)).toEqual(["c:mid"]);
  });

  it("moves by dragging: within a level, onto a row of another, and onto an empty level", async () => {
    await show();
    await drag("a:big", row("b:big"), "lower");
    expect(lastGroups().hard).toBe("b:big a:big");
    await drag("b:small", row("c:mid"), "upper");
    expect(lastGroups()).toEqual({ hard: "b:big a:big", normal: "a:mid b:small c:mid" });
    await drag("b:big", level("very_easy"));
    expect(lastGroups()).toEqual({ hard: "a:big", normal: "a:mid b:small c:mid", very_easy: "b:big" });
    // Dropped where it already is: nothing to save.
    const sent = patches().length;
    await drag("a:mid", row("a:mid"), "upper");
    expect(patches()).toHaveLength(sent);
  });

  it("shows a move at once, and sends the moves made during a save together in the next one", async () => {
    await show();
    let release!: () => void;
    const held = new Promise<void>((done) => { release = done; });
    serveFakeApi(async (path, method, body) => { if (method === "PATCH" && !calls.length) { const now = answer(path, method, body); await held; return now; } return answer(path, method, body); });
    await press(handle("b:small"), "ArrowUp");
    await press(handle("b:small"), "ArrowUp");
    await press(handle("b:small"), "ArrowUp");
    expect(rowsIn(level("normal"))).toEqual(["b:small", "a:mid", "c:mid"]);
    expect(patches()).toHaveLength(1);
    await act(async () => { release(); await held; });
    expect(patches().map((body) => textOf(body.groups!).normal)).toEqual(["a:mid c:mid b:small", "b:small a:mid c:mid"]);
    serveFakeApi(answer);
  });

  it("makes the move again on what is there when somebody else changed the models, and says so", async () => {
    await show();
    meanwhile = () => { pool = { ...pool, version: 7, entries: [...pool.entries, entry("c:fresh", { isNew: true })], groups: setupOf({ hard: "b:big a:big", normal: "a:mid c:mid", easy: "b:small" }) }; };
    await press(handle("b:small"), "ArrowUp");
    // Their new order of Hard is kept, and so is this move.
    expect(patches()).toHaveLength(2);
    expect(patches()[1]!.version).toBe(7);
    expect(lastGroups()).toEqual({ hard: "b:big a:big", normal: "a:mid c:mid b:small" });
    expect(said()).toBe("Your models changed meanwhile. Your change is saved on top of that.");
    expect(rowsIn(q('[data-models-section="not-placed"]')!)).toEqual(["c:fresh"]);
  });

  it("says when the model that moved is gone, and changes nothing else", async () => {
    await show();
    meanwhile = () => { pool = { ...pool, version: 7, entries: pool.entries.filter((item) => nameOf(item) !== "b:small"), groups: setupOf({ hard: "a:big b:big", normal: "a:mid c:mid" }) }; };
    await press(handle("b:small"), "ArrowUp");
    expect(patches()).toHaveLength(1);
    expect(said()).toContain("the model you moved is gone");
    expect(row("b:small")).toBeNull();
  });

  it("puts a refused move back, says why, and tries again on request", async () => {
    await show();
    refuse = { status: 500, message: "disk full" };
    await press(handle("b:big"), "ArrowUp");
    expect(rowsIn(level("hard"))).toEqual(["a:big", "b:big"]);
    expect(q("[role=alert]")!.textContent).toBe("Your change is not saved: disk full");
    refuse = null;
    await click(button("Try again"));
    expect(rowsIn(level("hard"))).toEqual(["b:big", "a:big"]);
    expect(q("[role=alert]")).toBeNull();
    // A 409 that is not about a change is a refusal like any other, not a loop.
    refuse = { status: 409, message: "routing is off" };
    calls.length = 0;
    await press(handle("b:big"), "ArrowDown");
    expect(patches()).toHaveLength(1);
    expect(q("[role=alert]")!.textContent).toContain("routing is off");
  });
});

describe("Hattera's draft", () => {
  beforeEach(() => {
    pool = {
      ...pool, groupsBy: "hattera", groups: setupOf({ normal: "c:mid" }),
      entries: [...pool.entries, entry("b:odd")],
      draft: { groups: pool.groups, notPlaced: [{ key: key("b:odd"), why: "Hattera does not know which model this is." }] },
    };
  });

  it("shows the draft beside what works now, and one button accepts it as it is", async () => {
    await show();
    // The draft decides nothing yet: chats start on the groups in use.
    expect(q("[data-models-chats]")!.textContent).toBe("Chats start on mid, in Gamma");
    expect(q("[data-models-draft]")!.textContent).toContain("Hattera's draft. Your bots already work without it.");
    expect(rowsIn(level("hard"))).toEqual(["a:big", "b:big"]);
    expect(qa(".ui-button-primary").map((item) => item.textContent)).toEqual(["Use this setup"]);
    await click(button("Use this setup"));
    expect(patches()).toEqual([{ groups: pool.groups, version: 1 }]);
    expect(lastGroups()).toEqual({ hard: "a:big b:big", normal: "a:mid c:mid", easy: "b:small" });
    expect(q("[data-models-accept]")).toBeNull();
    expect(q("[data-models-chats]")!.textContent).toBe("Chats start on mid, in Alpha");
  });

  it("is accepted by the first change as well", async () => {
    await show();
    await menu("b:big", "Move to Extra hard");
    expect(lastGroups()).toEqual({ extra_hard: "b:big", hard: "a:big", normal: "a:mid c:mid", easy: "b:small" });
    expect(q("[data-models-by]")!.getAttribute("data-models-by")).toBe("owner");
  });

  it("says of each model it could not place why, with one button: the suggested level, or a choice of all", async () => {
    await show();
    const odd = row("b:odd");
    expect(q("[data-model-reason]", odd)!.textContent).toBe("Hattera does not know which model this is. ");
    expect(qa("button", odd).map((item) => item.getAttribute("aria-label"))).toEqual(["Choose a level for odd", "Options for odd"]);
    expect(q("[data-models-section]")!.textContent).toContain("Hattera tries again by itself");
    await pickLevel("Choose a level for odd", "Very easy");
    expect(lastGroups().very_easy).toBe("b:odd");
    // The choice about new models is for levels the owner has.
    expect(q("[data-models-keep]")).not.toBeNull();
  });

  it("offers the suggested level of one that has one, and the others in its menu", async () => {
    pool = { ...pool, entries: patchEntry(key("b:odd"), { suggestedGroup: "hard" }) };
    await show();
    await click(button("Put in Hard", row("b:odd")));
    expect(lastGroups().hard).toBe("a:big b:big b:odd");
  });

  it("asks nothing about new models while it is a draft", async () => {
    await show();
    expect(q("[data-models-keep]")).toBeNull();
    expect(q("[data-models-again]")).toBeNull();
  });
});

describe("models that need a look", () => {
  it("keeps a provider that is signed out in its place, greyed with the reason, and says who takes the work", async () => {
    const out = { usable: false, whyNot: "unavailable" as const, available: false, unavailableReason: "Beta is signed out" };
    pool = { ...pool, entries: pool.entries.map((item) => (item.instanceId === "b" ? { ...item, ...out } : item)) };
    await show();
    expect(rowsIn(level("hard"))).toEqual(["a:big", "b:big"]);
    expect(q("[data-model-why]", row("b:big"))!.textContent).toBe("Cannot run now: Beta is signed out. ");
    expect(q('[data-group-provider="b"]', level("hard"))!.dataset.works).toBe("false");
    // Alpha still works in Hard; in Easy nobody is left.
    expect(q("[data-group-instead]", level("hard"))).toBeNull();
    expect(q("[data-group-instead]", level("easy"))!.textContent).toBe("Nothing here can run now, so mid in Alpha takes this work.");
  });

  it("says when nothing can run at all, and what to do", async () => {
    pool = { ...pool, entries: pool.entries.map((item) => ({ ...item, usable: false, whyNot: "unavailable", available: false })) };
    await show();
    expect(q("[data-models-chats]")!.textContent).toBe("None of your models can run now");
    expect(host.textContent).toContain("Sign in to an account under Model providers");
  });

  it("flags a name that now runs another model, and Keep says it was seen", async () => {
    pool = { ...pool, entries: patchEntry(key("a:mid"), { modelChange: { from: "Fixture One", to: "Fixture Two", at: 1 } }) };
    await show();
    expect(q("[data-pool-model-change]", row("a:mid"))!.textContent).toBe("Now runs Fixture Two, was Fixture One");
    await click(button("Keep mid"));
    expect(patches()).toEqual([{ entries: [{ ...key("a:mid"), status: "in_pool" }] }]);
    expect(q("[data-pool-model-change]")).toBeNull();
    expect(rowsIn(level("normal"))).toEqual(["a:mid", "c:mid"]);
  });

  it("removes a model, undoes that into its old place, and restores one from the folded list", async () => {
    await show();
    await menu("a:big", "Remove");
    expect(patches()).toEqual([{ entries: [{ ...key("a:big"), status: "removed_by_owner" }] }]);
    expect(said()).toBe("Big One is removed.");
    await click(button("Undo"));
    expect(patches().slice(1).map((body) => body.entries?.[0]?.status ?? textOf(body.groups!).hard)).toEqual(["in_pool", "a:big b:big"]);
    await menu("a:big", "Remove");
    expect(q("[data-model-removed]")).toBeNull();
    await click(button("Removed (1)"));
    await click(button("Restore Big One"));
    expect(patches().at(-1)).toEqual({ entries: [{ ...key("a:big"), status: "in_pool" }] });
    expect(q("[data-models-section=removed]")).toBeNull();
  });
});

describe("older versions", () => {
  beforeEach(() => {
    pool = { ...pool, entries: [...pool.entries, entry("a:old2", { olderThan: key("a:big") }), entry("a:old1", { olderThan: key("a:old2") })], groups: setupOf({ hard: "a:big a:old2 a:old1 b:big", normal: "a:mid c:mid", easy: "b:small" }) };
  });

  it("stand folded behind the newer one, in one row with it, and open there", async () => {
    await show();
    expect(rowsIn(level("hard"))).toEqual(["a:big", "b:big"]);
    expect(handle("b:big").getAttribute("aria-label")).toContain("Number 2 of 2 in Hard");
    await click(button("2 older versions behind Big One"));
    expect(rowsIn(level("hard"))).toEqual(["a:big", "a:old2", "a:old1", "b:big"]);
    expect(q("[data-older-versions]")!.textContent).toContain("Used only when Big One cannot run.");
    expect(q("[data-control=handle]", row("a:old1"))).toBeNull();
    // They go along with it.
    await press(handle("b:big"), "ArrowUp");
    expect(lastGroups().hard).toBe("b:big a:big a:old2 a:old1");
  });

  it("can move to another level, become a row where they stand, or be removed", async () => {
    await show();
    await click(button("2 older versions behind Big One"));
    await menu("a:old1", "Move to Normal");
    expect(lastGroups()).toEqual({ hard: "a:big a:old2 b:big", normal: "a:mid c:mid a:old1", easy: "b:small" });
    await click(button("Undo"));
    expect(lastGroups().hard).toBe("a:big a:old2 a:old1 b:big");
    await menu("a:old2", "Make it a row of its own");
    expect(patches().at(-1)).toEqual({ entries: [{ ...key("a:old2"), level: "hard" }] });
    expect(handle("a:old2")).not.toBeNull();
    await menu("a:old2", "Remove");
    expect(patches().at(-1)).toEqual({ entries: [{ ...key("a:old2"), status: "removed_by_owner" }] });
  });
});

describe("what Hattera placed by itself", () => {
  const change = (id: string, name: string, to: Level, at: number, from: Level | null = null) => ({ id, at, key: key(name), from, to, undone: false });
  beforeEach(() => {
    localStorage.clear();
    pool = { ...pool, entries: [...pool.entries.map((item) => ({ ...item, placedBy: "owner" as const })), entry("c:next", { isNew: true, placedBy: "hattera" }), entry("b:next", { isNew: true, placedBy: "hattera" }), entry("b:prev", { olderThan: key("b:next"), placedBy: "hattera" })],
      groups: setupOf({ hard: "a:big b:next b:prev b:big", normal: "a:mid c:mid", easy: "b:small c:next" }) };
  });

  it("says it in one quiet line until it was looked at, and nothing when nothing changed", async () => {
    await show();
    expect(q("[data-level-changes]")).toBeNull();
    pool = { ...pool, levelChanges: [change("one", "b:next", "hard", 10)] };
    await show();
    expect(q("[data-level-news]")!.textContent).toBe("next in Beta took prev's place in Hard. prev stays behind it");
    expect(q("[data-model-new]", row("b:next"))).not.toBeNull();
    pool = { ...pool, levelChanges: [change("two", "c:next", "easy", 20), ...pool.levelChanges] };
    await show();
    // Only what came since the last look.
    expect(q("[data-level-news]")!.textContent).toBe("next in Gamma joined Easy");
    await show();
    expect(q("[data-level-news]")).toBeNull();
    expect(button("What Hattera changed")).toBeDefined();
  });

  it("says what it learned from results with the reason, and one click takes it back", async () => {
    pool = { ...pool, learnedLevels: [{ roleId: "builder", level: "normal", to: "hard", key: key("a:mid"), misses: 3, of: 4, at: 5 }] };
    await show();
    expect(q('[data-learned-level="normal"] span')!.textContent).toBe("Normal work for the role builder that would go to mid in Alpha starts at Hard: 3 of its last 4 checked results were wrong. It comes back when results are good again.");
    await click(button("Undo: let mid take Normal work for the role builder again"));
    expect(patches()).toEqual([{ undoLearned: { roleId: "builder", level: "normal", key: key("a:mid") } }]);
    expect(said()).toBe("mid takes Normal work for the role builder again. Its earlier results no longer count.");
    expect(q("[data-level-changes]")).toBeNull();
  });

  it("lets each change be confirmed, changed or undone, and all be confirmed at once", async () => {
    pool = { ...pool, levelChanges: [change("two", "c:next", "easy", 20), change("one", "b:next", "hard", 10)] };
    await show();
    expect(q("[data-level-news]")!.textContent).toBe("Hattera placed 2 models since you last looked.");
    await click(button("What Hattera changed"));
    await click(button("Confirm all"));
    expect(patches()).toEqual([{ confirmChanges: ["two", "one"] }]);
    expect(said()).toBe("2 places confirmed. Hattera leaves them there.");
    // Answered: the history stays, the news and the questions go.
    expect(q("[data-level-news]")).toBeNull();
    expect(qa("[data-level-change] button")).toEqual([]);
    pool = { ...pool, version: 9, entries: patchEntry(key("c:next"), { placedBy: "hattera" }) };
    await show();
    await click(button("What Hattera changed"));
    await click(button("Choose another level for next"));
    await click([...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((item) => item.textContent === "Move to Normal")!);
    expect(lastGroups().normal).toBe("a:mid c:mid c:next");
    await click(button("Undo the change to next"));
    expect(patches().at(-1)).toEqual({ undoChange: "two" });
    expect(q('[data-level-change="two"]')!.textContent).toContain("Undone");
  });

  it("asks first when the owner wants that: confirm, another level, or leave out", async () => {
    await show();
    expect(qa("[data-models-keep] input").map((item) => (item as HTMLInputElement).checked)).toEqual([true, false]);
    await click(qa("[data-models-keep] input")[1]!);
    expect(patches()).toEqual([{ keepUpToDate: false }]);
    expect(said()).toBe("Hattera asks you first.");
    pool = { ...pool, entries: [...pool.entries, entry("a:w1"), entry("c:w2"), entry("c:w3")], waiting: [
      { key: key("a:w1"), suggestedGroup: "hard", replaces: key("a:big") }, { key: key("c:w2"), suggestedGroup: "easy", replaces: null }, { key: key("c:w3"), suggestedGroup: null, replaces: null }] };
    await show();
    const waits = (name: string) => q(`[data-model-waiting="${name.replace(":", "/")}/"]`)!;
    expect(waits("a:w1").textContent).toContain("Hattera suggests Big One's place in Hard. Big One then stays behind it.");
    expect(waits("c:w2").textContent).toContain("Hattera suggests Easy.");
    // They wait here, and nowhere else.
    expect(q("[data-models-section=not-placed]")).toBeNull();
    await click(button("Confirm", waits("a:w1")));
    expect(lastGroups().hard).toBe("a:w1 a:big b:next b:prev b:big");
    await click(button("Leave w2 out"));
    expect(patches().at(-1)).toEqual({ entries: [{ ...key("c:w2"), level: null }] });
    // One Hattera knows nothing about is placed by hand all the same.
    await pickLevel("Choose a level for w3", "Extra hard");
    expect(lastGroups().extra_hard).toBe("c:w3");
    expect(q("[data-models-waiting]")).toBeNull();
  });
});

describe("Details", () => {
  it("keeps the price, the identity and who serves a model behind Details", async () => {
    pool = { ...pool, entries: patchEntry(key("a:big"), { alsoAs: ["short"], placedBy: "owner",
      priceChange: { from: "free", to: "metered", at: 1 }, identity: { known: true, maker: "maker-a", id: "full-1", name: null, base: null, released: null, source: "engine-listing" },
    }) };
    await show();
    expect(host.textContent).not.toMatch(/price|paid|free|maker-a|vendor-x/i);
    await menu("a:big", "Details");
    const details = q("[data-model-details]", row("a:big"))!;
    expect(details.textContent).toContain("Its program lists it as big.");
    expect(details.textContent).toContain("Its program also calls it short. That name follows the newest version.");
    expect(details.textContent).toContain("You decided its place, so Hattera never moves it.");
    expect(details.textContent).toContain("This is full-1, made by maker-a.");
    expect(details.textContent).toContain("Was free, now paid per token");
    await click(button("Correct it", details));
    const field = q<HTMLInputElement>("input", details)!;
    expect(field.getAttribute("aria-label")).toBe("Who serves big");
    await type(field, " vendor-y ");
    await click(button("Save", details));
    expect(patches().at(-1)).toEqual({ entries: [{ ...key("a:big"), vendor: "vendor-y" }] });
    expect(q("[data-pool-vendor]")!.textContent).toContain("Served by vendor-y, as you set it.");
  });

  it("checks a model's sign-in from its details, and shows the answer", async () => {
    const at = Date.UTC(2026, 11, 14, 9, 30);
    pool = { ...pool, authAutoCheck: false, entries: patchEntry(key("a:mid"), { usable: false, whyNot: "unavailable", auth: { value: "missing", source: "observed" }, authEvidence: { refusedAt: at, lastCheck: null, checking: false } }) };
    serveFakeApi((path, method, body) => {
      if (path !== "/api/routing/pool/auth-check") return answer(path, method, body);
      calls.push({ path, method, body });
      const check = { outcome: "signed-in" as const, detail: "It answered.", checkedAt: at + 60_000, automatic: false };
      pool = { ...pool, entries: patchEntry(key("a:mid"), { usable: true, whyNot: null, auth: null, authEvidence: { refusedAt: null, lastCheck: check, checking: false } }) };
      return { check, pool };
    });
    await show();
    expect(q("[data-model-why]", row("a:mid"))!.textContent).toBe("Needs a key or sign-in. ");
    expect(q("[data-models-chats]")!.textContent).toBe("Chats start on mid, in Gamma");
    await menu("a:mid", "Details");
    expect(q("[data-pool-auth-check]")!.textContent).toContain(`Refused ${new Date(at).toLocaleString()}`);
    expect(q("[data-pool-auth-auto-off]")).not.toBeNull();
    await click(button("Check sign-in"));
    expect(calls.at(-1)).toEqual({ path: "/api/routing/pool/auth-check", method: "POST", body: key("a:mid") });
    expect(q("[data-model-why]", row("a:mid"))).toBeNull();
    expect(q("[data-models-chats]")!.textContent).toBe("Chats start on mid, in Alpha");
    serveFakeApi(answer);
  });
});

describe("the question about money", () => {
  beforeEach(() => {
    pool = { ...pool, accounts: [account("a"), account("b", { billing: "per-use", needsYes: true }), account("c", { billing: "unknown", needsYes: true })],
      entries: pool.entries.map((item) => (item.instanceId === "a" || nameOf(item) === "b:small" ? item : { ...item, usable: false, whyNot: "needs-yes" as const })) };
  });

  it("asks once per account that needs it, never per model, and the yes can be taken back", async () => {
    await show();
    expect(qa("[data-account-question]").map((item) => item.dataset.accountQuestion)).toEqual(["b", "c"]);
    expect(q('[data-account-question="b"] p')!.textContent).toBe("May Hattera spend money on Beta?");
    expect(q('[data-account-question="b"]')!.textContent).toContain("It charges for each use. 1 model waits for your answer. You allowed 1 of its models before, and it works.");
    expect(q('[data-account-question="c"]')!.textContent).toContain("Hattera does not know how it charges.");
    expect(q("[data-model-why]", row("b:big"))!.textContent).toBe("Waits for your yes to spend money. ");
    // No button for money on the row: only its menu.
    expect(qa("button", row("b:big")).map((item) => item.getAttribute("aria-label"))).toEqual(["Options for big"]);

    await click(button("Yes, Hattera may spend money on Beta"));
    expect(patches()).toEqual([{ accountYes: { instanceId: "b", yes: true } }]);
    expect(said()).toBe("Hattera may spend money on Beta now.");
    // The button that said yes is gone: the keyboard is on the way back.
    expect(document.activeElement).toBe(button("Undo"));
    expect(q('[data-account-question="b"]')).toBeNull();
    expect(q('[data-account-allowed="b"]')!.textContent).toContain("Hattera may spend money on Beta. You said yes on");
    expect(q("[data-model-why]", row("b:big"))).toBeNull();
    await click(button("Take back your yes to spend money on Beta"));
    expect(patches().at(-1)).toEqual({ accountYes: { instanceId: "b", yes: false } });
    expect(q('[data-account-question="b"]')).not.toBeNull();
  });

  it("can stop the models allowed one by one before, and offers no way back that would allow more", async () => {
    await show();
    expect(button("Stop spending any money on Gamma")).toBeUndefined();
    await click(button("Stop spending any money on Beta"));
    expect(patches()).toEqual([{ accountYes: { instanceId: "b", yes: false } }]);
    expect(button("Undo")).toBeUndefined();
  });
});

describe("what each level means", () => {
  it("shows the server's words, says who reads them, and saves the owner's or takes Hattera's again", async () => {
    await show();
    expect(q("[data-models-how]")!.textContent).toContain("The words in quotes are what a bot reads to judge how hard work is");
    expect(qa("[data-level-text]").map((item) => item.textContent)).toEqual(["“words hard”", "“words normal”", "“words easy”"]);
    expect(q("[data-level-note]", level("easy"))!.textContent).toBe(" Used only when something checks the result.");
    expect(q("[data-level-note]", level("hard"))).toBeNull();
    await levelMenu("Hard", "Change the words");
    const field = q<HTMLTextAreaElement>("textarea", level("hard"))!;
    expect(field.maxLength).toBe(200);
    await type(field, "several files at once");
    await click(button("Save", level("hard")));
    expect(patches()).toEqual([{ levelText: { hard: "several files at once" } }]);
    expect(q("[data-level-text]", level("hard"))!.textContent).toBe("“several files at once”");
    await levelMenu("Hard", "Change the words");
    await click(button("Use Hattera's words"));
    expect(patches().at(-1)).toEqual({ levelText: { hard: "" } });
    expect(q("[data-level-text]", level("hard"))!.textContent).toBe("“words hard”");
  });
});

describe("starting again from Hattera's draft", () => {
  const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
  const listed = () => [...document.querySelectorAll("[data-models-again-changes] li")].map((item) => item.textContent);

  it("asks first, shows what would change, and Undo gives the levels back", async () => {
    pool = { ...pool, entries: [...pool.entries, entry("a:old", { olderThan: key("a:big") })], groups: setupOf({ hard: "a:big a:old b:big", normal: "a:mid c:mid", easy: "b:small" }) };
    draftNow = setupOf({ extra_hard: "a:big a:old", hard: "b:big", normal: "c:mid a:mid" });
    await show();
    await click(button("Start again from Hattera's draft"));
    expect(patches()).toEqual([]);
    expect(dialog()!.textContent).toContain("What you removed stays removed.");
    // The older version goes along with the newer one: one change, not two.
    expect(listed()).toEqual(["Big One, in Alpha: Hard to Extra hard", "small, in Beta: Easy to no level", "Normal: the order inside it"]);
    await click(button("Cancel", dialog()!));
    expect(dialog()).toBeNull();
    expect(patches()).toEqual([]);
    await click(button("Start again from Hattera's draft"));
    await click(button("Start again", dialog()!));
    expect(patches()).toEqual([{ startFromDraft: true, version: 1 }]);
    expect(dialog()).toBeNull();
    expect(rowsIn(level("extra_hard"))).toEqual(["a:big"]);
    await click(button("Undo"));
    expect(lastGroups()).toEqual({ hard: "a:big a:old b:big", normal: "a:mid c:mid", easy: "b:small" });
  });

  it("says when nothing would move, and shows the models as they are when they changed meanwhile", async () => {
    draftNow = pool.groups;
    await show();
    await click(button("Start again from Hattera's draft"));
    expect(dialog()!.textContent).toContain("No model would move.");
    pool = { ...pool, version: 9, entries: [...pool.entries, entry("c:fresh")] };
    await click(button("Start again", dialog()!));
    expect(q("[role=alert]")!.textContent).toContain("The models changed since the draft was made.");
    expect(rowsIn(q('[data-models-section="not-placed"]')!)).toEqual(["c:fresh"]);
  });
});

describe("emptying a level", () => {
  it("takes every model out at once, and Undo puts them back as they stood", async () => {
    pool = { ...pool, entries: [...pool.entries, entry("a:old2", { olderThan: key("a:big") }), entry("a:old1", { olderThan: key("a:old2") }), entry("b:old", { olderThan: key("b:big") })], groups: setupOf({ hard: "a:big a:old2 a:old1 b:big b:old", normal: "a:mid c:mid", easy: "b:small" }) };
    await show();
    await levelMenu("Hard", "Take all models out");
    expect(lastGroups()).toEqual({ normal: "a:mid c:mid", easy: "b:small" });
    expect(level("hard").textContent).toBe("Hardgoes to Normal");
    await click(button("Undo"));
    expect(lastGroups().hard).toBe("a:big a:old2 a:old1 b:big b:old");
  });
});

describe("about 60 models over five accounts", () => {
  beforeEach(() => {
    const accounts = ["a", "b", "c", "d", "e"];
    store.instances = accounts.map((id) => engine(id, `Account ${id.toUpperCase()}`));
    const names = accounts.flatMap((id) => Array.from({ length: 12 }, (_, at) => `${id}:m${at}`));
    const at = (...places: number[]) => names.filter((name) => places.includes(Number(name.split(":m")[1]))).join(" ");
    pool = { ...pool, entries: names.map((name) => entry(name)), accounts: accounts.map((id) => account(id)), groups: setupOf({ extra_hard: at(0), hard: at(1), normal: at(2, 3, 4), easy: at(5) }) };
  });

  it("stays short: a long level folds, the unplaced ones are folded, and no row carries a badge", async () => {
    await show();
    expect(qa("[data-model-row]")).toHaveLength(5 + 5 + 8 + 5);
    expect(q("[data-model-new], [data-model-why], [data-model-reason]")).toBeNull();
    expect(button("Not placed (30)").getAttribute("aria-expanded")).toBe("false");
    await click(button("Show 7 more"));
    expect(rowsIn(level("normal"))).toHaveLength(15);
    await click(button("Not placed (30)"));
    expect(qa("[data-model-row]")).toHaveLength(60);
  });

  it("finds a model wherever it is, and keeps one that moved in sight", async () => {
    await show();
    await type(q<HTMLInputElement>("input[type=search]")!, "account c");
    expect(qa("[data-model-row]").every((item) => item.dataset.modelRow!.startsWith("c/"))).toBe(true);
    expect(qa("[data-model-row]")).toHaveLength(12);
    await pickLevel("Choose a level for m9", "Normal");
    await type(q<HTMLInputElement>("input[type=search]")!, "");
    // Last of 16 in a level that shows eight.
    expect(rowsIn(level("normal"))).toHaveLength(9);
    expect(rowsIn(level("normal")).at(-1)).toBe("c:m9");
  });

  it("opens the fold a Needs you link points into, with the model's details", async () => {
    await show();
    await act(async () => requestSettingsSpot(settingsSpot.poolModel("d", "m11")));
    expect(row("d:m11").id).toBe(settingsSpot.poolModel("d", "m11"));
    expect(row("d:m11").hasAttribute("data-settings-spot")).toBe(true);
    expect(q("[data-model-details]", row("d:m11"))).not.toBeNull();
  });
});
