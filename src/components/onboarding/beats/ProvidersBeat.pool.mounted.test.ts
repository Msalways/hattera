// @vitest-environment happy-dom
// First run with model routing on: the pool starts empty (only the owner
// admits models), so "You are ready" also offers the models the signed-in
// providers list, in one step per provider at the tiers their listed prices
// suggest. Without it every chat failed with "No pool entry can serve the
// general role". Names are the fixture's own, never the component's.
import { act, createElement } from "react";
import { listed, poolOf } from "../../../../server/testing/pool-fixture";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { serveFakeApi } from "@/testing/fake-api";
import { createServerCache, ServerCacheContext } from "@/state/server-cache";
import type { InstanceInfo } from "@/state/store";
import type { PoolEntry, PoolResponse } from "../../../../shared/routing";

const store = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => ({ ...await importOriginal<typeof import("@/state/store")>(), api: store.api }));
vi.mock("@/components/Avatar", () => ({ MausAvatar: () => null }));
vi.mock("@/components/ProviderIcons", () => ({ InstanceProviderMark: () => null }));
vi.mock("@/components/EngineSetup", async () => {
  const { createElement: h } = await import("react");
  return { EngineSetup: ({ instance }: { instance: InstanceInfo }) => h("div", { "data-setup-for": instance.instanceId }) };
});
const { BotEditorStore, initialState } = await import("@/state/store");
const { ProvidersBeat } = await import("./ProvidersBeat");

const ready = (instanceId: string, displayName: string): InstanceInfo => ({
  instanceId, driverKind: `kind-${instanceId}`, displayName, install: { docsUrl: "https://example.test" },
  snapshot: { state: "available", authenticated: true }, models: { default: "m", options: [] },
});
const entry = (overrides: Partial<PoolEntry> & Pick<PoolEntry, "instanceId" | "model">): PoolEntry => listed({
  variant: "", vendor: "vendor-x", vendorSource: "engine", tier: "standard", tierSource: "suggested", tierBasis: "price", check: false, status: "offered", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, admittedByRule: null, priceChange: null, modelChange: null, ...overrides,
});

let pool: PoolResponse;
const calls: Array<{ method: string; body: unknown }> = [];
let root: Root;
let host: HTMLDivElement;

function mount(routingSpine: boolean) {
  const instances = [ready("p1", "Provider Alpha")];
  store.api.mockResolvedValue({ instances });
  const value = { state: { ...initialState, instances, config: { ...initialState.config, features: { routingSpine } } }, dispatch: store.dispatch } as never;
  const beat = createElement(ProvidersBeat, { onNext: vi.fn(), onSkip: vi.fn() });
  return act(async () => root.render(createElement(ServerCacheContext.Provider, { value: createServerCache() },
    createElement(BotEditorStore, { value, children: beat }))));
}
const button = (scope: ParentNode, text: string) => Array.from(scope.querySelectorAll("button")).find((b) => b.textContent === text);

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  store.api.mockReset();
  calls.length = 0;
  pool = { ...poolOf([]), entries: [
    entry({ instanceId: "p1", model: "model-a", tier: "economy" }),
    entry({ instanceId: "p1", model: "model-b", tier: "premium" }),
  ], rules: [] };
  serveFakeApi((path, method, body) => {
    if (path !== "/api/routing/pool") throw new Error(`unexpected ${method} ${path}`);
    calls.push({ method, body });
    if (method === "PATCH") {
      pool = { ...pool, version: pool.version + 1, entries: pool.entries.map((item) => item.instanceId === body.admitAll.instanceId ? { ...item, status: "in_pool" as const } : item) };
    }
    return pool;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("the providers screen with model routing on", () => {
  it("offers the ready providers' models in one step, and says chats wait for it", async () => {
    await mount(true);
    await vi.waitFor(() => expect(host.querySelector("[data-pool-first-run]")).not.toBeNull());
    const step = host.querySelector("[data-pool-first-run]")!;
    expect(step.textContent).toContain("Nothing is in the model pool yet, so your bots cannot start a chat.");
    const row = step.querySelector('[data-pool-first-run-engine="p1"]')!;
    expect(row.textContent).toContain("Provider Alpha");
    await act(async () => button(row, "Admit these models")!.click());
    expect(calls.at(-1)).toEqual({ method: "PATCH", body: { admitAll: { instanceId: "p1" } } });
    await vi.waitFor(() => expect(host.querySelector("[data-pool-first-run]")).toBeNull());
    expect(host.textContent).toContain("The model pool has 2 models your bots can use.");
  });

  it("shows nothing about the pool while model routing is off", async () => {
    await mount(false);
    expect(host.querySelector("h1")?.textContent).toBe("You are ready");
    expect(host.querySelector("[data-pool-first-run]")).toBeNull();
    expect(calls).toEqual([]);
  });
});
