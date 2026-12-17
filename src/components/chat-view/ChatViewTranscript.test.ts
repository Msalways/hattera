// @vitest-environment happy-dom
// While a turn runs with reasoning, the live thought slot and the live turn
// sit side by side under the transcript. Both remount when the thread changes,
// so they share one thread key; React must still see unique sibling keys, or
// it logs "Encountered two children with the same key" on every running turn.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatViewController } from "./useChatViewController";

const mounts = vi.hoisted(() => ({ thought: 0, live: 0 }));
vi.mock("@/state/resources", () => ({ useThreadToolEvents: () => undefined }));
vi.mock("./MessagesList", () => ({ MessagesList: () => null }));
vi.mock("./TranscriptRows", () => ({ EmptyChat: () => null }));
vi.mock("./FirstTasks", () => ({ useFirstTasksDone: () => {} }));
vi.mock("../TurnPresence", () => ({ TurnPresence: () => null }));
vi.mock("../ThoughtBlock", async () => {
  const { useEffect } = await import("react");
  return { ThoughtSlot: () => { useEffect(() => { mounts.thought += 1; }, []); return null; } };
});
vi.mock("../LiveTurn", async () => {
  const { useEffect } = await import("react");
  return { LiveTurn: () => { useEffect(() => { mounts.live += 1; }, []); return null; } };
});

const { renderChatViewTranscript } = await import("./ChatViewTranscript");

const controller = (threadId: string) => ({
  bot: { id: "bot", threadId, name: "Pepper", busy: true, hasMore: false },
  state: { instances: [] },
  composerDock: { pad: 0 },
  live: { reasoning: "thinking" },
  windowedMessages: [{ id: "m1" }],
  messages: [],
  unreadDivider: { messageId: null, fading: false },
  focusAcrossRegroup: { onFocusCapture: () => {}, onBlurCapture: () => {} },
  scrollHandlers: {},
  hiddenCount: 0,
  laterCount: 0,
  olderPending: false,
}) as unknown as ChatViewController;

function Transcript({ threadId }: { threadId: string }) {
  return renderChatViewTranscript(controller(threadId));
}

afterEach(() => vi.restoreAllMocks());

describe("chat transcript live slots", () => {
  it("renders the live thought and the live turn without a duplicate key", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const root = createRoot(document.createElement("div"));
    flushSync(() => root.render(createElement(Transcript, { threadId: "t1" })));
    const duplicate = errors.mock.calls.some((args) => String(args[0]).includes("same key"));
    root.unmount();
    expect(duplicate).toBe(false);
  });

  it("remounts both live slots when the thread changes", () => {
    const root = createRoot(document.createElement("div"));
    mounts.thought = 0;
    mounts.live = 0;
    flushSync(() => root.render(createElement(Transcript, { threadId: "t1" })));
    flushSync(() => root.render(createElement(Transcript, { threadId: "t2" })));
    root.unmount();
    expect(mounts).toEqual({ thought: 2, live: 2 });
  });
});
