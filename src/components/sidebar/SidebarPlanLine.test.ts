// @vitest-environment happy-dom
// UI-55: the sidebar's foot says how much of the plan is used this week,
// for the plan nearest its limit, and opens the one Usage page.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAppStore, StateSourceContext, StoreActionsContext, type StoreActions } from "@/state/app-store";
import { initialState, reducer, type Action } from "@/state/store";
import { weeklyPlanUsed, type PlanProvider, type PlanUsageReport } from "../planUsageReport";
import { clearPlanUsageReportCache } from "../usePlanUsageReport";

const { SidebarPlanLine } = await import("./SidebarPlanLine");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const closed = { available: false, remainingPercent: null, usedPercent: null, resetsAt: null };
const provider = (id: string, extra: Partial<PlanProvider>): PlanProvider => ({
  id, name: id, driver: "fixture", plan: "Pro", ok: true, error: null, fiveHour: closed, weekly: closed, extra: [], ...extra,
});
const weekly = (usedPercent: number) => ({ available: true, remainingPercent: 100 - usedPercent, usedPercent, resetsAt: null });
const metric = (used: number | null, remaining: number | null, windowSeconds: number) => ({
  id: "m", label: "Weekly", scope: null, unit: "percent" as const, used, remaining, limit: 100, windowSeconds, resetsAt: null,
});
const reporting = (metrics: ReturnType<typeof metric>[]) => ({ status: "current" as const, source: "fixture", collectedAt: null, message: null, dashboardUrl: null, metrics });
const report = (providers: PlanProvider[]): PlanUsageReport => ({ fetchedAt: "2026-12-17T00:00:00.000Z", providers });

describe("the plan's use this week", () => {
  it("takes the plan nearest its weekly limit, from the provider's reporting first", () => {
    expect(weeklyPlanUsed(report([provider("alpha", { weekly: weekly(38) }), provider("beta", { weekly: weekly(12) })]))).toEqual({ percent: 38, provider: "alpha" });
    // a seven-day percent metric outranks the older weekly window
    expect(weeklyPlanUsed(report([provider("alpha", { weekly: weekly(10), reporting: reporting([metric(null, 40, 604_800)]) })]))).toEqual({ percent: 60, provider: "alpha" });
    // a five-hour metric is not the week
    expect(weeklyPlanUsed(report([provider("alpha", { reporting: reporting([metric(90, 10, 18_000)]) })]))).toBeNull();
    // a provider that failed says nothing
    expect(weeklyPlanUsed(report([provider("alpha", { ok: false, weekly: weekly(99) })]))).toBeNull();
    expect(weeklyPlanUsed(null)).toBeNull();
  });
});

describe("the sidebar's plan line", () => {
  let host: HTMLDivElement;
  let root: Root;
  let sent: Action[];
  const render = async (answer: PlanUsageReport) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(answer))));
    const actions: StoreActions = { dispatch: (action) => { sent.push(action); }, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
    await act(async () => root.render(createElement(StoreActionsContext.Provider, { value: actions },
      createElement(StateSourceContext.Provider, { value: createAppStore(reducer, initialState) }, createElement(SidebarPlanLine)))));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  };
  beforeEach(() => {
    sent = [];
    clearPlanUsageReportCache();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("says the plan's use this week and opens the Usage page", async () => {
    await render(report([provider("alpha", { weekly: weekly(38) })]));
    const line = host.querySelector<HTMLButtonElement>("[data-sidebar-plan]")!;
    expect(line.textContent).toBe("Plan 38% used this week");
    await act(async () => line.click());
    expect(sent).toEqual([{ type: "toggleAppSettings", open: true, section: "usage" }]);
  });

  it("shows nothing when no plan reports a week", async () => {
    await render(report([provider("alpha", {})]));
    expect(host.querySelector("[data-sidebar-plan]")).toBeNull();
  });
});
