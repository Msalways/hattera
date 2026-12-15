// @vitest-environment happy-dom
// Setup notices in the sidebar (model facts in Needs you): only setup items
// the owner has not dismissed, each in words; a click opens Settings, Model
// routing, on the item's spot; Dismiss marks it seen through the read route,
// and a notice the server no longer lists is gone.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serveFakeApi } from "@/testing/fake-api";
import { onNavigate } from "@/lib/router/history";
import type { Route } from "@/lib/router/routes";
import { fixedSource, StateSourceContext, StoreActionsContext, type StoreActions } from "@/state/app-store";
import { initialState, type Action } from "@/state/store";
import type { NeedsYouBotItem, NeedsYouItem, NeedsYouSetupItem } from "../../shared/api/needs-you";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method: string; body: unknown }>,
  handle: (_path: string, _method: string, _body: unknown): unknown => ({}),
}));
serveFakeApi((path, method, body) => {
  server.calls.push({ path, method, body });
  return server.handle(path, method, body);
});

const spot = vi.hoisted(() => ({ asked: [] as string[] }));
vi.mock("@/lib/settings-spot", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/settings-spot")>(),
  requestSettingsSpot: (id: string) => { spot.asked.push(id); },
}));

const { NeedsYouSetupNotices, openSetupNotices } = await import("./NeedsYouSetupNotices");

const setup = (id: string, kind: NeedsYouSetupItem["kind"], subject: NeedsYouSetupItem["subject"], link: string, extra: Partial<NeedsYouSetupItem> = {}): NeedsYouSetupItem => ({
  id, kind, where: null, subject, link, createdAt: 1, mode: "both", blocking: kind === "price_change", durable: true, read: "new", ...extra,
});
const approval: NeedsYouBotItem = {
  id: "card:t:m", kind: "approval", botId: "pepper", where: { threadId: "t" }, link: "/bot/pepper/thread/t", createdAt: 9, mode: "both", blocking: true, durable: false, read: "new",
};
const price = setup("setup:price_change:oc:beta:4", "price_change", { instanceId: "oc", engine: "OpenCode", model: "beta", became: "metered" }, "/?settings=routing#routing-pool-oc%2Fbeta");
const check = setup("setup:permission_check:pi:1:fail", "permission_check", { instanceId: "pi", engine: "pi", check: "fail" }, "/?settings=routing#routing-enforcement-pi");
const checkError = setup("setup:permission_check:oc::error", "permission_check", { instanceId: "oc", engine: "OpenCode", check: "error" }, "/?settings=routing#routing-enforcement-oc");
const recheck = setup("setup:permission_check:cl:2.0.0:unchecked", "permission_check", { instanceId: "cl", engine: "Claude", recheck: "1.0.0" }, "/?settings=routing#routing-enforcement-cl");
const signIn = setup("setup:sign_in_blocked:oc:paid:7", "sign_in_blocked", { instanceId: "oc", engine: "OpenCode", model: "paid" }, "/?settings=routing#routing-pool-oc%2Fpaid");
const moved = setup("setup:model_change:cl:alias:8", "model_change", { instanceId: "cl", engine: "Claude", model: "alias", ran: "Fixture One", runs: "Fixture Two" }, "/?settings=routing#routing-pool-cl%2Falias");
const dismissed = setup("setup:price_change:oc:old:2", "price_change", { instanceId: "oc", engine: "OpenCode", model: "old", became: "gone" }, "/?settings=routing", { read: "seen" });

let host: HTMLDivElement;
let root: Root;
let dispatched: Action[];
const routes: Route[] = [];
let stopNavigate: () => void;

const render = (items: NeedsYouItem[] | null) => {
  const actions: StoreActions = {
    dispatch: (action) => { dispatched.push(action); },
    flushBotPatches: async () => null,
    refreshInstances: async () => {},
    refreshModels: async () => {},
  };
  return act(async () => root.render(
    createElement(StoreActionsContext.Provider, { value: actions },
      createElement(StateSourceContext.Provider, { value: fixedSource({ ...initialState, needsYou: items }) }, createElement(NeedsYouSetupNotices)))));
};

beforeEach(() => {
  server.calls.length = 0;
  spot.asked.length = 0;
  routes.length = 0;
  dispatched = [];
  stopNavigate = onNavigate((route) => routes.push(route));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  stopNavigate();
  await act(async () => root.unmount());
  host.remove();
});

const rows = () => [...host.querySelectorAll<HTMLElement>("[data-needs-you-item]")];

describe("Needs you setup notices", () => {
  it("shows nothing before the list arrives, nor with only bot items or dismissed notices", async () => {
    await render(null);
    expect(host.innerHTML).toBe("");
    await render([approval, dismissed]);
    expect(host.innerHTML).toBe("");
    expect(openSetupNotices([approval, dismissed, price])).toEqual([price]);
  });

  it("says each notice in words, with the engine and the model", async () => {
    await render([approval, price, check, checkError, recheck, signIn, moved, dismissed]);
    expect(host.querySelector("[data-needs-you-setup]")!.textContent).toContain("Needs you");
    expect(rows().map((row) => [row.dataset.needsYouItem, row.querySelector("button")!.textContent])).toEqual([
      ["price_change", "beta on OpenCode is no longer free: it is now paid per use."],
      ["permission_check", "pi acted without asking in its permission check, so it takes no role that writes code."],
      ["permission_check", "OpenCode's permission check could not tell, so it takes no role that writes code."],
      ["permission_check", "Claude was updated. Your choice for version 1.0.0 does not carry over, so it takes no role that writes code until it passes its check or you decide again."],
      ["sign_in_blocked", "paid on OpenCode was refused for a missing or bad key or sign-in."],
      ["model_change", "alias on Claude now runs Fixture Two, not Fixture One as when you admitted it."],
    ]);
  });

  it("a click opens Settings, Model routing, on the notice's spot", async () => {
    await render([price, check]);
    await act(async () => rows()[1]!.querySelector("button")!.click());
    expect(spot.asked).toEqual(["routing-enforcement-pi"]);
    expect(routes).toEqual([{ view: { kind: "home" }, settings: "routing" }]);
    await act(async () => rows()[0]!.querySelector("button")!.click());
    expect(spot.asked).toEqual(["routing-enforcement-pi", "routing-pool-oc/beta"]);
  });

  it("Dismiss marks it seen and takes the server's list; a notice the server dropped is gone", async () => {
    server.handle = (path, method) => {
      if (path === "/api/needs-you/read" && method === "PUT") return { items: [{ ...price, read: "seen" }, check] };
      throw new Error(`unexpected ${method} ${path}`);
    };
    await render([price, check]);
    await act(async () => (rows()[0]!.querySelector('button[aria-label="Dismiss"]') as HTMLButtonElement).click());
    expect(server.calls).toEqual([{ path: "/api/needs-you/read", method: "PUT", body: { itemIds: [price.id], read: "seen" } }]);
    expect(dispatched).toEqual([{ type: "needsYouHydrated", items: [{ ...price, read: "seen" }, check] }]);
    // The store's new list (the condition cleared on the server, or seen).
    await render([{ ...price, read: "seen" }, check]);
    expect(rows().map((row) => row.dataset.needsYouItem)).toEqual(["permission_check"]);
    await render([]);
    expect(host.innerHTML).toBe("");
  });

  it("says when a dismiss could not be saved", async () => {
    server.handle = () => { throw new Error("The read state could not be saved."); };
    await render([price]);
    await act(async () => (rows()[0]!.querySelector('button[aria-label="Dismiss"]') as HTMLButtonElement).click());
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Could not dismiss it: The read state could not be saved.");
    expect(rows()).toHaveLength(1);
  });
});
