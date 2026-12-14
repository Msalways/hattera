// @vitest-environment happy-dom
// C3: Esc in the message box stops a running turn, like Claude's "press Esc
// to stop". The box's other Esc meanings come first: an open @ or / picker
// closes, a reply target clears, dictation stops. Only then does Esc stop.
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
const target: Message = { id: "m1", role: "bot", kind: "text", text: "earlier", at: 1 } as Message;

describe("Esc in the message box", () => {
  let root: Root;
  let container: HTMLDivElement;

  function mount(props: Parameters<typeof Composer>[0]) {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, props)));
    return container.querySelector("textarea")!;
  }

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function fill(input: HTMLTextAreaElement, text: string) {
    flushSync(() => restoreComposerDraft(draftId, { text, attachments: [] }));
    input.setSelectionRange(text.length, text.length);
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keyup", { key: "a", bubbles: true })));
  }

  function escape(input: HTMLTextAreaElement, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
    flushSync(() => input.dispatchEvent(event));
    return event;
  }

  const interrupts = () => fixture.dispatch.mock.calls.filter(([action]) => action.type === "interrupt");

  it("stops the running turn, with or without a draft, and claims the key", () => {
    const input = mount({ bot: busy });
    expect(escape(input).defaultPrevented).toBe(true);
    expect(interrupts()).toEqual([[expect.objectContaining({ type: "interrupt", botId: busy.id, threadId: busy.threadId })]]);
    fill(input, "a correction");
    escape(input);
    expect(interrupts()).toHaveLength(2);
    // the draft stays: Esc stops the bot, it does not throw away your words
    expect(input.value).toBe("a correction");
  });

  it("leaves Esc alone when nothing is running", () => {
    const input = mount({ bot: idle });
    expect(escape(input).defaultPrevented).toBe(false);
    expect(interrupts()).toHaveLength(0);
  });

  it("closes an open @ or / picker first", () => {
    const input = mount({ bot: busy });
    for (const [index, draft] of ["@", "/"].entries()) {
      fill(input, draft);
      expect(container.querySelector('[role="listbox"]')).not.toBeNull();
      escape(input);
      expect(interrupts()).toHaveLength(index);
      // the picker is closed now, so the next Esc stops the turn
      escape(input);
      expect(interrupts()).toHaveLength(index + 1);
    }
  });

  it("clears a reply target first", () => {
    const onClearReply = vi.fn();
    const input = mount({ bot: busy, replyTo: target, onClearReply });
    escape(input);
    expect(onClearReply).toHaveBeenCalledOnce();
    expect(interrupts()).toHaveLength(0);
  });

  it("never fires while an input method is composing", () => {
    const input = mount({ bot: busy });
    escape(input, { isComposing: true });
    expect(interrupts()).toHaveLength(0);
  });

  it("is listed in the shortcuts sheet", async () => {
    const { SHORTCUT_GROUPS } = await import("@/lib/keyboard-shortcuts");
    const items = SHORTCUT_GROUPS.flatMap((group) => group.items);
    expect(items.find((item) => item.id === "stop-turn")).toMatchObject({ macKeys: ["Esc"], winKeys: ["Esc"] });
  });
});
