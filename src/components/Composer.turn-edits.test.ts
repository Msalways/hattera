// @vitest-environment happy-dom
// UI-14: when the approval in the dock is one of two or more open edits of a
// turn, the dock offers Apply all in this turn and Skip all for exactly those
// cards (SV-06); a single edit or a command keeps the ordinary three pills.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, Message } from "@/state/store";
import * as stubbedStore from "@/state/store";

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

const edit = (id: string, turnId = "turn-1", tool = "Edit"): Message => ({
  id, role: "bot", kind: "options", at: 2, turnId,
  card: { title: "Approval needed", subtitle: `{"file_path":"src/${id}.ts"}`, options: ["Allow", "Deny"], tool, requestId: `r-${id}`, requestType: "permission" },
});
const asking: Bot = { avatarUrl: null, createdAt: 0,
  id: "edit-bot", threadId: "edit-thread", name: "Pepper", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: true,
  messages: [],
  modelSelection: { instanceId: "fake", model: "fake" },
};

describe("the approval dock for a turn's edits", () => {
  let root: Root;
  let container: HTMLDivElement;

  function mount(messages: Message[]) {
    asking.messages = [{ id: "u", role: "user", kind: "text", text: "fix the totals", at: 1 } as Message, ...messages];
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot: asking })));
  }

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("offers Apply all in this turn and Skip all for the open edits of that turn only", () => {
    mount([edit("total"), edit("cart"), edit("other", "turn-2")]);
    const applyAll = container.querySelector<HTMLButtonElement>("[data-turn-edits-apply-all]")!;
    expect(applyAll.textContent).toBe("Apply all in this turn");
    applyAll.click();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "answerTurn", threadId: "edit-thread", turnId: "turn-1", behavior: "allow", requestIds: ["r-total", "r-cart"] });
    container.querySelector<HTMLButtonElement>("[data-turn-edits-skip-all]")!.click();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "answerTurn", threadId: "edit-thread", turnId: "turn-1", behavior: "deny", requestIds: ["r-total", "r-cart"] });
  });

  it("keeps the ordinary answers for a single edit or a command", () => {
    mount([edit("total"), edit("ls", "turn-1", "Bash")]);
    expect(container.querySelector("[data-turn-edits-apply-all]")).toBeNull();
    expect(container.querySelector("[data-approval-primary]")!.textContent).toContain("Allow once");
    expect(container.querySelector("[data-approval-consequence]")!.textContent).toContain("Deny tells Pepper no.");
  });
});
