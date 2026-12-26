// @vitest-environment happy-dom
// P1-21: the owner's per-bot model for one group thread. The list lives in
// room setup (QW-3): it reads the pool and the thread's overrides when the
// sheet shows it; choosing an in-pool model sets the override, choosing the
// bot's default clears it. Models are named by the engine's catalog, never by
// their ids. Every request goes to an in-process fake of the routing API with
// neutral placeholder names.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serveFakeApi } from "@/testing/fake-api";
import type { PoolEntry, PoolResponse, RoomOverridesResponse } from "../../shared/routing";
import * as stubbedStore from "@/state/store";
import { createServerCache, ServerCacheContext } from "@/state/server-cache";
/** Each render gets its own server cache, as each app window does. */
const withCache = (node: ReturnType<typeof createElement>) =>
  createElement(ServerCacheContext.Provider, { value: createServerCache() }, node);


(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method: string; body: unknown }>,
  handle: (_path: string, _method: string, _body: any): unknown => ({}),
}));

vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { instances: [
    { instanceId: "engine-1", displayName: "Engine One", models: { default: "model-default", options: [{ id: "model-default", label: "Placeholder Large" }, { id: "model-m", label: "Placeholder Medium" }, { id: "model-x", label: "Placeholder Same" }] } },
    { instanceId: "engine-2", displayName: "Engine Two", models: { default: "model-y", options: [{ id: "model-y", label: "Placeholder Same" }] } },
  ] }, dispatch: vi.fn() }),
}));

serveFakeApi((path, method, body) => {
  server.calls.push({ path, method, body });
  return server.handle(path, method, body);
});

const { RoomModelOverrides } = await import("./RoomModelOverrides");

const NAMES: Record<string, string> = { "model-default": "Placeholder Large", "model-m": "Placeholder Medium", "model-x": "Placeholder Same", "model-y": "Placeholder Same" };
const entry = (model: string): PoolEntry => ({
  instanceId: "engine-1", model, variant: "", vendor: null, vendorSource: "engine", tier: "standard", tierSource: "owner", tierBasis: "owner", check: false, status: "in_pool",
  place: "host", addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, admittedByRule: null, priceChange: null, modelChange: null,
  usable: true, whyNot: null, isNew: false, suggestedGroup: null, olderThan: null, placedBy: null, alsoAs: [], shownAs: { name: NAMES[model]!, exactId: null, from: "listing", disagrees: false },
});
const pool: PoolResponse = {
  version: 1, tiers: ["standard"], entries: [entry("model-default"), entry("model-m")],
  levelText: { extra_hard: "x", hard: "h", normal: "n", easy: "e", very_easy: "v" }, keepUpToDate: true, waiting: [], levelChanges: [],
    groups: { extra_hard: [], very_easy: [], hard: [], normal: [{ instanceId: "engine-1", model: "model-default", variant: "" }], easy: [] }, groupsBy: "owner", draft: null, accounts: [],
};
const twoEngines: PoolResponse = { ...pool, entries: [...pool.entries, entry("model-x"), { ...entry("model-y"), instanceId: "engine-2" }] };
const members = [
  { id: "bot-a", name: "Bot A", modelSelection: { instanceId: "engine-1", model: "model-default" } },
  { id: "bot-b", name: "Bot B", modelSelection: { instanceId: "engine-1", model: "model-default" } },
];
const PATH = "/api/routing/rooms/thread-t/overrides";
let overrides: RoomOverridesResponse;
let served: PoolResponse;

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  overrides = { threadId: "thread-t", overrides: [] };
  served = pool;
  server.calls.length = 0;
  server.handle = (path, method, body) => {
    if (path === "/api/routing/pool") return served;
    if (path === PATH && method === "GET") return overrides;
    const botId = path.slice(PATH.length + 1);
    const rest = overrides.overrides.filter((override) => override.botId !== botId);
    overrides = {
      threadId: "thread-t",
      overrides: method === "PUT" ? [...rest, { botId, selection: body.selection, poolStatus: "in_pool", available: true, setAt: 2 }] : rest,
    };
    return overrides;
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

const show = () => act(async () => root.render(withCache(createElement(RoomModelOverrides, { threadId: "thread-t", members: members as never }))));

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const select = (botId: string) => host.querySelector<HTMLSelectElement>(`[data-room-model-bot="${botId}"] select`)!;
const choose = (node: HTMLSelectElement, value: string) => act(async () => {
  node.value = value;
  node.dispatchEvent(new Event("change", { bubbles: true }));
});

describe("RoomModelOverrides", () => {
  it("reads the pool when shown and lists each member on its default, by friendly name", async () => {
    await show();
    expect(server.calls.map((call) => call.path).sort()).toEqual(["/api/routing/pool", PATH]);
    expect(select("bot-a").value).toBe("");
    expect(select("bot-b").value).toBe("");
    expect([...select("bot-b").options].map((option) => option.textContent)).toEqual([
      "Bot's default (Placeholder Large, in Engine One)", "Placeholder Large, in Engine One", "Placeholder Medium, in Engine One",
    ]);
    expect(host.textContent).not.toMatch(/model-/);
  });

  it("names each model with the program it runs in, so the same model in two programs reads as two", async () => {
    served = twoEngines;
    await show();
    expect([...select("bot-a").options].map((option) => option.textContent)).toEqual([
      "Bot's default (Placeholder Large, in Engine One)", "Placeholder Large, in Engine One", "Placeholder Medium, in Engine One", "Placeholder Same, in Engine One", "Placeholder Same, in Engine Two",
    ]);
  });

  it("offers a model nobody placed, but not a removed one or one that waits for a yes to spend money, and says why a chosen one cannot run", async () => {
    served = { ...twoEngines, entries: [entry("model-default"), { ...entry("model-m"), status: "removed_by_owner", usable: false, whyNot: "removed" },
      { ...entry("model-x"), usable: false, whyNot: "needs-yes" }, { ...entry("model-y"), instanceId: "engine-2", status: "offered" }] };
    overrides = { threadId: "thread-t", overrides: [{ botId: "bot-a", selection: { instanceId: "engine-1", model: "model-x" }, poolStatus: "offered", available: true, setAt: 1 }] };
    await show();
    expect([...select("bot-b").options].map((option) => option.value)).toEqual(["", "engine-1/model-default/", "engine-2/model-y/"]);
    expect(host.querySelector('[data-room-model-bot="bot-a"] p')!.textContent).toBe("waits for your yes to spend money");
  });

  it("sets one bot's model for the thread, and clears it back to the default", async () => {
    await show();
    await choose(select("bot-b"), "engine-1/model-m/");
    expect(server.calls.at(-1)).toEqual({ path: `${PATH}/bot-b`, method: "PUT", body: { selection: { instanceId: "engine-1", model: "model-m" } } });
    expect(select("bot-b").value).toBe("engine-1/model-m/");
    expect(select("bot-a").value).toBe("");
    await choose(select("bot-b"), "");
    expect(server.calls.at(-1)).toMatchObject({ path: `${PATH}/bot-b`, method: "DELETE" });
    expect(select("bot-b").value).toBe("");
  });
});
