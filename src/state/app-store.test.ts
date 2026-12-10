// @vitest-environment happy-dom
// The store behind a subscription (UI-05): a view that selects a part of the
// state re-renders when that part changes, and only then.
import { createElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAppStore, shallowEqual, StateSourceContext, StoreActionsContext, useAppSelector, useStoreDispatch, type AppStore, type StoreActions } from "./app-store";
import { BotEditorStore, initialState, reducer, type AppState, type Bot } from "./store";

const bot = (id: string, overrides: Partial<Bot> = {}): Bot => ({
  id, threadId: `thread-${id}`, name: id, title: "", description: "", notifications: true, color: "green",
  avatarUrl: null, createdAt: 0, unread: false, modelSelection: { instanceId: "fake", model: "m" }, messages: [], ...overrides,
});
const withBots = (...bots: Bot[]): AppState => ({ ...initialState, bots });

let root: Root | null = null;
afterEach(() => {
  if (root) flushSync(() => root!.unmount());
  root = null;
});
function mount(node: ReactNode) {
  const container = document.createElement("div");
  root = createRoot(container);
  flushSync(() => root!.render(node));
  return container;
}
const actionsOf = (store: AppStore): StoreActions => ({
  dispatch: store.dispatch, flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn(),
});
const provide = (store: AppStore, children: ReactNode) =>
  createElement(StateSourceContext.Provider, { value: store }, createElement(StoreActionsContext.Provider, { value: actionsOf(store) }, children));

describe("createAppStore", () => {
  it("folds with the reducer and tells listeners only about a new state", () => {
    const store = createAppStore(reducer, withBots(bot("a")));
    const heard = vi.fn();
    const stop = store.subscribe(heard);
    store.dispatch({ type: "botPatched", bot: { ...bot("a"), busy: true } });
    expect(store.getState().bots[0]?.busy).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
    // The reducer answers a duplicate load-older with the same state.
    store.dispatch({ type: "loadOlderMessages", threadId: "thread-a" });
    store.dispatch({ type: "loadOlderMessages", threadId: "thread-a" });
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    store.dispatch({ type: "botPatched", bot: { ...bot("a"), busy: false } });
    expect(heard).toHaveBeenCalledTimes(2);
  });
});

describe("useAppSelector", () => {
  it("re-renders a view for its own bot and not for another's", () => {
    const store = createAppStore(reducer, withBots(bot("a"), bot("b")));
    const renders: Record<string, number> = {};
    function Row({ id }: { id: string }) {
      const busy = useAppSelector((state) => state.bots.find((candidate) => candidate.id === id)?.busy ?? false);
      renders[id] = (renders[id] ?? 0) + 1;
      return createElement("span", { "data-id": id }, busy ? "busy" : "idle");
    }
    const container = mount(provide(store, [createElement(Row, { key: "a", id: "a" }), createElement(Row, { key: "b", id: "b" })]));
    flushSync(() => store.dispatch({ type: "botPatched", bot: { ...bot("b"), busy: true } }));
    expect(renders).toEqual({ a: 1, b: 2 });
    expect(container.querySelector('[data-id="b"]')?.textContent).toBe("busy");
  });

  it("keeps a value built per call when isEqual says it is the same", () => {
    const store = createAppStore(reducer, withBots(bot("a"), bot("b")));
    let renders = 0;
    function Names() {
      useAppSelector((state) => state.bots.map((candidate) => candidate.id), shallowEqual);
      renders++;
      return null;
    }
    mount(provide(store, createElement(Names)));
    flushSync(() => store.dispatch({ type: "botPatched", bot: { ...bot("a"), busy: true } }));
    expect(renders).toBe(1);
    flushSync(() => store.dispatch({ type: "deleteBot", botId: "a" }));
    expect(renders).toBe(2);
  });

  it("answers for a new prop at once, with no change to the state", () => {
    const store = createAppStore(reducer, withBots(bot("a"), bot("b", { name: "Bee" })));
    function Name({ id }: { id: string }) {
      return createElement("span", null, useAppSelector((state) => state.bots.find((candidate) => candidate.id === id)?.name));
    }
    const container = mount(provide(store, createElement(Name, { id: "a" })));
    flushSync(() => root!.render(provide(store, createElement(Name, { id: "b" }))));
    expect(container.textContent).toBe("Bee");
  });

  it("reads a scoped editor's state inside BotEditorStore", () => {
    const scoped = { state: withBots(bot("draft", { name: "Draft" })), dispatch: vi.fn(), flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() };
    function Name() {
      const dispatch = useStoreDispatch();
      dispatch({ type: "error", message: null });
      return createElement("span", null, useAppSelector((state) => state.bots[0]?.name));
    }
    const container = mount(createElement(BotEditorStore, { value: scoped, children: createElement(Name) }));
    expect(container.textContent).toBe("Draft");
    expect(scoped.dispatch).toHaveBeenCalledWith({ type: "error", message: null });
  });

  it("throws outside a provider, as useStore() does", () => {
    function Lost() {
      useAppSelector((state) => state.bots);
      return null;
    }
    expect(() => renderToStaticMarkup(createElement(Lost))).toThrow("useAppSelector outside provider");
  });
});

describe("useStoreDispatch", () => {
  it("never re-renders a view for a state change", () => {
    const store = createAppStore(reducer, withBots(bot("a")));
    let renders = 0;
    function Sender() {
      useStoreDispatch();
      renders++;
      return null;
    }
    mount(provide(store, createElement(Sender)));
    flushSync(() => store.dispatch({ type: "botPatched", bot: { ...bot("a"), busy: true } }));
    expect(renders).toBe(1);
  });
});
