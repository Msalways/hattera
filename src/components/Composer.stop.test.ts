// @vitest-environment happy-dom
// C4: Stop takes the send button's place, in the accent colour, the moment a
// message is sent: while the sent message is still on its way to the server
// (the optimistic row) as well as once the turn runs. With text in the box,
// Send keeps the slot and Stop sits just before it.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";
import * as stubbedStore from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [idle], instances: [{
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
vi.mock("./CallView", () => ({ CallButton: () => createElement("button", { "aria-label": "Call" }) }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

import { Composer } from "./Composer";

const sent: Message = { id: "optimistic-s1", role: "user", kind: "text", text: "run the tests", at: 2, sendId: "s1", parentId: null } as Message;
const idle: Bot = { avatarUrl: null, createdAt: 0,
  id: "stop-bot", threadId: "stop-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "fake", model: "fake" },
};
const busy: Bot = { ...idle, busy: true };
const sending: Bot = { ...idle, messages: [sent], activeLeafId: sent.id };
const draftId = `bot:${idle.id}:${idle.threadId}`;

describe("Stop in the send slot", () => {
  let root: Root;
  let container: HTMLDivElement;

  function mount(bot: Bot) {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot })));
    return container.querySelector("textarea")!;
  }
  const rerender = (bot: Bot) => flushSync(() => root.render(createElement(Composer, { bot })));

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const actions = () => [...container.querySelectorAll("[data-composer-actions] button")].map((button) => button.getAttribute("aria-label"));
  const stop = () => container.querySelector<HTMLButtonElement>('[data-composer-actions] button[aria-label="Stop this turn"]');
  const interrupts = () => fixture.dispatch.mock.calls.filter(([action]) => action.type === "interrupt");

  it("is the last button, in the accent colour, while a turn runs", () => {
    mount(busy);
    expect(actions().at(-1)).toBe("Stop this turn");
    expect(stop()!.className).toContain("bg-accent");
  });

  it("shows at once after sending, before the server has started the turn", () => {
    mount(sending);
    expect(actions().at(-1)).toBe("Stop this turn");
  });

  it("a Stop pressed before the turn starts stops it as soon as it does", () => {
    mount(sending);
    flushSync(() => stop()!.click());
    expect(interrupts()).toHaveLength(0);
    rerender({ ...busy, messages: [{ ...sent, id: "m-server" }], activeLeafId: "m-server" });
    expect(interrupts()).toEqual([[expect.objectContaining({ type: "interrupt", botId: idle.id, threadId: idle.threadId })]]);
  });

  it("makes way for Send when there is text, and stays just before it", () => {
    const input = mount(busy);
    flushSync(() => restoreComposerDraft(draftId, { text: "a correction", attachments: [] }));
    input.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true }));
    const labels = actions();
    expect(labels.at(-2)).toBe("Stop this turn");
    expect(stop()!.className).not.toContain("bg-accent");
  });

  it("is not there when nothing is running or on its way", () => {
    mount(idle);
    expect(stop()).toBeNull();
  });
  it("says briefly what typing now does, and keeps the detail for the tooltip (C6)", async () => {
    const input = mount(busy);
    expect(input.placeholder).toBe("Queue a message for Atlas…");
    expect(input.title).toBe("Atlas is working. What you send now goes in when this turn finishes.");
    const { default: en } = await import("@/locales/en.json");
    for (const [key, value] of Object.entries(en)) {
      if (key.startsWith("composer.placeholder.") || key.startsWith("composer.busyHint.")) expect(value, key).not.toContain("\u2014");
    }
  });
});
