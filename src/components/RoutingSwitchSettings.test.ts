// @vitest-environment happy-dom
// The owner's model routing switch: for everyone, per team, and the restart
// it asks for when routing was turned on since the server started.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({
  config: null as Record<string, unknown> | null, sections: ["Web", "Security"], request: vi.fn(), dispatch: vi.fn(),
}));
vi.mock("@/state/app-store", () => ({ useStoreDispatch: () => fixture.dispatch }));
vi.mock("@/state/resources", () => ({ useConfig: () => fixture.config, useSections: () => ({ sections: fixture.sections, sectionsStatus: "ready" }) }));
vi.mock("@/lib/api", () => ({ request: fixture.request }));

const { RoutingSwitchSettings } = await import("./RoutingSwitchSettings");
const { modelRoutingOffered, routingAwaitsRestart, teamRoutingRunning } = await import("@/lib/feature-flags");

let root: Root;
let host: HTMLElement;
const show = async () => { await act(async () => root.render(createElement(RoutingSwitchSettings))); };
const team = (name: string) => host.querySelector<HTMLSelectElement>(`select[data-routing-team="${name}"]`)!;
const pick = (name: string, value: string) => act(async () => {
  team(name).value = value;
  team(name).dispatchEvent(new Event("change", { bubbles: true }));
});
const sent = () => fixture.request.mock.calls.map(([, options]) => (options as { body: unknown }).body);

beforeEach(() => {
  fixture.config = { features: { routingSpine: false }, routing: { everyone: false, teams: {} } };
  fixture.request.mockReset().mockResolvedValue({ saved: true });
  fixture.dispatch.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete (window as { ogb?: unknown }).ogb;
});

describe("the routing switch", () => {
  it("turns routing on for everyone", async () => {
    await show();
    await act(async () => host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(sent()).toEqual([{ features: { routingSpine: true } }]);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "configStatus", config: { saved: true } });
  });

  it("turns it on for one team, keeps the other teams' choices, and lets a team follow everyone again", async () => {
    fixture.config = { features: { routingSpine: true }, routing: { everyone: false, teams: { Security: "off" } } };
    await show();
    expect([team("").value, team("Web").value, team("Security").value]).toEqual(["follow", "follow", "off"]);
    await pick("Web", "on");
    await pick("Security", "follow");
    expect(sent()).toEqual([{ routing: { teams: { Security: "off", Web: "on" } } }, { routing: { teams: {} } }]);
  });

  it("says a restart is needed only when routing was turned on since the start, and restarts the app that runs the server", async () => {
    await show();
    expect(host.querySelector("[data-routing-restart]")).toBeNull();
    const relaunch = vi.fn(async () => false);
    (window as { ogb?: unknown }).ogb = { relaunch };
    fixture.config = { features: { routingSpine: false }, routing: { everyone: false, teams: { Web: "on" } } };
    await show();
    await act(async () => host.querySelector<HTMLButtonElement>("[data-routing-restart] button")!.click());
    expect(relaunch).toHaveBeenCalledOnce();
    expect(host.querySelector('[data-routing-restart] [role="alert"]')).not.toBeNull();
    fixture.config = { features: { routingSpine: true }, routing: { everyone: false, teams: { Web: "on" } } };
    await show();
    expect(host.querySelector("[data-routing-restart]")).toBeNull();
  });

  it("says when a choice could not be saved, and shows nothing for a server without the switch", async () => {
    fixture.request.mockRejectedValueOnce(new Error("The disk is full"));
    await show();
    await pick("Web", "on");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("The disk is full");
    fixture.config = { features: { routingSpine: true } };
    await show();
    expect(host.innerHTML).toBe("");
  });
});

describe("what the app takes from the choices", () => {
  it("routes a team by its own choice, else everyone's, and only while routing runs", () => {
    const config = (running: boolean, everyone: boolean, teams: Record<string, "on" | "off">) => ({ features: { routingSpine: running }, routing: { everyone, teams } });
    expect(teamRoutingRunning(config(true, false, { Web: "on" }), " Web ")).toBe(true);
    expect(teamRoutingRunning(config(true, false, { Web: "on" }), "Security")).toBe(false);
    expect(teamRoutingRunning(config(true, true, { "": "off" }), undefined)).toBe(false);
    expect(teamRoutingRunning(config(true, true, {}), "toString")).toBe(true);
    expect(teamRoutingRunning(config(false, true, {}), "Web")).toBe(false);
    expect(teamRoutingRunning({ features: { routingSpine: true } }, "Web")).toBe(true);
    expect(routingAwaitsRestart(config(false, false, { Web: "off" }))).toBe(false);
    expect(routingAwaitsRestart({ features: { routingSpineFailed: true }, routing: { everyone: true, teams: {} } })).toBe(false);
    expect(modelRoutingOffered(config(false, false, {}))).toBe(true);
    expect(modelRoutingOffered({ features: {} })).toBe(false);
  });
});
