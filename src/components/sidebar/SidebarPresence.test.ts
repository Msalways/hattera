// @vitest-environment happy-dom
// The sidebar with presence (UI-20): five bots, one in each state, wear the
// right ring and say the right line, and both follow the store live as bot
// and presence.changed frames land. Also: the phone drawer's rows keep one
// button, the health notice shows only while the routing spine failed to
// start, and a room's threads each carry their own status.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createAppStore, StateSourceContext, StoreActionsContext, useAppSelector, type AppStore, type StoreActions } from "@/state/app-store";
import { initialState, reducer, type Action, type AppState, type Bot, type Group } from "@/state/store";
import type { Presence } from "../../../shared/api/presence";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/interface-mode", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => true,
}));

const { BotListItem } = await import("./BotListItem");
const { botRowProps } = await import("./botRow");
const { SidebarHealthNotice } = await import("./SidebarHealthNotice");
const { roomThreadStatuses } = await import("./GroupRows");

const bot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({
  avatarUrl: null, createdAt: 0, id, threadId: `t-${id}`, name, title: "", description: "",
  notifications: true, color: "green", unread: false, modelSelection: { instanceId: "fixture", model: "fixture-model" },
  messages: [], ...extra,
});
const failedTurn = [
  { id: "u1", role: "user", kind: "text", text: "check the site", at: 1 },
  { id: "e1", role: "bot", kind: "activity", at: 2, tool: { name: "error: rate limited", ok: false } },
] as Bot["messages"];

/** Five bots: working, needs you, failed, idle, and one a teammate sees
 * (state only, no line). */
const team = (): Bot[] => [
  bot("pepper", "Pepper", { busy: true, activity: "working" }),
  bot("quill", "Quill", { busy: true, activity: "waiting-on-you" }),
  bot("scout", "Scout", { messages: failedTurn }),
  bot("hazel", "Hazel", { messages: [{ id: "h1", role: "bot", kind: "text", text: "All done here.", at: 5 }] as Bot["messages"] }),
  bot("builder", "Builder", { busy: true, activity: "working" }),
];
const presence = (botId: string, extra: Partial<Presence>): Presence => ({ botId, state: "idle", since: 1, where: null, last: null, ...extra });

let host: HTMLDivElement;
let root: Root;
let store: AppStore;
let sent: Action[];

function Rows({ density }: { density: "comfortable" | "icons" }) {
  const state = useAppSelector((value) => value);
  return createElement("div", null, state.bots.map((candidate) =>
    createElement(BotListItem, { key: candidate.id, ...botRowProps(state, vi.fn(), candidate, { density, quiet: false, query: "", onMenu: vi.fn() }) })));
}

async function render(node: ReturnType<typeof createElement>, extra: Partial<AppState> = {}) {
  store = createAppStore(reducer, { ...initialState, bots: team(), ...extra });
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
const row = (id: string) => host.querySelector<HTMLElement>(`[data-sidebar-bot-row="${id}"]`)!;
const ring = (id: string) => row(id).querySelector<HTMLElement>('[data-testid="presence-ring"]')?.dataset.ring ?? null;
const line = (id: string) => row(id).querySelector<HTMLElement>('[data-testid="now-doing"]')?.textContent ?? null;
const frame = (action: Action) => act(async () => store.dispatch(action));

beforeEach(() => {
  sent = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the sidebar's bot rows with presence", () => {
  it("rings five bots by state and says what each is doing, then follows the frames live", async () => {
    await render(createElement(Rows, { density: "comfortable" }), {
      presence: {
        pepper: presence("pepper", { state: "working", line: { kind: "tool", tool: "read", subject: "src/cart/total.ts" } }),
        quill: presence("quill", { state: "needs_you", line: { kind: "ask", text: "Send the boiler email?" } }),
        scout: presence("scout", { state: "failed", line: { kind: "result", text: "rate limited" } }),
        // what a teammate's stream carries: the state, never the line
        builder: presence("builder", { state: "working" }),
      },
    });
    expect(["pepper", "quill", "scout", "hazel", "builder"].map(ring)).toEqual(["working", "needs_you", "failed", null, "working"]);
    expect(line("pepper")).toBe("Reading total.ts");
    expect(line("quill")).toBe("Asks you: Send the boiler email?");
    // a failed bot keeps its last real message; the ring carries the reason
    expect(line("scout")).toBeNull();
    expect(row("scout").textContent).toContain("check the site");
    expect(row("scout").querySelector('[data-testid="presence-ring"]')!.getAttribute("aria-label")).toMatch(/^Last turn failed/);
    // idle: no ring, the last message as the line
    expect(row("hazel").textContent).toContain("All done here.");
    // no line in the frame: the quiet working dots, as before
    expect(line("builder")).toBeNull();
    expect(row("builder").textContent).toContain("Working…");

    // Pepper moves to the next step: only the line changes
    await frame({ type: "presenceChanged", presence: presence("pepper", { state: "working", line: { kind: "tool", tool: "command", subject: "pnpm test cart" } }) });
    expect(line("pepper")).toBe("Running pnpm test cart");
    // Quill's question is answered and it works again
    await frame({ type: "botPatched", bot: { ...team()[1], busy: true, activity: "working" } });
    await frame({ type: "presenceChanged", presence: presence("quill", { state: "working", line: { kind: "tool", tool: "edit", subject: "drafts/email.md" } }) });
    expect(ring("quill")).toBe("working");
    expect(line("quill")).toBe("Editing email.md");
    // Pepper finishes: no ring, and the stale tool line is not shown
    await frame({ type: "botPatched", bot: { ...team()[0], busy: false, activity: "idle" } });
    expect(ring("pepper")).toBeNull();
    expect(line("pepper")).toBeNull();
    // Hazel starts and asks
    await frame({ type: "botPatched", bot: { ...team()[3], busy: true, activity: "waiting-on-you" } });
    await frame({ type: "presenceChanged", presence: presence("hazel", { state: "needs_you", line: { kind: "ask", text: "Delete the old drafts?" } }) });
    expect(ring("hazel")).toBe("needs_you");
    expect(line("hazel")).toBe("Asks you: Delete the old drafts?");
  });

  it("keeps the ring as the signal on the icons rail, where the line is hidden", async () => {
    await render(createElement(Rows, { density: "icons" }));
    expect(["pepper", "quill", "scout", "hazel", "builder"].map(ring)).toEqual(["working", "needs_you", "failed", null, "working"]);
    expect(row("quill").getAttribute("aria-label")).toContain("Waiting for you…");
  });

  it("keeps one button per row in the phone drawer: the menu holds New thread and New folder (G8)", async () => {
    const wide = (matches: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-width: 768px") ? matches : false, addEventListener: () => {}, removeEventListener: () => {} }));
    wide(false);
    await render(createElement(Rows, { density: "comfortable" }));
    const pepper = row("pepper").parentElement!;
    expect(pepper.querySelector('[aria-label="New thread"]')).toBeNull();
    expect(pepper.querySelector('[aria-label="New folder under Pepper"]')).toBeNull();
    expect(pepper.querySelector('[aria-label="Actions for Pepper"]')).not.toBeNull();
    expect(row("pepper").className).not.toContain("pr-[5.75rem]");
    await act(async () => root.unmount());
    root = createRoot(host);
    wide(true);
    await render(createElement(Rows, { density: "comfortable" }));
    expect(row("pepper").parentElement!.querySelector('[aria-label="New thread"]')).not.toBeNull();
  });
});

describe("the sidebar's health notice", () => {
  it("shows only while the routing spine failed to start, and opens its Settings page", async () => {
    await render(createElement(SidebarHealthNotice, { density: "comfortable" }), { config: { features: { routingSpine: true, routingSpineFailed: true } } as AppState["config"] });
    const notice = host.querySelector<HTMLElement>('[data-testid="sidebar-health-notice"]')!;
    expect(notice.textContent).toContain("Model routing did not start");
    expect(notice.textContent).toContain("Hattera keeps working");
    await act(async () => [...notice.querySelectorAll("button")].find((button) => button.textContent === "See why")!.click());
    expect(sent).toEqual([{ type: "toggleAppSettings", open: true, section: "routing" }]);
  });

  it("is one labelled button on the icons rail", async () => {
    await render(createElement(SidebarHealthNotice, { density: "icons" }), { config: { features: { routingSpine: true, routingSpineFailed: true } } as AppState["config"] });
    const button = host.querySelector<HTMLButtonElement>('button[data-testid="sidebar-health-notice"]')!;
    expect(button.getAttribute("aria-label")).toBe("Model routing did not start. See why");
  });

  it("says nothing while the spine runs, is off, or config has not loaded", async () => {
    for (const config of [null, { features: { routingSpine: true } }, { features: { routingSpine: false } }]) {
      await render(createElement(SidebarHealthNotice, { density: "comfortable" }), { config: config as AppState["config"] });
      expect(host.querySelector('[data-testid="sidebar-health-notice"]')).toBeNull();
    }
  });
});

describe("a room's threads in the sidebar", () => {
  const room = (extra: Partial<Group> = {}): Group => ({
    id: "room", threadId: "t-open", name: "Launch", memberIds: ["pepper", "quill"], defaultResponder: { kind: "mentions" },
    bulletin: "", unread: true, createdAt: 0, working: true, messages: [], ...extra,
  } as Group);
  const bots = [bot("pepper", "Pepper", { activity: "working" }), bot("quill", "Quill", { activity: "waiting-on-you" })];

  it("gives each thread its own status from the server's per-thread flags", () => {
    const tasks = roomThreadStatuses(room({ tasks: [
      { threadId: "t-open", title: "Open", createdAt: 3, working: false, busyBotId: null },
      { threadId: "t-copy", title: "Copy", createdAt: 2, working: true, busyBotId: "pepper" },
      { threadId: "t-pick", title: "Pick", createdAt: 1, working: true, busyBotId: "quill" },
      { threadId: "t-vote", title: "Vote", createdAt: 0, working: false, discussion: { discussionId: "d", status: "waiting_owner", roundsUsed: 3, budget: 3 } },
    ] }), bots);
    expect(tasks.map(({ threadId, busy, activity, unread }) => ({ threadId, busy, activity, unread }))).toEqual([
      { threadId: "t-open", busy: false, activity: undefined, unread: true },
      { threadId: "t-copy", busy: true, activity: undefined, unread: false },
      { threadId: "t-pick", busy: true, activity: "waiting-on-you", unread: false },
      { threadId: "t-vote", busy: false, activity: "waiting-on-you", unread: false },
    ]);
  });

  it("falls back to the room's flags for the open thread when the server sends none", () => {
    const tasks = roomThreadStatuses(room({ busyBotId: "quill", tasks: [
      { threadId: "t-open", title: "Open", createdAt: 1 },
      { threadId: "t-old", title: "Old", createdAt: 0 },
    ] }), bots);
    expect(tasks.map(({ busy, activity }) => ({ busy, activity }))).toEqual([
      { busy: true, activity: "waiting-on-you" },
      { busy: false, activity: undefined },
    ]);
  });
});
