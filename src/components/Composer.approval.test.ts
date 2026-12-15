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

  function mount(command = "rm -rf build") {
    asking.messages[1] = { ...ask, card: { ...ask.card!, subtitle: command } };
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

  it("denies on Esc in the dock", () => {
    mount();
    const allow = container.querySelector<HTMLButtonElement>("[data-approval-primary]")!;
    expect(key(allow, "Escape").defaultPrevented).toBe(true);
    expect(decisions()).toEqual([expect.objectContaining({ threadId: asking.threadId, requestId: "req-1", behavior: "deny" })]);
  });
});
