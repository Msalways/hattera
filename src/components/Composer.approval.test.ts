// @vitest-environment happy-dom
// F3/F4: a pending approval is answered from one place, the dock above the
// message box, and from the keyboard: it takes focus on Allow when nothing
// else has it, Esc denies, and the message box stays live so a typed note
// denies with the person's words.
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
    state: { ...original.initialState, bots: [asking], instances: [{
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

const ask: Message = {
  id: "ask", role: "bot", kind: "options", at: 2,
  card: { title: "Approval needed", subtitle: "rm -rf build", options: ["Allow", "Deny"], tool: "Bash", requestId: "req-1" },
};
const asking: Bot = { avatarUrl: null, createdAt: 0,
  id: "ask-bot", threadId: "ask-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: true,
  messages: [{ id: "u", role: "user", kind: "text", text: "clean up", at: 1 } as Message, ask],
  modelSelection: { instanceId: "fake", model: "fake" },
};
const draftId = `bot:${asking.id}:${asking.threadId}`;

describe("answering an approval from the keyboard", () => {
  let root: Root;
  let container: HTMLDivElement;

  function mount(command = "rm -rf build", card: Partial<NonNullable<Message["card"]>> = {}) {
    asking.messages[1] = { ...ask, card: { ...ask.card!, subtitle: command, ...card } };
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    (document.activeElement as HTMLElement | null)?.blur?.();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot: asking })));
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

  const key = (target: Element, key: string) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    flushSync(() => target.dispatchEvent(event));
    return event;
  };
  const decisions = () => fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "decideRequest");

  it("puts focus on Allow once when nothing else had it, with its keys shown", () => {
    mount("pnpm test");
    const allow = container.querySelector<HTMLButtonElement>("[data-approval-primary]")!;
    expect(document.activeElement).toBe(allow);
    expect(allow.getAttribute("aria-keyshortcuts")).toBe("Enter");
    const deny = [...container.querySelectorAll("button")].find((button) => button.textContent?.startsWith("Deny"))!;
    expect(deny.getAttribute("aria-keyshortcuts")).toBe("Escape");
    expect(deny.querySelector("kbd")?.textContent).toBe("Esc");
  });

  it("puts focus on Deny instead when the command cannot be undone", () => {
    mount();
    // rm -rf: a stray Enter must not run it
    expect((document.activeElement as HTMLElement).hasAttribute("data-approval-deny")).toBe(true);
  });

  it("puts focus on Deny when there is no Allow once, never on a lasting yes", () => {
    mount("pnpm test", { allowOnce: false, allowSession: true, lastingAllows: [{ id: "always", scope: { kind: "agent" }, lasts: "agent" }] });
    expect(container.querySelector("[data-approval-primary]")).toBeNull();
    expect(container.querySelector("[data-always='agent']")).not.toBeNull();
    expect((document.activeElement as HTMLElement).hasAttribute("data-approval-deny")).toBe(true);
  });

  it("denies on Esc in the dock", () => {
    mount();
    const allow = container.querySelector<HTMLButtonElement>("[data-approval-primary]")!;
    expect(key(allow, "Escape").defaultPrevented).toBe(true);
    expect(decisions()).toEqual([expect.objectContaining({ threadId: asking.threadId, requestId: "req-1", behavior: "deny" })]);
  });
});

describe("denying with a note from the message box (F4)", () => {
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
  function mount(card: Partial<NonNullable<Message["card"]>> = {}) {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    asking.messages[1] = { ...ask, card: { ...ask.card!, ...card } };
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot: asking })));
    return container.querySelector("textarea")!;
  }
  const press = (input: HTMLTextAreaElement, key: string) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    flushSync(() => input.dispatchEvent(event));
    return event;
  };
  const dispatched = () => fixture.dispatch.mock.calls.map(([action]) => action);

  it("keeps the box live and says what a note does", () => {
    const input = mount();
    expect(input.disabled).toBe(false);
    expect(input.placeholder).toBe("Answer above, or type what to do instead to deny with a note");
  });

  it("denies with the typed words on Enter, clears the box and sends no message", () => {
    const input = mount();
    flushSync(() => restoreComposerDraft(draftId, { text: "  only clear dist/cache  ", attachments: [] }));
    press(input, "Enter");
    expect(dispatched().filter((action) => action.type === "decideRequest"))
      .toEqual([expect.objectContaining({ requestId: "req-1", behavior: "deny", note: "only clear dist/cache" })]);
    expect(dispatched().some((action) => action.type === "send")).toBe(false);
    expect(input.value).toBe("");
  });

  it("answers nothing on Enter in an empty box", () => {
    const input = mount();
    press(input, "Enter");
    expect(dispatched().filter((action) => action.type === "decideRequest" || action.type === "send")).toEqual([]);
  });

  it("denies on Esc in the box instead of stopping the turn", () => {
    const input = mount();
    expect(press(input, "Escape").defaultPrevented).toBe(true);
    expect(dispatched().filter((action) => action.type === "decideRequest")).toEqual([expect.objectContaining({ behavior: "deny", note: undefined })]);
    expect(dispatched().some((action) => action.type === "interrupt")).toBe(false);
  });

  it("keeps the box locked for a lasting proposal, which no one would read a note for", () => {
    const input = mount({ routineRequest: { operation: { action: "pause", routineId: "r" } } as never });
    expect(input.disabled).toBe(true);
  });
});
