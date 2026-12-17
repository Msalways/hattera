// @vitest-environment happy-dom
// The live team map (UI-33): each card wears the same ring as the bot's
// sidebar row and follows the same frames; it says what the bot does now,
// where, on which model (the one that ran; Auto with routing on, never the
// bot's old fixed model), its last result and one button. The title line
// counts the states; Board and List switch, List is the default on a phone;
// New bot opens the new-bot dialog; the Chief of Staff is set on the team
// header.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppStore, StateSourceContext, StoreActionsContext, useAppSelector, type AppStore, type StoreActions } from "@/state/app-store";
import { initialState, reducer, type Action, type AppState, type Bot, type Group, type InstanceInfo } from "@/state/store";
import { buildTeamMapSections } from "@/lib/team-map";
import type { Presence } from "../../../shared/api/presence";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/interface-mode", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => true,
}));
vi.mock("@/components/Avatar", () => ({ BotAvatar: () => null }));
vi.mock("@/components/CanvasComputers", () => ({ CanvasComputers: () => null }));
vi.mock("@/components/DesktopCapabilities", () => ({ useCaptionChrome: () => ({ dragProps: {} }) }));

const { BotListItem } = await import("../sidebar/BotListItem");
const { botRowProps } = await import("../sidebar/botRow");
const { TeamMapList } = await import("./TeamMapList");
const { TeamMapPage } = await import("../TeamMapPage");

const bot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({
  avatarUrl: null, createdAt: 0, id, threadId: `t-${id}`, name, title: "", description: "",
  notifications: true, color: "green", unread: false, modelSelection: { instanceId: "fixture", model: "fixture-small" },
  messages: [], tasks: [{ threadId: `t-${id}`, title: `${name} chat`, createdAt: 1 }], ...extra,
});
const failedTurn = [
  { id: "u1", role: "user", kind: "text", text: "check the site", at: 1 },
  { id: "e1", role: "bot", kind: "activity", at: 2, tool: { name: "error: rate limited", ok: false } },
] as Bot["messages"];
const room = { id: "room-1", name: "Launch", threadId: "room-thread", tasks: [{ threadId: "room-thread", title: "Launch", createdAt: 1 }],
  memberIds: ["pepper", "quill"], messages: [], defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, createdAt: 0 } as unknown as Group;

/** Five bots: working (in a room), needs you, failed, idle, and one whose
 * conversations are routed. Pepper is the General team's Chief. */
const team = (): Bot[] => [
  bot("pepper", "Pepper", { busy: true, activity: "working", chiefOfStaff: true }),
  bot("quill", "Quill", { busy: true, activity: "waiting-on-you" }),
  bot("scout", "Scout", { messages: failedTurn }),
  bot("hazel", "Hazel", { modelSelection: { instanceId: "other", model: "fixture-large" } }),
  bot("builder", "Builder", { busy: true, activity: "working", tasks: [{ threadId: "t-builder", title: "Fix failing test", createdAt: 1, busy: true, modelRouting: "router" }] }),
];
const instances = [
  { instanceId: "fixture", capabilities: { agentsMcp: true }, models: { options: [{ id: "fixture-large", label: "Fixture Large" }, { id: "fixture-small", label: "Fixture Small" }] } },
  { instanceId: "other", capabilities: {}, models: { options: [] } },
] as unknown as InstanceInfo[];
const presence = (botId: string, extra: Partial<Presence>): Presence => ({ botId, state: "idle", since: 1, where: null, last: null, ...extra });
const livePresence = (): AppState["presence"] => ({
  pepper: presence("pepper", { state: "working", where: { threadId: "room-thread", roomId: "room-1" }, model: "fixture-large",
    line: { kind: "tool", tool: "read", subject: "src/cart/total.ts" }, last: { ok: true, at: Date.now() - 120_000, text: "Found the cart bug" } }),
  quill: presence("quill", { state: "needs_you", where: { threadId: "t-quill" }, line: { kind: "ask", text: "Send the boiler email?" } }),
  scout: presence("scout", { state: "failed", line: { kind: "result", text: "rate limited" }, last: { ok: false, at: Date.now() - 60_000 } }),
  // with routing on and no model reported yet: Auto, never fixture-small
  builder: presence("builder", { state: "working", where: { threadId: "t-builder" } }),
});

let host: HTMLDivElement;
let root: Root;
let store: AppStore;
let sent: Action[];

function SidebarRows() {
  const state = useAppSelector((value) => value);
  return createElement("div", { "data-sidebar": "" }, state.bots.map((candidate) =>
    createElement(BotListItem, { key: candidate.id, ...botRowProps(state, vi.fn(), candidate, { density: "comfortable", quiet: false, query: "", onMenu: vi.fn() }) })));
}
function MapList() {
  const bots = useAppSelector((value) => value.bots);
  return createElement(TeamMapList, { sections: buildTeamMapSections(bots), canManage: true });
}

async function render(node: ReturnType<typeof createElement>, extra: Partial<AppState> = {}) {
  store = createAppStore(reducer, { ...initialState, bots: team(), groups: [room], instances, presence: livePresence(), ...extra });
  const actions: StoreActions = {
    dispatch: (action) => { sent.push(action); },
    flushBotPatches: async () => null,
    refreshInstances: async () => {},
    refreshModels: async () => {},
  };
  await act(async () => root.render(
    createElement(StoreActionsContext.Provider, { value: actions },
      createElement(StateSourceContext.Provider, { value: store }, node))));
}
const frame = (action: Action) => act(async () => store.dispatch(action));
const sidebarRing = (id: string) => host.querySelector<HTMLElement>(`[data-sidebar-bot-row="${id}"] [data-testid="presence-ring"]`)?.dataset.ring ?? null;
const mapRow = (id: string) => host.querySelector<HTMLElement>(`[data-map-row="${id}"]`)!;
const mapRing = (id: string) => mapRow(id).querySelector<HTMLElement>('[data-testid="presence-ring"]')?.dataset.ring ?? null;
const part = (id: string, name: string) => mapRow(id).querySelector<HTMLElement>(`[data-testid="${name}"]`);
const IDS = ["pepper", "quill", "scout", "hazel", "builder"];

beforeEach(() => {
  sent = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.stubGlobal("fetch", (path: string) => Promise.resolve(new Response(JSON.stringify(path === "/api/team-map" ? { collaborations: [], queued: [], running: [] } : {}))));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("live team map cards", () => {
  it("wear the same ring as the sidebar rows, and follow the same frames", async () => {
    await render(createElement("div", null, createElement(SidebarRows), createElement(MapList)));
    expect(IDS.map(mapRing)).toEqual(["working", "needs_you", "failed", null, "working"]);
    expect(IDS.map(mapRing)).toEqual(IDS.map(sidebarRing));
    expect(IDS.map((id) => part(id, "map-status")!.textContent)).toEqual(["Working", "Needs you", "Failed", "Idle", "Working"]);

    // Quill's question is answered and it works again; Pepper finishes
    await frame({ type: "botPatched", bot: { ...team()[1], busy: true, activity: "working" } });
    await frame({ type: "botPatched", bot: { ...team()[0], busy: false, activity: "idle" } });
    expect(IDS.map(mapRing)).toEqual([null, "working", "failed", null, "working"]);
    expect(IDS.map(mapRing)).toEqual(IDS.map(sidebarRing));
  });

  it("say what each bot does now, where, on which model, its last result, and give one button", async () => {
    await render(createElement(MapList));
    expect(part("pepper", "map-now")!.textContent).toBe("Reading total.ts");
    expect(part("pepper", "map-where")!.textContent).toBe("In Launch");
    // the model the engine says ran, by the picker's name
    expect(part("pepper", "map-model")!.textContent).toBe("Fixture Large");
    expect(part("pepper", "map-model")!.dataset.modelSource).toBe("actual");
    expect(part("pepper", "map-last")!.textContent).toBe("Last: Found the cart bug, 2 min ago");
    expect(part("quill", "map-now")!.textContent).toBe("Asks you: Send the boiler email?");
    expect(part("quill", "map-where")!.textContent).toBe("In Quill chat");
    expect(part("scout", "map-last")!.textContent).toBe("Last: Failed, 1 min ago");
    // routed, no model reported: Auto, never the bot's fixed model
    expect(part("builder", "map-model")!.textContent).toBe("Auto");
    expect(part("builder", "map-where")!.textContent).toBe("In Fix failing test");
    // idle, its own fixed model (not listed by its engine: the id as is)
    expect(part("hazel", "map-model")!.textContent).toBe("fixture-large");
    expect(part("hazel", "map-where")).toBeNull();
    expect(IDS.map((id) => mapRow(id).querySelector<HTMLElement>("[data-map-action]")!.textContent))
      .toEqual(["Watch Pepper", "Answer Quill", "See what failed", "Open Hazel", "Watch Builder"]);

    // a frame for the next step changes the line
    await frame({ type: "presenceChanged", presence: { ...livePresence().pepper!, line: { kind: "tool", tool: "command", subject: "pnpm test cart" } } });
    expect(part("pepper", "map-now")!.textContent).toBe("Running pnpm test cart");
    // the model that ran arrives for Builder: it replaces Auto
    await frame({ type: "presenceChanged", presence: { ...livePresence().builder!, model: "fixture-large" } });
    expect(part("builder", "map-model")!.textContent).toBe("Fixture Large");
  });

  it("opens the room a bot works in from its one button, and the waiting thread for a question", async () => {
    await render(createElement(MapList));
    await act(async () => mapRow("pepper").querySelector<HTMLElement>("[data-map-action]")!.click());
    expect(sent).toContainEqual({ type: "revealThread", threadId: "room-thread" });
    sent = [];
    await act(async () => mapRow("quill").querySelector<HTMLElement>("[data-map-action]")!.click());
    expect(sent).toContainEqual({ type: "revealThread", threadId: "t-quill" });
    sent = [];
    // an idle bot opens as its sidebar row would
    await act(async () => mapRow("hazel").querySelector<HTMLElement>("[data-map-action]")!.click());
    expect(sent).toEqual([{ type: "select", id: "hazel" }]);
  });

  it("sets the Chief of Staff on the team header; a bot whose engine cannot coordinate cannot take it", async () => {
    await render(createElement(MapList));
    const picker = host.querySelector<HTMLSelectElement>('[data-chief-picker=""]')!;
    expect(picker.value).toBe("pepper");
    const hazel = [...picker.options].find((option) => option.value === "hazel")!;
    expect(hazel.disabled).toBe(true);
    expect(hazel.textContent).toBe("Hazel (cannot contact teammates)");
    await act(async () => {
      picker.value = "quill";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(sent).toEqual([{ type: "updateBot", botId: "quill", patch: { chiefOfStaff: true } }]);
    sent = [];
    await act(async () => {
      picker.value = "";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(sent).toEqual([{ type: "updateBot", botId: "pepper", patch: { chiefOfStaff: false } }]);
  });
});

describe("the team map page", () => {
  const phone = (matches: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width: 767.98px") ? matches : false, addEventListener: () => {}, removeEventListener: () => {} }));

  it("counts the states on the title line, switches Board and List, and opens New bot", async () => {
    phone(false);
    await render(createElement(TeamMapPage));
    expect(host.textContent).toContain("Live: who is doing what, on which model");
    expect(host.querySelector('[data-testid="team-map-counts"]')!.textContent).toBe("2 working, 1 need you, 1 failed, 1 idle");
    // a wide window opens on the Board
    expect(host.querySelector("[data-team-canvas]")).not.toBeNull();
    expect(host.querySelector("[data-team-map-list]")).toBeNull();
    await act(async () => host.querySelector<HTMLElement>('[data-map-view="list"]')!.click());
    expect(host.querySelector("[data-team-canvas]")).toBeNull();
    expect(host.querySelectorAll("[data-map-row]")).toHaveLength(5);
    expect(host.querySelector('[data-map-view="list"]')!.getAttribute("aria-checked")).toBe("true");
    await act(async () => host.querySelector<HTMLElement>("[data-map-new-bot]")!.click());
    expect(sent).toContainEqual({ type: "toggleNewBot", open: true });
    // the counts follow the frames
    await frame({ type: "botPatched", bot: { ...team()[1], busy: false, activity: "idle" } });
    expect(host.querySelector('[data-testid="team-map-counts"]')!.textContent).toBe("2 working, 0 need you, 1 failed, 2 idle");
  });

  it("opens on the List on a phone", async () => {
    phone(true);
    await render(createElement(TeamMapPage));
    expect(host.querySelector("[data-team-map-list]")).not.toBeNull();
    expect(host.querySelector("[data-team-canvas]")).toBeNull();
  });

  it("shows the Board cards live too", async () => {
    phone(false);
    await render(createElement(TeamMapPage));
    const card = host.querySelector<HTMLElement>('[data-map-card="quill"]')!;
    expect(card.querySelector('[data-testid="presence-ring"]')!.getAttribute("data-ring")).toBe("needs_you");
    expect(card.querySelector("[data-map-action]")!.textContent).toBe("Answer Quill");
    expect(host.querySelector('[data-chief-picker=""]')).not.toBeNull();
  });
});
