// @vitest-environment happy-dom
// While a turn runs with reasoning, the live thought slot and the live turn
// sit side by side under the transcript. Both remount when the thread changes,
// so they share one thread key; React must still see unique sibling keys, or
// it logs "Encountered two children with the same key" on every running turn.
// UI-15: each kept turn's "Changes in this turn" row goes after its last row,
// and the current ask's Commands row joins it in the same turn footer.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatViewController } from "./useChatViewController";

const mounts = vi.hoisted(() => ({ thought: 0, live: 0 }));
vi.mock("@/state/resources", () => ({ useThreadToolEvents: () => undefined }));
// The list draws only the per-turn summaries it is handed (UI-15).
vi.mock("./MessagesList", async () => {
  const { createElement: h } = await import("react");
  return { MessagesList: ({ turnSummaries }: { turnSummaries?: ReadonlyMap<string, unknown> }) =>
    h("div", null, [...(turnSummaries ?? new Map()).entries()].map(([id, node]) => h("div", { key: id, "data-after": id }, node as never))) };
});
vi.mock("../changes/TurnChanges", async () => {
  const { createElement: h } = await import("react");
  return { TurnChanges: ({ turn, mode }: { turn: { turnId: string }; mode: string }) => h("span", { "data-summary": turn.turnId, "data-mode": mode }) };
});
vi.mock("../TurnRun", async () => {
  const { createElement: h } = await import("react");
  return { TurnRun: ({ steps }: { steps: { id: string }[] }) => h("span", { "data-run": steps.map((step) => step.id).join(",") }) };
});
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
const { ThreadChangesContext } = await import("@/state/changes");
const { setWorkMode } = await import("@/lib/work-mode");

const controller = (threadId: string) => ({
  bot: { id: "bot", threadId, name: "Pepper", busy: true, hasMore: false },
  state: { instances: [] },
  composerDock: { pad: 0 },
  live: { reasoning: "thinking" },
  windowedMessages: [{ id: "m1" }],
  messages: [],
  recordedRun: [],
  canSaveRun: false,
  showRunCard: true,
  transcriptKey: threadId,
  composerDockRef: { current: null },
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

  it("UI-15: puts a kept turn's summary after its last message on screen, in the current mode", () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const turn = (turnId: string) => ({ turnId, at: 1, files: [], undone: [] });
    const changes = (tracked: boolean) => ({
      reload: () => {},
      state: { status: "ready" as const, changes: tracked ? { tracked, folder: "/p", turns: [turn("turn-1"), turn("turn-9")] } : { tracked, reason: "no_project_folder" as const, turns: [] } },
    });
    const withMessages = (threadId: string) => ({ ...controller(threadId), windowedMessages: [{ id: "u" }, { id: "m1", turnId: "turn-1" }, { id: "m2", turnId: "turn-1" }] }) as unknown as ChatViewController;
    const View = ({ tracked }: { tracked: boolean }) =>
      createElement(ThreadChangesContext.Provider, { value: changes(tracked) }, createElement(() => renderChatViewTranscript(withMessages("t1"))));
    setWorkMode("code");
    flushSync(() => root.render(createElement(View, { tracked: true })));
    const placed = [...host.querySelectorAll("[data-after]")].map((node) => [node.getAttribute("data-after"), node.querySelector("[data-summary]")?.getAttribute("data-summary"), node.querySelector("[data-mode]")?.getAttribute("data-mode")]);
    expect(placed).toEqual([["m2", "turn-1", "code"]]);
    flushSync(() => root.render(createElement(View, { tracked: false })));
    expect(host.querySelectorAll("[data-after]")).toHaveLength(0);
    root.unmount();
    setWorkMode("personal");
  });

  it("puts the current ask's Commands row in the turn's footer, under its Changes row", () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    const turn = { turnId: "turn-1", at: 1, files: [], undone: [] };
    const changes = { reload: () => {}, state: { status: "ready" as const, changes: { tracked: true, folder: "/p", turns: [turn] } } };
    const chip = (id: string, summary: string) => ({ id, at: 1, role: "bot", kind: "activity", turnId: "turn-1", tool: { name: "Bash", summary, ok: true } });
    const messages = [{ id: "u", role: "user", kind: "text", at: 1, text: "test it" }, chip("c1", "npm test"), chip("c2", "npm run build")];
    const steps = [{ id: "c1" }, { id: "c2" }];
    const View = ({ shown, windowed }: { shown: boolean; windowed: typeof messages }) => createElement(
      ThreadChangesContext.Provider,
      { value: changes },
      createElement(() => renderChatViewTranscript({ ...controller("t1"), messages, windowedMessages: windowed, recordedRun: steps, showRunCard: shown } as unknown as ChatViewController)),
    );
    const footer = () => [...host.querySelectorAll("[data-after]")].map((node) => [
      node.getAttribute("data-after"),
      [...node.querySelectorAll("[data-turn-footer] > *")].map((child) => child.getAttribute("data-summary") ?? `run:${child.getAttribute("data-run")}`),
    ]);
    flushSync(() => root.render(createElement(View, { shown: true, windowed: messages })));
    expect(footer()).toEqual([["c2", ["turn-1", "run:c1,c2"]]]);
    // switched off in Appearance: the Changes row stays, alone
    flushSync(() => root.render(createElement(View, { shown: false, windowed: messages })));
    expect(host.querySelector("[data-run]")).toBeNull();
    expect(host.querySelector("[data-summary]")?.getAttribute("data-summary")).toBe("turn-1");
    // the ask's last message is off screen: no row anywhere else
    flushSync(() => root.render(createElement(View, { shown: true, windowed: messages.slice(0, 2) })));
    expect(host.querySelector("[data-run]")).toBeNull();
    root.unmount();
  });
});
