// @vitest-environment happy-dom
// P1-21: the owner's per-bot model for one group thread. Opening the picker
// reads the pool and the thread's overrides; choosing an in-pool model sets
// the override, choosing the bot's default clears it. Every request goes to
// an in-process fake of the routing API with neutral placeholder names.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PoolEntry, PoolResponse, RoomOverridesResponse } from "../../shared/routing";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method: string; body: unknown }>,
  handle: (_path: string, _method: string, _body: any): unknown => ({}),
}));

vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    server.calls.push({ path, method, body });
    return server.handle(path, method, body);
  }),
  useStore: () => ({ state: { instances: [{ instanceId: "engine-1", displayName: "Engine One" }] }, dispatch: vi.fn() }),
}));

const { RoomModelOverrides } = await import("./RoomModelOverrides");

const entry = (model: string): PoolEntry => ({
  instanceId: "engine-1", model, variant: "", vendor: null, vendorSource: "engine", tier: "standard", tierSource: "owner", tierBasis: "owner", check: false, status: "in_pool",
  place: "host", addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null,
});
const pool: PoolResponse = { version: 1, tiers: ["standard"], entries: [entry("model-default"), entry("model-m")] };
const members = [
  { id: "bot-a", name: "Bot A", modelSelection: { instanceId: "engine-1", model: "model-default" } },
  { id: "bot-b", name: "Bot B", modelSelection: { instanceId: "engine-1", model: "model-default" } },
];
const PATH = "/api/routing/rooms/thread-t/overrides";
let overrides: RoomOverridesResponse;

let host: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  overrides = { threadId: "thread-t", overrides: [] };
  server.calls.length = 0;
  server.handle = (path, method, body) => {
    if (path === "/api/routing/pool") return pool;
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
  await act(async () => root.render(createElement(RoomModelOverrides, { threadId: "thread-t", members: members as never })));
});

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
  it("reads nothing until opened, then lists each member on its default", async () => {
    expect(server.calls).toEqual([]);
    await act(async () => host.querySelector("button")!.click());
    expect(server.calls.map((call) => call.path).sort()).toEqual(["/api/routing/pool", PATH]);
    expect(select("bot-a").value).toBe("");
    expect(select("bot-b").value).toBe("");
    expect([...select("bot-b").options].map((option) => option.textContent)).toEqual([
      "Bot's default (Engine One · model-default)", "Engine One · model-default", "Engine One · model-m",
    ]);
  });

  it("sets one bot's model for the thread, and clears it back to the default", async () => {
    await act(async () => host.querySelector("button")!.click());
    await choose(select("bot-b"), "engine-1/model-m/");
    expect(server.calls.at(-1)).toEqual({ path: `${PATH}/bot-b`, method: "PUT", body: { selection: { instanceId: "engine-1", model: "model-m" } } });
    expect(select("bot-b").value).toBe("engine-1/model-m/");
    expect(select("bot-a").value).toBe("");
    expect(host.querySelector("button")!.textContent).toContain("1");
    await choose(select("bot-b"), "");
    expect(server.calls.at(-1)).toMatchObject({ path: `${PATH}/bot-b`, method: "DELETE" });
    expect(select("bot-b").value).toBe("");
  });
});
