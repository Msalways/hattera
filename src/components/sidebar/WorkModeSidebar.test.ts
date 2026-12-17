// @vitest-environment happy-dom
// UI-21 in the sidebar: the switch at the top lists this mode's bots and
// rooms (their SV-10 tag; untagged ones show in both), keeps the open chat's
// row, says the mode in words, and the bot and room menus set the tag.
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serveFakeApi } from "@/testing/fake-api";
import { BotEditorStore, initialState, type Action, type AppState, type Bot, type Group, type useStore } from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({ calls: [] as Array<{ path: string; method: string; body: unknown }> }));
serveFakeApi((path, method, body) => {
  // the sidebar's foot reads the plan's use (UI-55); no plan reports here
  if (path.startsWith("/api/plan-usage")) return { fetchedAt: "2026-12-17T00:00:00.000Z", providers: [] };
  server.calls.push({ path, method, body });
  const id = path.split("/").at(-1)!;
  if (!body || typeof body !== "object") return {};
  if (path.startsWith("/api/bots/")) return { bot: { id, name: id, threadId: `t-${id}`, modelSelection: { instanceId: "fixture", model: "m" }, showsIn: (body as { showsIn: string }).showsIn === "both" ? undefined : (body as { showsIn: string }).showsIn } };
  return { group: { id, name: id, memberIds: [], threadId: `t-${id}`, showsIn: (body as { showsIn: string }).showsIn === "both" ? undefined : (body as { showsIn: string }).showsIn } };
});

const { Sidebar } = await import("../Sidebar");
const { setWorkMode } = await import("@/lib/work-mode");
const { ShowsInMenuItems } = await import("./ShowsInMenu");

const bot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({
  avatarUrl: null, createdAt: 0, id, threadId: `t-${id}`, name, title: "", description: "",
  notifications: true, color: "green", unread: false, modelSelection: { instanceId: "fixture", model: "fixture-model" },
  messages: [], ...extra,
});
const room = (id: string, name: string, extra: Partial<Group> = {}): Group => ({
  id, threadId: `t-${id}`, name, memberIds: ["pepper"], defaultResponder: { kind: "mentions" }, bulletin: "",
  unread: false, createdAt: 0, working: false, messages: [], setupCompletedAt: 1, ...extra,
} as Group);

const state = (extra: Partial<AppState> = {}): AppState => ({
  ...initialState,
  bots: [bot("pepper", "Pepper", { showsIn: "personal" }), bot("builder", "Builder", { showsIn: "code" }), bot("hazel", "Hazel")],
  groups: [room("home", "Home room", { showsIn: "personal" }), room("shop", "Shop room", { showsIn: "code" }), room("all", "All hands")],
  selectedId: "hazel",
  activeView: "chat",
  ...extra,
});

let host: HTMLDivElement;
let root: Root;
let sent: Action[];

async function render(value: AppState, node: ReactElement = createElement(Sidebar, { open: true, onClose: () => {} })) {
  const ctx = {
    state: value,
    dispatch: (action: Action) => { sent.push(action); },
    flushBotPatches: async () => null,
    refreshInstances: async () => {},
    refreshModels: async () => {},
  } as unknown as ReturnType<typeof useStore>;
  await act(async () => root.render(createElement(BotEditorStore, { value: ctx, children: node })));
}
const names = () => [...host.querySelectorAll("[data-sidebar-bot-row], [data-sidebar-group-row]")].map((row) =>
  row.hasAttribute("data-sidebar-bot-row") ? row.getAttribute("data-sidebar-bot-row") : row.getAttribute("data-sidebar-group-row"));
const modeButton = (mode: string) => host.querySelector<HTMLButtonElement>(`[data-work-mode="${mode}"]`)!;

beforeEach(() => {
  sent = [];
  server.calls.length = 0;
  localStorage.clear();
  setWorkMode("personal");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = "";
});

describe("the Personal / Code switch in the sidebar", () => {
  it("lists this mode's bots and rooms and the untagged ones, and switching changes the list but not the open chat", async () => {
    await render(state());
    expect(modeButton("personal").getAttribute("aria-pressed")).toBe("true");
    expect(modeButton("code").getAttribute("aria-pressed")).toBe("false");
    expect(host.querySelector('[role="group"][aria-label="Mode"]')!.textContent).toBe("PersonalCode");
    expect(names().sort()).toEqual(["all", "hazel", "home", "pepper"]);

    await act(async () => modeButton("code").click());
    expect(document.documentElement.dataset.mode).toBe("code");
    expect(modeButton("code").getAttribute("aria-pressed")).toBe("true");
    expect(names().sort()).toEqual(["all", "builder", "hazel", "shop"]);
    // switching opens nothing and closes nothing
    expect(sent).toEqual([]);
  });

  it("keeps the open conversation's row when it belongs to the other mode", async () => {
    await render(state({ selectedId: "builder" }));
    expect(names()).toContain("builder");
    expect(names()).not.toContain("shop");
  });

  it("is one button that says the mode on the icons rail", async () => {
    await render(state(), createElement(Sidebar, { open: true, onClose: () => {}, collapseToIcons: true }));
    const toggle = host.querySelector<HTMLButtonElement>("button[data-work-mode-switch]")!;
    expect(toggle.getAttribute("aria-label")).toBe("Mode: Personal. Switch to Code");
    await act(async () => toggle.click());
    expect(host.querySelector("button[data-work-mode-switch]")!.getAttribute("aria-label")).toBe("Mode: Code. Switch to Personal");
  });
});

describe("Shows in, on a bot's or room's menu", () => {
  it("marks the current choice and saves a new one through the server, folding its answer in", async () => {
    const onDone = vi.fn();
    const items = (current: { showsIn?: "personal" | "code" }, target: { kind: "bot" | "room"; id: string }) =>
      createElement(ShowsInMenuItems, { target, current, dispatch: (action: Action) => { sent.push(action); }, onDone });
    await render(state(), items({}, { kind: "bot", id: "hazel" }));
    const choice = (value: string) => host.querySelector<HTMLButtonElement>(`[data-shows-in="${value}"]`)!;
    expect([...host.querySelectorAll("[role=menuitemradio]")].map((item) => [item.textContent, item.getAttribute("aria-checked")])).toEqual([
      ["Personal and Code", "true"], ["Personal only", "false"], ["Code only", "false"],
    ]);
    await act(async () => choice("code").click());
    expect(onDone).toHaveBeenCalled();
    expect(server.calls).toEqual([{ path: "/api/bots/hazel", method: "PATCH", body: { showsIn: "code" } }]);
    expect(sent).toEqual([{ type: "botPatched", bot: expect.objectContaining({ id: "hazel", showsIn: "code" }) }]);

    server.calls.length = 0;
    sent = [];
    await render(state(), items({ showsIn: "personal" }, { kind: "room", id: "home" }));
    expect(choice("personal").getAttribute("aria-checked")).toBe("true");
    await act(async () => choice("both").click());
    expect(server.calls).toEqual([{ path: "/api/groups/home", method: "PATCH", body: { showsIn: "both" } }]);
    expect(sent[0]).toMatchObject({ type: "groupPatched", group: { id: "home" } });
    // the current choice again sends nothing
    server.calls.length = 0;
    await act(async () => choice("personal").click());
    expect(server.calls).toEqual([]);
  });
});
