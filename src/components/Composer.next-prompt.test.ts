// @vitest-environment happy-dom
// K2: after a reply that ends on an offer, the empty message box shows the
// offer as a suggested next prompt. Tab or Right arrow puts it in the box;
// it never sends by itself; typing hides it.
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
    state: { ...original.initialState, bots: [], instances: [{ instanceId: "fake", driverKind: "claude", displayName: "Fake", capabilities: {} }] },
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

const asked: Message = { id: "u1", role: "user", kind: "text", text: "Fix the parser", at: 1 } as Message;
const offered: Message = { id: "b1", role: "bot", kind: "text", text: "Fixed it.\n\nWant me to add a test for this?", at: 2, parentId: "u1" } as Message;
// Every settled turn ends with its work digest, after the reply.
const digest: Message = { id: "d1", role: "bot", kind: "digest", text: "1 step", at: 3, parentId: "b1" } as Message;
const atlas: Bot = { avatarUrl: null, createdAt: 0,
  id: "ghost-bot", threadId: "ghost-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [asked, offered, digest],
  modelSelection: { instanceId: "fake", model: "fake" },
};
const draftId = `bot:${atlas.id}:${atlas.threadId}`;

describe("suggested next prompt", () => {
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
  function mount(bot: Bot, draft = "") {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    // The mode chip reads the bot's capabilities; nothing here leaves the process.
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    restoreComposerDraft(draftId, { text: draft, attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot })));
    return container.querySelector("textarea")!;
  }
  const key = (input: HTMLTextAreaElement, name: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
    flushSync(() => input.dispatchEvent(event));
    return event;
  };
  const type = (input: HTMLTextAreaElement, value: string) => flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const hint = () => container.querySelector("kbd");
  const sent = () => fixture.dispatch.mock.calls.some(([action]) => action?.type === "send");

  it("shows the reply's offer as a ghost in the empty box, past the turn's digest, with its key and a description", () => {
    const input = mount(atlas);
    expect(input.placeholder).toBe("Add a test for this");
    expect(hint()?.textContent).toBe("Tab");
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toMatch(/Tab or the right arrow/);
  });

  it("Tab puts it in the box and does not send it", async () => {
    const input = mount(atlas);
    const event = key(input, "Tab");
    expect(event.defaultPrevented).toBe(true);
    expect(input.value).toBe("Add a test for this");
    expect(sent()).toBe(false);
    expect(hint()).toBeNull();
  });

  it("Right arrow puts it in the box too", () => {
    const input = mount(atlas);
    key(input, "ArrowRight");
    expect(input.value).toBe("Add a test for this");
    expect(sent()).toBe(false);
  });

  it("typing anything hides it, and Tab then leaves the box alone", () => {
    const input = mount(atlas);
    type(input, "n");
    expect(hint()).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBeNull();
    const event = key(input, "Tab");
    expect(event.defaultPrevented).toBe(false);
    expect(input.value).toBe("n");
  });

  it("Shift+Tab still moves focus back", () => {
    const input = mount(atlas);
    expect(key(input, "Tab", { shiftKey: true }).defaultPrevented).toBe(false);
    expect(input.value).toBe("");
  });

  it("is not offered while the bot works, after the person's own line, or when the reply ends on no offer", () => {
    expect(mount({ ...atlas, busy: true }).placeholder).not.toBe("Add a test for this");
    expect(hint()).toBeNull();
    flushSync(() => root.unmount());
    container.remove();
    const waiting = { id: "u2", role: "user", kind: "text", text: "Thanks", at: 4, parentId: "d1" } as Message;
    expect(mount({ ...atlas, messages: [asked, offered, digest, waiting] }).placeholder).toBe("Message Atlas");
    flushSync(() => root.unmount());
    container.remove();
    const plain = mount({ ...atlas, messages: [asked, { ...offered, text: "Fixed it." }, digest] });
    expect(plain.placeholder).toBe("Message Atlas");
    expect(hint()).toBeNull();
    expect(key(plain, "Tab").defaultPrevented).toBe(false);
  });
});
