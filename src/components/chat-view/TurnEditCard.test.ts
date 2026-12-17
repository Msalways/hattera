// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";

const dispatch = vi.fn();
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  useStoreActions: () => ({ dispatch }),
}));
import { openTurnEdits } from "@/lib/turn-edits";
import { TurnEditCard } from "./TurnEditCard";

const edit = (id: string): Message => ({
  id, at: 1, role: "bot", kind: "options", turnId: "turn-1",
  card: { title: "Approval needed", subtitle: `{"file_path":"src/${id}.ts","old_string":"a","new_string":"b"}`, options: ["Allow", "Deny"],
    requestId: `r-${id}`, requestType: "permission", tool: "Edit" },
});

function render(messages: Message[]) {
  const group = openTurnEdits(messages).get(messages[0]!.id)!;
  const container = document.createElement("div");
  const root = createRoot(container);
  flushSync(() => root.render(createElement(TurnEditCard, { group, threadId: "thread-1", bot: { name: "Pepper" } })));
  return { container, root };
}
const button = (container: HTMLElement, selector: string) => container.querySelector<HTMLButtonElement>(selector)!;

describe("the Ask-mode edit card (UI-14)", () => {
  it("says how many edits wait and why, one row per file, and how to stop the cards", () => {
    const { container, root } = render([edit("total"), edit("cart"), edit("tax")]);
    try {
      expect(container.textContent).toContain("Pepper wants to make 3 edits.");
      expect(container.textContent).toContain("Ask for approval is on, so edits wait for you.");
      expect([...container.querySelectorAll("[data-turn-edit]")].map((row) => row.querySelector(".font-mono")!.textContent)).toEqual(["src/total.ts", "src/cart.ts", "src/tax.ts"]);
      expect(container.textContent).toContain("Auto-accept edits stops these cards.");
    } finally { root.unmount(); }
  });

  it("View shows what the edit changes, and hides it again", () => {
    const { container, root } = render([edit("total"), edit("cart")]);
    try {
      const view = container.querySelector<HTMLButtonElement>("[data-turn-edit='r-total'] button[aria-expanded]")!;
      expect(container.querySelector("pre")).toBeNull();
      flushSync(() => view.click());
      expect(view.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelector("pre")!.textContent).toContain('"new_string":"b"');
      flushSync(() => view.click());
      expect(container.querySelector("pre")).toBeNull();
    } finally { root.unmount(); }
  });

  it("Apply and Skip answer one file", () => {
    dispatch.mockClear();
    const { container, root } = render([edit("total"), edit("cart")]);
    try {
      button(container, "[data-turn-edit='r-cart'] [data-turn-edit-apply]").click();
      expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "thread-1", requestId: "r-cart", behavior: "allow" }));
      button(container, "[data-turn-edit='r-total'] [data-turn-edit-skip]").click();
      expect(dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "decideRequest", requestId: "r-total", behavior: "deny" }));
    } finally { root.unmount(); }
  });

  it("Apply all in this turn names exactly the cards shown, once; Skip all the same", () => {
    dispatch.mockClear();
    const first = render([edit("total"), edit("cart"), edit("tax")]);
    try {
      flushSync(() => button(first.container, "[data-turn-edits-apply-all]").click());
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "answerTurn", threadId: "thread-1", turnId: "turn-1", behavior: "allow", requestIds: ["r-total", "r-cart", "r-tax"] });
      // One click is one answer: the buttons wait for the cards to settle.
      expect(button(first.container, "[data-turn-edits-apply-all]").disabled).toBe(true);
      expect(button(first.container, "[data-turn-edits-skip-all]").disabled).toBe(true);
    } finally { first.root.unmount(); }
    dispatch.mockClear();
    const second = render([edit("total"), edit("cart")]);
    try {
      button(second.container, "[data-turn-edits-skip-all]").click();
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "answerTurn", threadId: "thread-1", turnId: "turn-1", behavior: "deny", requestIds: ["r-total", "r-cart"] });
    } finally { second.root.unmount(); }
  });
});

describe("the edit card on a phone (ui-plan 3.11)", () => {
  const phone = (matches: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({
    matches: matches && query === "(max-width: 767.98px)", addEventListener: () => {}, removeEventListener: () => {},
  }));

  it("is one line naming the files, with Apply all in this turn and Skip all, the rows behind View", () => {
    phone(true);
    dispatch.mockClear();
    const { container, root } = render([edit("total"), edit("cart"), edit("tax"), edit("fees")]);
    try {
      expect(container.querySelector("[data-turn-edits-compact]")).not.toBeNull();
      expect(container.textContent).toContain("Pepper wants to make 4 edits: total.ts, cart.ts, tax.ts and 1 more");
      expect(container.textContent).not.toContain("Ask for approval is on");
      expect(container.querySelectorAll("[data-turn-edit]")).toHaveLength(0);
      flushSync(() => button(container, "[data-turn-edits-view]").click());
      expect(container.querySelectorAll("[data-turn-edit]")).toHaveLength(4);
      flushSync(() => button(container, "[data-turn-edits-apply-all]").click());
      expect(dispatch).toHaveBeenCalledExactlyOnceWith({ type: "answerTurn", threadId: "thread-1", turnId: "turn-1", behavior: "allow", requestIds: ["r-total", "r-cart", "r-tax", "r-fees"] });
    } finally {
      root.unmount();
      vi.unstubAllGlobals();
    }
  });

  it("stays the full card on a larger screen", () => {
    phone(false);
    const { container, root } = render([edit("total"), edit("cart")]);
    try {
      expect(container.querySelector("[data-turn-edits-compact]")).toBeNull();
      expect(container.querySelector("[data-turn-edits-view]")).toBeNull();
      expect(container.querySelectorAll("[data-turn-edit]")).toHaveLength(2);
    } finally {
      root.unmount();
      vi.unstubAllGlobals();
    }
  });
});
