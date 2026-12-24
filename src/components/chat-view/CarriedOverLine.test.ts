// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { Message } from "@/state/store";

const dispatch = vi.fn();
const openThread = vi.fn();
const state = { bots: [{ id: "pepper" }], groups: [] };
vi.mock("@/state/app-store", () => ({ useGetState: () => () => state, useStoreDispatch: () => dispatch }));
vi.mock("@/state/store", () => ({ openThread: (...args: unknown[]) => openThread(...args) }));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => true }));
import { CarriedOverLine } from "./CarriedOverLine";

const carried: Message = {
  id: "seed", role: "bot", kind: "text", at: 1, text: "They fixed total() and kept the CSV export for later.",
  carriedFrom: { botId: "pepper", threadId: "t-old", title: "Cart total" },
};

function render(message: Message) {
  const container = document.createElement("div");
  const root = createRoot(container);
  flushSync(() => root.render(createElement(CarriedOverLine, { message, botName: "Pepper" })));
  return { container, root };
}

describe("a fresh thread's first line (SV-07)", () => {
  it("names the conversation it continues, and opens to the summary the bot carried", () => {
    const { container, root } = render(carried);
    try {
      const line = container.querySelector("details[data-carried-over='t-old']")!;
      expect(line.querySelector("summary")!.textContent).toBe("Continued from Cart total. Pepper kept a summary.");
      expect(line.textContent).toContain("They fixed total() and kept the CSV export for later.");
    } finally { root.unmount(); }
  });

  it("links back to the earlier conversation", () => {
    openThread.mockClear();
    const { container, root } = render(carried);
    try {
      const back = container.querySelector("button")!;
      expect(back.textContent).toBe("Open Cart total");
      back.click();
      expect(openThread).toHaveBeenCalledWith(dispatch, { botId: "pepper", threadId: "t-old" }, state, true);
    } finally { root.unmount(); }
  });

  it("draws nothing for an ordinary message", () => {
    const { container, root } = render({ ...carried, carriedFrom: undefined });
    try { expect(container.innerHTML).toBe(""); } finally { root.unmount(); }
  });
});
