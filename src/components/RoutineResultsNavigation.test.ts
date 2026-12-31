import { Children, createElement, isValidElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group } from "@/state/store";
import type { Routine, RoutineRun } from "@/lib/routines";
import * as stubbedStore from "@/state/store";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return { state: undefined as AppState | undefined, dispatch: vi.fn(), showThreads: true };
});
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => fixture.showThreads }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: fixture.state ?? original.initialState, dispatch: fixture.dispatch }) };
});
// The real useCaptionChrome rides along: it only asks this module for the
// window chrome, and these tests render the desktop-neutral layout.
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { host: {}, dictation: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { initialState } = await import("@/state/store");
const { EventDetails } = await import("./RoutineCalendarPage");
const { ChatView } = await import("./ChatView");

const bot: Bot = { avatarUrl: null, createdAt: 0,
  id: "runner", threadId: "execution", name: "Runner", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "test" },
  tasks: [
    { threadId: "execution", title: "Run details", createdAt: 1, routineRunId: "run", busy: false },
    { threadId: "new-results", title: "New destination", createdAt: 2 },
    { threadId: "original-source", title: "Original conversation", createdAt: 0 },
  ],
};
const group: Group = { working: false,
  id: "room", threadId: "current-room-thread", name: "Team", memberIds: [bot.id],
  createdAt: 0, messages: [], unread: false, defaultResponder: { kind: "mentions" }, bulletin: "",
  tasks: [
    { threadId: "current-room-thread", title: "Current", createdAt: 2 },
    { threadId: "original-room-source", title: "Original request", createdAt: 0 },
  ],
};
const routine: Routine = {
  id: "routine", name: "Daily report", prompt: "Report progress", target: "bot", botId: bot.id,
  runOn: "maus", enabled: true, schedule: { type: "daily", time: "09:00", weekdays: [1] },
  durationMinutes: 30, nextRunAt: 1_000, createdAt: 0, updatedAt: 2,
  resultsThreadId: "new-results", sourceThreadId: "original-source",
};
const run: RoutineRun = {
  id: "run", routineId: routine.id, routineName: routine.name, target: "bot", botId: bot.id,
  runOn: "maus", threadId: "execution", sourceThreadId: "original-source", scheduledFor: 100,
  createdAt: 100, finishedAt: 200, status: "completed", manual: false,
};

type Button = { children?: ReactNode; onClick?: () => void };
function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  return Children.toArray(node).map((child) => isValidElement<{ children?: ReactNode }>(child) ? textOf(child.props.children) : textOf(child)).join("");
}

/** Capture the real component's returned controls under React's hook
 * dispatcher; no DOM imitation or replacement navigation implementation. */
function buttonsFrom(render: () => ReactNode): Map<string, Button> {
  const buttons = new Map<string, Button>();
  function visit(node: ReactNode) {
    Children.forEach(node, (child) => {
      if (!isValidElement<Button>(child)) return;
      if (child.type === "button") buttons.set(textOf(child.props.children), child.props);
      visit(child.props.children);
    });
  }
  function Capture() { visit(render()); return null; }
  renderToStaticMarkup(createElement(Capture));
  return buttons;
}

function details(receipt: RoutineRun | null = run, definition: Routine | null = routine) {
  const onClose = vi.fn();
  const buttons = buttonsFrom(() => EventDetails({
    item: { kind: "routine", id: receipt?.id ?? definition!.id, at: 100, durationMinutes: 30, routine: definition, run: receipt },
    bots: fixture.state!.bots, onClose, onEdit: vi.fn(), onCallChanged: vi.fn(), onOpenRoom: vi.fn(),
  }));
  return { buttons, onClose };
}

beforeEach(() => {
  fixture.dispatch.mockClear();
  fixture.showThreads = true;
  fixture.state = { ...initialState, bots: [bot], groups: [group], routines: [routine], routineRuns: [run] };
});
afterAll(() => vi.unstubAllGlobals());

describe("routine results navigation", () => {
  it("opens a historical run's source, not a destination configured after that run", () => {
    const { buttons, onClose } = details();
    expect(buttons.has("Open its thread")).toBe(true);
    buttons.get("Open its thread")!.onClick!();
    expect(fixture.dispatch.mock.calls).toEqual([
      [{ type: "select", id: bot.id }],
      [{ type: "switchTask", botId: bot.id, threadId: "original-source" }],
    ]);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("uses the definition's destination only for a definition-only view", () => {
    details(null).buttons.get("Open its thread")!.onClick!();
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "switchTask", botId: bot.id, threadId: "new-results" });
  });

  it("opens the bot's main thread for a definition with no thread of its own, never for a run", () => {
    const { resultsThreadId: _chosen, ...unchosen } = routine;
    fixture.state!.bots = [{ ...bot, mainThreadId: "original-source" }];
    details(null, unchosen).buttons.get("Open its thread")!.onClick!();
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "switchTask", botId: bot.id, threadId: "original-source" });
    // a run never redirects to the main thread: its one button opens where it ran
    fixture.dispatch.mockClear();
    details({ ...run, sourceThreadId: undefined }, unchosen).buttons.get("Open its thread")!.onClick!();
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "switchTask", botId: bot.id, threadId: "execution" });
  });

  it("does not take the main thread for that of a routine that starts from an app, before its first run made one", () => {
    const { resultsThreadId: _chosen, schedule: _time, ...unchosen } = routine;
    fixture.state!.bots = [{ ...bot, mainThreadId: "original-source" }];
    const starts = [{ kind: "app" as const, id: "s", app: "postbox", start: "mail-arrived" }];
    expect(details(null, { ...unchosen, starts }).buttons.has("Open its thread")).toBe(false);
    const item = { kind: "routine" as const, id: "routine", at: 100, durationMinutes: 30, routine: { ...unchosen, starts }, run: null };
    const shown = renderToStaticMarkup(createElement(EventDetails, { item, bots: fixture.state!.bots, onClose: vi.fn(), onEdit: vi.fn(), onCallChanged: vi.fn(), onOpenRoom: vi.fn() }));
    expect(shown).toContain("Reports go to a conversation of their own");
    expect(shown).not.toContain("main conversation");
    // By hand it may do no more than when the app starts it.
    expect(shown).not.toContain("normal rights");
    expect(shown).toContain("and nothing else");
  });

  it("does not redirect a deleted run destination to its source or the current definition", () => {
    // the one button then opens where the run ran, never the source or the definition's destination
    for (const receipt of [{ ...run, resultsThreadId: "deleted-destination" }, { ...run, sourceThreadId: undefined }]) {
      fixture.dispatch.mockClear();
      details(receipt).buttons.get("Open its thread")!.onClick!();
      expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "switchTask", botId: bot.id, threadId: "execution" });
    }
  });

  it("opens the original group task from a historical run even when the definition has changed", () => {
    details({ ...run, sourceThreadId: "original-room-source" }).buttons.get("Open its thread")!.onClick!();
    expect(fixture.dispatch.mock.calls).toEqual([
      [{ type: "select", id: group.id }],
      [{ type: "switchGroupTask", groupId: group.id, threadId: "original-room-source" }],
    ]);
  });

  it("returns from an execution chat to its group-owned source task", () => {
    fixture.state!.routineRuns = [{ ...run, sourceThreadId: "original-room-source" }];
    const buttons = buttonsFrom(() => ChatView({ bot }));
    expect(buttons.has("Back to results")).toBe(true);
    buttons.get("Back to results")!.onClick!();
    expect(fixture.dispatch.mock.calls).toEqual([
      [{ type: "select", id: group.id }],
      [{ type: "switchGroupTask", groupId: group.id, threadId: "original-room-source" }],
    ]);
  });

  it("with threads hidden opens the run's thread or its results by the switch alone, leaving the thread the bot was on unread", () => {
    fixture.showThreads = false;
    const { buttons } = details();
    buttons.get("Open its thread")!.onClick!();
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "switchTask", botId: bot.id, threadId: "original-source" }]]);
    fixture.dispatch.mockClear();
    // UI-52: a run with no results thread opens where it ran, from the
    // same one button; here the bot is on another thread.
    fixture.state!.bots = [{ ...bot, threadId: "new-results" }];
    details({ ...run, sourceThreadId: undefined }).buttons.get("Open its thread")!.onClick!();
    expect(fixture.dispatch.mock.calls).toEqual([[{ type: "switchTask", botId: bot.id, threadId: "execution" }]]);
    // With threads shown, as before.
    fixture.showThreads = true;
    fixture.dispatch.mockClear();
    details({ ...run, sourceThreadId: undefined }).buttons.get("Open its thread")!.onClick!();
    expect(fixture.dispatch.mock.calls).toEqual([
      [{ type: "select", id: bot.id }],
      [{ type: "switchTask", botId: bot.id, threadId: "execution" }],
    ]);
  });

  it("omits Back to results when the execution's recorded destination was deleted", () => {
    fixture.state!.routineRuns = [{ ...run, resultsThreadId: "deleted-destination" }];
    expect(buttonsFrom(() => ChatView({ bot })).has("Back to results")).toBe(false);
  });
});
