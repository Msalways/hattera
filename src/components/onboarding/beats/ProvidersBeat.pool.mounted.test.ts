// @vitest-environment happy-dom
// First run with model routing on: every model works as it is, so "You are
// ready" asks one thing only, and only where it has to: whether Hattera may
// spend money on an account that charges per use or whose billing nobody
// knows. Names are the fixture's own, never the component's.
import { act, createElement } from "react";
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
const entry = (overrides: Partial<PoolEntry> & Pick<PoolEntry, "instanceId" | "model">): PoolEntry => ({
  variant: "", vendor: "vendor-x", vendorSource: "engine", tier: "standard", tierSource: "suggested", tierBasis: "price", check: false, status: "offered", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, admittedByRule: null, priceChange: null, modelChange: null,
  usable: true, whyNot: null, isNew: false, suggestedGroup: null, olderThan: null, placedBy: null, alsoAs: [], shownAs: { name: overrides.model, exactId: null, from: "listing", disagrees: false }, ...overrides,
});

let pool: PoolResponse;
const calls: Array<{ method: string; body: unknown }> = [];
let root: Root;
let host: HTMLDivElement;

function mount(routingSpine: boolean) {
  const instances = [ready("p1", "Provider Alpha"), ready("p2", "Provider Beta")];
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
  pool = {
    version: 1, tiers: [], entries: [entry({ instanceId: "p1", model: "model-a" }), entry({ instanceId: "p2", model: "model-b", usable: false, whyNot: "needs-yes" })],
    levelText: { extra_hard: "x", hard: "h", normal: "n", easy: "e", very_easy: "v" }, keepUpToDate: true, waiting: [], levelChanges: [],
    groups: { extra_hard: [], very_easy: [], hard: [], normal: [{ instanceId: "p1", model: "model-a", variant: "" }], easy: [] }, groupsBy: "hattera", draft: null,
    accounts: [{ instanceId: "p1", billing: "subscription", yesAt: null, needsYes: false }, { instanceId: "p2", billing: "unknown", yesAt: null, needsYes: true }],
  };
  serveFakeApi((path, method, body) => {
    if (path !== "/api/routing/pool") throw new Error(`unexpected ${method} ${path}`);
    calls.push({ method, body });
    if (method === "PATCH") {
      const { instanceId, yes } = body.accountYes;
      pool = { ...pool, version: pool.version + 1, accounts: pool.accounts.map((item) => item.instanceId === instanceId ? { ...item, yesAt: yes ? 5 : null, needsYes: !yes } : item) };
    }
    return pool;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("the providers screen with model routing on", () => {
  it("asks only the account that needs it about money, takes the yes and lets it be taken back", async () => {
    await mount(true);
    await vi.waitFor(() => expect(host.querySelector("[data-account-question]")).not.toBeNull());
    expect([...host.querySelectorAll<HTMLElement>("[data-account-question]")].map((row) => row.dataset.accountQuestion)).toEqual(["p2"]);
    expect(host.querySelector("[data-account-question]")!.textContent).toContain("May Hattera spend money on Provider Beta?Hattera does not know how it charges.");
    await act(async () => button(host, "Yes, it may")!.click());
    expect(calls.at(-1)).toEqual({ method: "PATCH", body: { accountYes: { instanceId: "p2", yes: true } } });
    await vi.waitFor(() => expect(host.querySelector("[data-account-question]")).toBeNull());
    await act(async () => button(host, "Take it back")!.click());
    expect(calls.at(-1)).toEqual({ method: "PATCH", body: { accountYes: { instanceId: "p2", yes: false } } });
    await vi.waitFor(() => expect(host.querySelector("[data-account-question]")).not.toBeNull());
  });

  it("asks nothing when no account needs it", async () => {
    pool.accounts = pool.accounts.filter((account) => !account.needsYes);
    await mount(true);
    await vi.waitFor(() => expect(host.querySelector("[data-spending-step]")).not.toBeNull());
    expect(host.querySelector("[data-spending-step]")!.childElementCount).toBe(0);
  });

  it("does not read the models while model routing is off", async () => {
    await mount(false);
    expect(host.querySelector("h1")?.textContent).toBe("You are ready");
    expect(calls).toEqual([]);
  });
});
