// @vitest-environment happy-dom
// UI-17: the run sheet ("Why this model") and the model sheet's routing row.
// The sheet shows what was asked for and what ran, flagging a difference,
// who chose it, the route decision's candidates best first and what was left
// out, tokens and cost or "Price unknown". "Let routing choose" drops a pin
// through the server and says when it could not. Only fetch is substituted;
// every model name comes from the fixtures, none from the components.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WhyThisModel } from "../../../shared/api/why-model";
import { BotEditorStore, initialState, type InstanceInfo, type useStore } from "@/state/store";
import { RoutingChoice } from "./RoutingChoice";
import { RunSheet } from "./RunSheet";

let root: Root;
let host: HTMLDivElement;
const network = vi.fn<typeof fetch>();
const settle = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 20)); }); };
const engine = (instanceId: string, displayName: string, options: { id: string; label: string }[]) =>
  ({ instanceId, displayName, driverKind: "fake", snapshot: { state: "available" }, models: { default: options[0]!.id, options } }) as unknown as InstanceInfo;
const instances = [engine("engine-a", "Engine A", [{ id: "model-a", label: "Model Alpha" }, { id: "model-a-mini", label: "Alpha Mini" }]), engine("engine-b", "Engine B", [{ id: "model-b", label: "Model Beta" }])];
const why = (overrides: Partial<WhyThisModel> = {}): WhyThisModel => ({
  threadId: "t1", botId: "pepper", source: "router", requested: { instanceId: "engine-a", model: "model-a" }, actual: "model-a", differs: false,
  decision: {
    id: "d1", roleId: "builder", tier: "standard", level: null, levelReason: null, why: null, chosenBy: "router-top", reason: null, decidedAt: 1,
    candidates: [
      { instanceId: "engine-b", model: "model-b", variant: "", vendor: null, tier: "standard", rank: 2, verified: false, headroom: "some", priceBasis: "metered", reasons: ["costs more"] },
      { instanceId: "engine-a", model: "model-a", variant: "", vendor: null, tier: "standard", rank: 1, verified: true, headroom: "ample", priceBasis: "subscription", reasons: ["on your plan", "verified"] },
    ],
    excluded: [{ instanceId: "engine-a", model: "model-a-mini", variant: "", vendor: null, tier: "economy", code: "tier", detail: "below the builder role's tiers" }],
  },
  tokens: { input: 12_000, output: 800 }, cost: null, ...overrides,
});
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function mount(element: ReturnType<typeof createElement>) {
  const value = { state: { ...initialState, instances }, dispatch: vi.fn() } as unknown as ReturnType<typeof useStore>;
  return act(() => root.render(createElement(BotEditorStore, { value, children: element })));
}
const sheet = () => document.querySelector('[data-testid="run-sheet"]') as HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", network);
  network.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

describe("the run sheet", () => {
  it("shows the level, the lead's sentence, and why this model took it", async () => {
    const base = why();
    network.mockImplementation(async () => reply({ ...base, decision: { ...base.decision!, level: "easy", levelReason: "one known pattern", why: "Next in Easy: the first is at its limit." } }));
    await mount(createElement(RunSheet, { threadId: "t1", botId: "pepper", onClose: () => {} }));
    await vi.waitFor(async () => { await settle(); expect(sheet().querySelector("[data-work-level]")).not.toBeNull(); });
    expect(sheet().querySelector("[data-work-level]")!.parentElement!.textContent).toBe("Easy · “one known pattern”");
    expect(sheet().querySelector("[data-run-reason]")!.textContent).toBe("Next in Easy: the first is at its limit.");
  });

  it("reads the conversation's run and shows asked, ran, who chose, why, tokens and price unknown", async () => {
    network.mockImplementation(async () => reply(why()));
    await mount(createElement(RunSheet, { threadId: "t1", botId: "pepper", onClose: () => {} }));
    await vi.waitFor(async () => { await settle(); expect(sheet().querySelector("[data-run-sheet-body]")).not.toBeNull(); });
    expect(String(network.mock.calls[0]![0])).toBe("/api/threads/t1/why-model?bot=pepper");
    expect(sheet().querySelector("[data-run-asked]")!.textContent).toBe("Model Alpha");
    expect(sheet().querySelector("[data-run-actual]")!.textContent).toBe("Model Alpha");
    expect(sheet().querySelector("[data-run-differs]")).toBeNull();
    expect(sheet().querySelector("[data-run-source]")!.textContent).toBe("Model routing, at this conversation's first message");
    expect(sheet().querySelector("[data-run-reason]")!.textContent).toBe("It was the router's top candidate.");
    expect(sheet().querySelector("[data-run-kind]")!.textContent).toBe("Task kind: builder");
    const candidates = [...sheet().querySelectorAll("[data-run-candidate]")];
    expect(candidates.map((row) => row.getAttribute("data-run-candidate"))).toEqual(["1", "2"]);
    expect(candidates[0]!.hasAttribute("data-chosen")).toBe(true);
    expect(candidates[0]!.textContent).toContain("on your plan; verified");
    expect(sheet().querySelector("[data-run-excluded]")!.textContent).toBe("Alpha Mini: below the builder role's tiers");
    expect(sheet().querySelector("[data-run-tokens]")!.textContent).toBe(`${(12_000).toLocaleString()} in, 800 out`);
    expect(sheet().querySelector("[data-run-cost]")!.textContent).toBe("Price unknown");
  });

  it("flags a run whose actual model differs, and says whose figure the cost is", async () => {
    network.mockImplementation(async () => reply(why({ actual: "model-a-mini", differs: true, cost: { usd: 0.38, source: "reported" } })));
    await mount(createElement(RunSheet, { threadId: "t1", botId: "pepper", onClose: () => {} }));
    await vi.waitFor(async () => { await settle(); expect(sheet().querySelector("[data-run-differs]")).not.toBeNull(); });
    expect(sheet().querySelector("[data-run-actual]")!.textContent).toBe("Alpha Mini");
    expect(sheet().querySelector("[data-run-differs]")!.textContent).toBe("The engine ran a different model than the one asked for.");
    expect(sheet().querySelector("[data-run-cost]")!.textContent).toBe("$0.38, as the engine reported");
  });

  it("without routing: the bot's own model, no decision, an estimated cost, the engine not heard from yet", async () => {
    network.mockImplementation(async () => reply(why({ source: "bot", decision: null, actual: null, tokens: null, cost: { usd: 0.0042, source: "estimated" } })));
    await mount(createElement(RunSheet, { threadId: "t1", botId: "pepper", onClose: () => {} }));
    await vi.waitFor(async () => { await settle(); expect(sheet().querySelector("[data-run-sheet-body]")).not.toBeNull(); });
    expect(sheet().querySelector("[data-run-source]")!.textContent).toBe("The bot's own model (model routing does not choose it)");
    expect(sheet().querySelector("[data-run-reason]")).toBeNull();
    expect(sheet().querySelector("[data-run-actual]")!.textContent).toBe("The engine has not said yet.");
    expect(sheet().querySelector("[data-run-tokens]")!.textContent).toBe("None reported yet");
    expect(sheet().querySelector("[data-run-cost]")!.textContent).toBe("About $0.0042, from the price list");
  });

  it("tells anyone but the owner it is the owner's, and offers Retry when the read fails", async () => {
    network.mockImplementationOnce(async () => reply({ error: "no" }, 403));
    await mount(createElement(RunSheet, { threadId: "t1", botId: "pepper", onClose: () => {} }));
    await vi.waitFor(async () => { await settle(); expect(sheet().textContent).toContain("Only the owner of this Hattera"); });
    act(() => root.unmount());
    root = createRoot(host);
    network.mockImplementationOnce(async () => reply({ error: "boom" }, 500));
    network.mockImplementationOnce(async () => reply(why()));
    await mount(createElement(RunSheet, { threadId: "t1", botId: "pepper", onClose: () => {} }));
    await vi.waitFor(async () => { await settle(); expect(sheet().querySelector('[role="alert"]')).not.toBeNull(); });
    await act(() => (sheet().querySelector('[role="alert"] button') as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(sheet().querySelector("[data-run-sheet-body]")).not.toBeNull(); });
  });
});

describe("Let routing choose", () => {
  it("names routing's pick and the task kind, and opens the run", async () => {
    network.mockImplementation(async () => reply(why()));
    const onWhy = vi.fn();
    await mount(createElement(RoutingChoice, { botId: "pepper", threadId: "t1", routing: "router", modelName: "Model Alpha", onWhy, onReleased: () => {} }));
    await vi.waitFor(async () => { await settle(); expect(host.querySelector("[data-routing-detail]")!.textContent).toBe("Picked by routing for this thread: Model Alpha, builder"); });
    expect(host.querySelector("[data-let-routing-choose]")!.getAttribute("aria-checked")).toBe("true");
    await act(() => (host.querySelector("[data-why-this-model]") as HTMLButtonElement).click());
    expect(onWhy).toHaveBeenCalledTimes(1);
    // Choosing it while routing chooses already asks nothing of the server.
    await act(() => (host.querySelector("[data-let-routing-choose]") as HTMLButtonElement).click());
    expect(network.mock.calls.filter(([, init]) => init?.method === "DELETE")).toEqual([]);
  });

  it("before the first message says routing picks then, with no run to open", async () => {
    await mount(createElement(RoutingChoice, { botId: "pepper", threadId: "t1", routing: "pending", modelName: "Model Alpha", onWhy: () => {}, onReleased: () => {} }));
    expect(host.querySelector("[data-routing-detail]")!.textContent).toBe("Model routing picks this conversation's model when the first message is sent.");
    expect(host.querySelector("[data-why-this-model]")).toBeNull();
    expect(network).not.toHaveBeenCalled();
  });

  it("drops the owner's pin through the server, and says when it could not", async () => {
    const onReleased = vi.fn();
    network.mockImplementationOnce(async () => reply({ error: "boom" }, 503));
    await mount(createElement(RoutingChoice, { botId: "pepper", threadId: "t1", routing: "person", modelName: "Model Beta", onWhy: () => {}, onReleased }));
    expect(host.textContent).toContain("Pinned for this thread: Model Beta");
    expect(host.querySelector("[data-let-routing-choose]")!.getAttribute("aria-checked")).toBe("false");
    await act(() => (host.querySelector("[data-let-routing-choose]") as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(host.querySelector('[role="alert"]')!.textContent).toBe("Could not hand the choice back to routing. Try again."); });
    expect(onReleased).not.toHaveBeenCalled();
    network.mockImplementationOnce(async () => reply({ released: true }));
    await act(() => (host.querySelector("[data-let-routing-choose]") as HTMLButtonElement).click());
    await vi.waitFor(async () => { await settle(); expect(onReleased).toHaveBeenCalledTimes(1); });
    const calls = network.mock.calls.map(([url, init]) => [String(url), init?.method]);
    expect(calls).toEqual([["/api/threads/t1/model-pin?bot=pepper", "DELETE"], ["/api/threads/t1/model-pin?bot=pepper", "DELETE"]]);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});
