import type { EffectCallback } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialState, type Action, type AppState, type Bot } from "@/state/store";

const fixture = vi.hoisted(() => ({ effects: [] as EffectCallback[], link: null as string | null }));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: () => [fixture.link, (next: string | null) => { fixture.link = next; }],
  useEffect: (effect: EffectCallback) => { fixture.effects.push(effect); },
}));
const navigated = vi.hoisted(() => [] as unknown[]);
vi.mock("@/lib/router/history", () => ({ navigate: (route: unknown) => { navigated.push(route); } }));

import { useExternalChatLinks } from "./use-external-chat-links";

const scout: Bot = { avatarUrl: null, createdAt: 0,
  id: "scout", threadId: "scout-main", name: "Scout", title: "", description: "", notifications: true,
  color: "green", unread: false, messages: [], modelSelection: { instanceId: "fake", model: "test" },
  tasks: [{ threadId: "scout-main", title: "Main", createdAt: 1 }],
};
const loading: AppState = { ...initialState, bots: [], selectedId: "" };
const loaded: AppState = { ...initialState, bots: [scout], selectedId: "scout", hydrated: true };

/** One render: run its effects in order, as React would after commit. */
function render(state: AppState, dispatch: (action: Action) => void) {
  fixture.effects = [];
  useExternalChatLinks(state, dispatch);
  return fixture.effects.map((effect) => effect());
}

afterEach(() => { vi.unstubAllGlobals(); fixture.effects = []; fixture.link = null; navigated.length = 0; });

describe("useExternalChatLinks", () => {
  it("holds a link that arrives at launch until the bots have loaded, then opens its route once", () => {
    let deliver: ((link: string) => void) | undefined;
    const unsubscribe = vi.fn();
    vi.stubGlobal("window", { ogb: { onChatLink: (cb: (link: string) => void) => { deliver = cb; return unsubscribe; } } });
    const dispatch = vi.fn();

    const [cleanup] = render(loading, dispatch);
    expect(cleanup).toBe(unsubscribe);
    deliver!("hattera://bot/scout");
    render(loading, dispatch);
    expect(navigated).toEqual([]);

    render(loaded, dispatch);
    expect(navigated).toEqual([{ view: { kind: "bot", botId: "scout" } }]);
    expect(dispatch).not.toHaveBeenCalled();
    expect(fixture.link).toBeNull();

    render(loaded, dispatch);
    expect(navigated).toHaveLength(1);
  });

  it("opens a thread link by the thread's route", () => {
    vi.stubGlobal("window", {});
    fixture.link = "openmausbot://thread/scout-main?bot=scout";
    render(loaded, vi.fn());
    expect(navigated).toEqual([{ view: { kind: "bot", botId: "scout", threadId: "scout-main" } }]);
  });

  it("closes the shortcuts list so the linked chat is not left behind it; Settings closes with the route", () => {
    vi.stubGlobal("window", {});
    fixture.link = "hattera://bot/scout";
    const dispatch = vi.fn();
    render({ ...loaded, appSettingsOpen: true, shortcutsOpen: true, newBotOpen: true }, dispatch);
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "toggleShortcuts", open: false }]);
    expect(navigated).toEqual([{ view: { kind: "bot", botId: "scout" } }]);
  });

  it("says a link it cannot place is gone, and opens nothing", () => {
    vi.stubGlobal("window", {});
    fixture.link = "hattera://thread/missing";
    const dispatch = vi.fn();
    render(loaded, dispatch);
    expect(navigated).toEqual([]);
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "notice", notice: { kind: "thread-gone", botName: null } }]);
  });

  it("does nothing without the desktop bridge", () => {
    vi.stubGlobal("window", {});
    const dispatch = vi.fn();
    expect(render(loaded, dispatch)).toEqual([undefined, undefined]);
    expect(dispatch).not.toHaveBeenCalled();
    expect(navigated).toEqual([]);
  });
});
