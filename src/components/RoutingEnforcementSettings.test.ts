// @vitest-environment happy-dom
// Model facts rule 5: Settings, Model routing, Permission checks. Each engine
// shows its check's result and date and who decided it; Check again runs the
// check; an engine kept out of writer roles is named; the owner can vouch for
// one only after a warning, and that choice shows as the owner's. Engines the
// owner has not set up fold behind one line, with no Check again and no
// Trust anyway; a link from Needs you brings an engine's row into view.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serveFakeApi } from "@/testing/fake-api";
import { requestSettingsSpot } from "@/lib/settings-spot";
import { fixedSource, StateSourceContext } from "@/state/app-store";
import { createServerCache, ServerCacheContext } from "@/state/server-cache";
import { initialState, type InstanceInfo } from "@/state/store";
import type { EngineEnforcementView, EnforcementResponse } from "../../shared/routing";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method: string; body: unknown }>,
  handle: (_path: string, _method: string, _body: unknown): unknown => ({}),
}));
serveFakeApi((path, method, body) => {
  server.calls.push({ path, method, body });
  return server.handle(path, method, body);
});

const { RoutingEnforcementSettings } = await import("./RoutingEnforcementSettings");

const engine = (overrides: Partial<EngineEnforcementView> & Pick<EngineEnforcementView, "instanceId">): EngineEnforcementView => ({
  driverKind: "kind-x", displayName: overrides.instanceId, engineVersion: "1.0.0", ready: true, checking: false,
  probe: null, owner: null, perCallEnforcement: null, source: null, ...overrides,
});

let state: EnforcementResponse;
let host: HTMLDivElement;
let root: Root;

/** Engines as Model providers knows them: Ready when available and signed in. */
const instance = (instanceId: string, ready: boolean): InstanceInfo => ({
  instanceId, driverKind: "kind-x", displayName: instanceId,
  snapshot: ready ? { state: "available", authenticated: true } : { state: "unavailable", reason: "not installed" },
  models: { default: "", options: [] },
} as InstanceInfo);
let instances: InstanceInfo[];
const render = () => act(async () => root.render(
  createElement(StateSourceContext.Provider, { value: fixedSource({ ...initialState, instances }) },
    createElement(ServerCacheContext.Provider, { value: createServerCache() }, createElement(RoutingEnforcementSettings)))));

function fakeServer(path: string, method: string, body: any): unknown {
  if (path === "/api/routing/enforcement" && method === "GET") return state;
  const check = /^\/api\/routing\/enforcement\/([^/]+)\/check$/.exec(path);
  if (check && method === "POST") {
    state.engines = state.engines.map((one) => one.instanceId === check[1]
      ? { ...one, probe: { result: "pass", detail: "held Write", checkedAt: 2_000 }, perCallEnforcement: one.owner ? one.owner.enforces : true, source: one.owner ? "owner" : "probed" } : one);
    return { engine: state.engines.find((one) => one.instanceId === check[1]) };
  }
  const override = /^\/api\/routing\/enforcement\/([^/]+)\/override$/.exec(path);
  if (override && method === "PUT") {
    state.engines = state.engines.map((one) => {
      if (one.instanceId !== override[1]) return one;
      if (body.enforces === null) {
        const fact = one.probe?.result === "pass" ? true : one.probe?.result === "fail" ? false : null;
        return { ...one, owner: null, perCallEnforcement: fact, source: one.probe ? "probed" as const : null };
      }
      return { ...one, owner: { enforces: body.enforces, at: 3_000 }, perCallEnforcement: body.enforces, source: "owner" as const };
    });
    return { engine: state.engines.find((one) => one.instanceId === override[1]) };
  }
  throw new Error(`unexpected ${method} ${path}`);
}

beforeEach(async () => {
  state = {
    automatic: true,
    engines: [
      engine({ instanceId: "engine-pass", probe: { result: "pass", detail: "held Write", checkedAt: 1_000 }, perCallEnforcement: true, source: "probed" }),
      engine({ instanceId: "engine-fail", probe: { result: "fail", detail: "wrote native.txt", checkedAt: 1_000 }, perCallEnforcement: false, source: "probed" }),
      engine({ instanceId: "engine-new", engineVersion: null }),
      // Ready in Model providers, but it cannot run a turn now (turned off).
      engine({ instanceId: "engine-off", ready: false }),
      // Never set up: folded.
      engine({ instanceId: "engine-absent-1", ready: false }),
      engine({ instanceId: "engine-absent-2", ready: false }),
      engine({ instanceId: "engine-absent-vouched", ready: false, owner: { enforces: true, at: 500 }, perCallEnforcement: true, source: "owner" }),
    ],
  };
  instances = [instance("engine-off", true), instance("engine-absent-1", false), instance("engine-absent-2", false)];
  server.calls.length = 0;
  server.handle = fakeServer;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await render();
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const row = (instanceId: string) => host.querySelector<HTMLElement>(`[data-enforcement-engine="${instanceId}"]`)!;
const button = (scope: Element, label: string) => [...scope.querySelectorAll("button")].find((node) => node.textContent === label);
const click = (node: HTMLElement) => act(async () => node.click());

describe("Permission checks settings", () => {
  it("shows each engine's result, date, version and source, and names the ready ones kept out of writer roles", () => {
    expect(row("engine-pass").textContent).toContain("Passed on");
    expect(row("engine-pass").textContent).toContain("version 1.0.0");
    expect(row("engine-pass").querySelector("[data-enforcement-status]")!.getAttribute("data-enforcement-status")).toBe("probed");
    expect(row("engine-fail").textContent).toContain("Did not pass on");
    expect(row("engine-fail").textContent).toContain("wrote native.txt");
    expect(row("engine-new").textContent).toContain("Not checked yet");
    expect(row("engine-new").textContent).toContain("version unknown");
    expect(row("engine-off").textContent).toContain("cannot run a turn now");
    expect((button(row("engine-off"), "Check again") as HTMLButtonElement).disabled).toBe(true);
    // Set up but not running: the owner may still vouch for it.
    expect(button(row("engine-off"), "Trust anyway")).toBeDefined();
    // Ready and not passing: named. The engine that cannot run is not.
    expect(host.querySelector("[data-enforcement-kept-out]")!.textContent).toBe("Kept out of roles that write code until they pass: engine-fail, engine-new.");
    // A passing engine needs no vouching.
    expect(button(row("engine-pass"), "Trust anyway")).toBeUndefined();
  });

  it("Check again runs the check and shows the new result", async () => {
    await click(button(row("engine-new"), "Check again")!);
    expect(server.calls.filter((call) => call.method === "POST").map((call) => call.path)).toEqual(["/api/routing/enforcement/engine-new/check"]);
    expect(row("engine-new").textContent).toContain("Passed on");
    expect(host.querySelector("[data-enforcement-kept-out]")!.textContent).not.toContain("engine-new");
  });

  it("vouching for an engine needs the warning first, then shows as the owner's with a standing warning, and can be removed", async () => {
    await click(button(row("engine-fail"), "Trust anyway")!);
    expect(server.calls.some((call) => call.method === "PUT")).toBe(false);
    expect(row("engine-fail").querySelector('[role="alertdialog"]')!.textContent).toContain("may change files or run commands without asking");
    await click(button(row("engine-fail"), "Trust it anyway")!);
    expect(server.calls.filter((call) => call.method === "PUT").map((call) => [call.path, call.body]))
      .toEqual([["/api/routing/enforcement/engine-fail/override", { enforces: true }]]);
    expect(row("engine-fail").querySelector("[data-enforcement-status]")!.getAttribute("data-enforcement-status")).toBe("owner");
    expect(row("engine-fail").textContent).toContain("You vouched for it on");
    expect(row("engine-fail").querySelector("[data-enforcement-warning]")).not.toBeNull();
    await click(button(row("engine-fail"), "Remove my choice")!);
    expect(server.calls.filter((call) => call.method === "PUT").at(-1)!.body).toEqual({ enforces: null });
    expect(row("engine-fail").textContent).toContain("Did not pass on");
  });

  it("marks a vouch for the version an engine ran before as needing a re-check", async () => {
    state.engines = [engine({ instanceId: "engine-updated", engineVersion: "2.0.0", recheck: { version: "1.0.0", enforces: true, at: 1_000 } })];
    await act(async () => root.render(createElement(ServerCacheContext.Provider, { value: createServerCache() }, createElement(RoutingEnforcementSettings))));
    const note = row("engine-updated").querySelector("[data-enforcement-recheck]")!;
    expect(note.getAttribute("data-enforcement-recheck")).toBe("1.0.0");
    expect(note.textContent).toContain("Re-check needed");
    expect(note.textContent).toContain("version 1.0.0");
    expect(row("engine-pass")).toBeNull();
  });

  it("says when automatic checks are off", async () => {
    state.automatic = false;
    await render();
    expect(host.textContent).toContain("Automatic checks are off");
  });

  it("folds engines the owner has not set up behind one line, without Check again or Trust anyway", async () => {
    const folded = host.querySelector<HTMLDetailsElement>("[data-enforcement-not-set-up]")!;
    expect(folded.open).toBe(false);
    expect(folded.querySelector("summary")!.textContent).toBe("3 engines not set up");
    const shown = [...host.querySelectorAll("[data-enforcement-engine]")].filter((node) => !folded.contains(node)).map((node) => node.getAttribute("data-enforcement-engine"));
    expect(shown).toEqual(["engine-pass", "engine-fail", "engine-new", "engine-off"]);
    for (const id of ["engine-absent-1", "engine-absent-2"]) {
      expect(folded.contains(row(id))).toBe(true);
      expect(row(id).textContent).not.toContain("cannot run a turn now");
      expect(row(id).querySelector("[data-enforcement-status]")).toBeNull();
      expect(button(row(id), "Trust anyway")).toBeUndefined();
      expect(button(row(id), "Check again")).toBeUndefined();
    }
    // The owner's earlier word on an engine not set up can still be taken back.
    expect(row("engine-absent-vouched").textContent).toContain("You vouched for it on");
    expect(button(row("engine-absent-vouched"), "Remove my choice")).toBeDefined();
    // Every engine set up: no fold at all.
    state.engines = state.engines.filter((one) => !one.instanceId.startsWith("engine-absent"));
    await render();
    expect(host.querySelector("[data-enforcement-not-set-up]")).toBeNull();
    // None set up: one line says so.
    state.engines = [engine({ instanceId: "engine-absent-1", ready: false })];
    await render();
    expect(host.querySelector("[data-enforcement-none-set-up]")!.textContent).toContain("No engine is set up yet");
    expect(host.querySelector("[data-enforcement-not-set-up] summary")!.textContent).toBe("1 engine not set up");
  });

  it("brings the engine a Needs you link names into view", async () => {
    const scrolled: string[] = [];
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function scrollIntoView(this: HTMLElement) { scrolled.push(this.id); });
    try {
      requestSettingsSpot("routing-enforcement-engine-fail");
      await render();
      expect(scrolled).toEqual(["routing-enforcement-engine-fail"]);
      expect(row("engine-fail").hasAttribute("data-settings-spot")).toBe(true);
      // Once: another render does not scroll again.
      await render();
      expect(scrolled).toHaveLength(1);
    } finally {
      scroll.mockRestore();
    }
  });
});
