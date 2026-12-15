// @vitest-environment happy-dom
// C13: "/" offers the actions the app already has, run at once: /new (and
// /clear), /compact, /model and, while a turn runs, /stop.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import * as stubbedStore from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [idle, peer], instances: [{
      instanceId: "fake", driverKind: "claude", displayName: "Fake",
      capabilities: { agentsMcp: true },
    }] },
    dispatch: fixture.dispatch,
  }) };
});
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => false }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

import { Composer } from "./Composer";

const idle: Bot = { avatarUrl: null, createdAt: 0,
  id: "esc-bot", threadId: "esc-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "fake", model: "fake" },
};
const busy: Bot = { ...idle, busy: true };
const peer: Bot = { ...idle, id: "esc-peer", name: "Scout" };
const draftId = `bot:${idle.id}:${idle.threadId}`;

describe("slash actions", () => {
  let root: Root;
  let container: HTMLDivElement;
  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });
  function mount(shown: Bot, draft: string) {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: draft, attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot: shown })));
    const input = container.querySelector("textarea")!;
    input.setSelectionRange(draft.length, draft.length);
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true })));
    return input;
  }
  const options = () => [...container.querySelectorAll('[role="option"]')].map((option) => option.textContent ?? "");
  const pick = (input: HTMLTextAreaElement) => flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  const actions = () => fixture.dispatch.mock.calls.map(([action]) => action);

  it("offers the actions for an idle chat, and /stop only while a turn runs", () => {
    mount(idle, "/");
    expect(options().some((text) => text.startsWith("/new"))).toBe(true);
    expect(options().some((text) => text.startsWith("/compact"))).toBe(true);
    expect(options().some((text) => text.startsWith("/model"))).toBe(true);
    expect(options().some((text) => text.startsWith("/stop"))).toBe(false);
    flushSync(() => root.unmount());
    container.remove();
    mount(busy, "/");
    expect(options().some((text) => text.startsWith("/stop"))).toBe(true);
    // compacting waits for the turn, as Details' Compact now does
    expect(options().some((text) => text.startsWith("/compact"))).toBe(false);
  });

  it("/clear finds /new, which starts a fresh conversation and leaves the box empty", () => {
    const input = mount(idle, "/clear");
    expect(options().length).toBe(1);
    expect(options()[0]).toMatch(/^\/new/);
    pick(input);
    expect(actions()).toContainEqual({ type: "newTask", botId: idle.id });
    expect(input.value).toBe("");
  });

  it("/model opens Details, where the model picker is; /stop stops the turn", () => {
    const input = mount(idle, "/model");
    pick(input);
    expect(actions()).toContainEqual({ type: "togglePanel", open: true, tab: "details" });
    flushSync(() => root.unmount());
    container.remove();
    const running = mount(busy, "/stop");
    pick(running);
    expect(actions()).toContainEqual(expect.objectContaining({ type: "interrupt", botId: busy.id }));
  });
});
