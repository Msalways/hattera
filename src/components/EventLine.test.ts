// @vitest-environment happy-dom
// UI-13: tool steps as quiet one-line rows that expand, helpers as rows with
// a status, saved files as small cards, and a system note in plain words.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolEvent } from "../../shared/tool-events";
import type { Message } from "@/state/store";
import { ToolActivity } from "./ToolActivity";
import { OpenChangedFileProvider, OpenSavedFileProvider, ToolEventsProvider } from "./ToolEvents";
import { StatusActivityRow } from "./StatusActivityRow";
import { EventLine } from "./EventLine";
import { CompactionChip } from "./DigestChip";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const at = { startedAt: 1, durationMs: 1200 };
/** The audit's scripted turn, after its thinking: read, command, edit, failed search. */
const turn: ToolEvent[] = [
  { ...at, id: "r1", type: "read", paths: ["src/total.ts"], status: "done", allowedBy: { by: "mode", mode: "edits" } },
  { ...at, id: "c1", type: "command", command: "pnpm test", status: "failed", exitCode: 1,
    tail: " FAIL  src/total.test.ts > adds quantity\n Tests  1 failed | 11 passed (12)",
    failureLines: [" FAIL  src/total.test.ts > adds quantity", "AssertionError: expected 30 to be 36"] },
  { ...at, id: "e1", type: "edit", path: "src/total.ts", added: 1, removed: 1, status: "done", allowedBy: { by: "mode", mode: "edits" },
    hunks: [{ oldStart: 14, newStart: 14, lines: [" function total(items) {", "-  return sum(items.map((i) => i.price));", "+  return sum(items.map((i) => i.price * i.qty));", " }"] }] },
  { ...at, id: "s1", type: "search", query: "cart total rounding", status: "failed" },
];
const rowFor = (event: ToolEvent, name: string) => createElement(ToolActivity, { tool: { name, ok: event.status !== "failed", itemId: event.id, input: "{}" }, turnActive: false });
const renderTurn = () => act(() => root.render(createElement(ToolEventsProvider, { events: turn },
  rowFor(turn[0]!, "Read"), rowFor(turn[1]!, "Bash"), rowFor(turn[2]!, "Edit"), rowFor(turn[3]!, "WebSearch"))));
const lines = () => [...host.querySelectorAll<HTMLElement>("[data-event-line]")];
const summaryText = (line: HTMLElement) => line.querySelector("summary")!.textContent!.replace(/\s+/g, " ").trim();

describe("event lines", () => {
  it("draws each typed step as one quiet line in plain words", () => {
    renderTurn();
    expect(lines().map(summaryText)).toEqual([
      "Read src/total.ts",
      "Ran pnpm test, 1 of 12 failed",
      "Edited src/total.ts +1 -1, auto-accepted",
      "Searched for \"cart total rounding\", failed",
    ]);
    // quiet: no bordered box around a step, and no old tool box beside it
    for (const line of lines()) expect(line.className).not.toMatch(/\bborder\b/);
    expect(host.querySelector('[data-testid="tool-activity"]')).toBeNull();
    expect(lines().every((line) => !line.hasAttribute("open"))).toBe(true);
  });

  it("opens a failed command to its failure lines and exit code", () => {
    renderTurn();
    const command = lines()[1]!;
    act(() => { (command as HTMLDetailsElement).open = true; command.dispatchEvent(new Event("toggle")); });
    expect(command.querySelector("summary")!.getAttribute("aria-expanded")).toBe("true");
    const details = command.querySelector("[data-event-details]")!.textContent!;
    expect(details).toContain("pnpm test");
    expect(details).toContain("AssertionError: expected 30 to be 36");
    expect(details).toContain("Exit code 1");
  });

  it("opens an edit to its diff", () => {
    renderTurn();
    const diff = lines()[2]!.querySelector('[data-testid="tool-diff"]')!;
    expect(diff.textContent).toContain("+  return sum(items.map((i) => i.price * i.qty));");
    expect(diff.textContent).toContain("@@ -14 +14 @@");
  });

  it("keeps today's row for a step with no typed event", () => {
    act(() => root.render(createElement(ToolEventsProvider, { events: turn },
      createElement(ToolActivity, { tool: { name: "mcp__fs__stat", ok: true, itemId: "unmapped" }, turnActive: false }))));
    expect(lines()).toHaveLength(0);
    expect(host.querySelector('[data-testid="tool-activity"]')).not.toBeNull();
  });

  it("draws a helper as a row with its status", () => {
    const helper: ToolEvent = { ...at, id: "h1", type: "helper", task: "check other tests that use total()", agent: "Hazel", status: "running" };
    act(() => root.render(createElement(ToolEventsProvider, { events: [helper] }, rowFor(helper, "Task"))));
    const row = host.querySelector<HTMLElement>("[data-helper-row]")!;
    expect(summaryText(row)).toBe("Hazel: check other tests that use total(), Working");
    act(() => root.render(createElement(ToolEventsProvider, { events: [{ ...helper, status: "done" }] }, rowFor(helper, "Task"))));
    expect(summaryText(host.querySelector<HTMLElement>("[data-helper-row]")!)).toBe("Hazel: check other tests that use total(), Done");
  });

  it("draws a saved file as a small card", () => {
    const saved: ToolEvent = { ...at, id: "f1", type: "file_saved", path: "library/boiler-email-draft.txt", lines: 12, status: "done" };
    act(() => root.render(createElement(ToolEventsProvider, { events: [saved] }, rowFor(saved, "Write"))));
    const card = host.querySelector<HTMLElement>("[data-file-card]")!;
    expect(card.textContent).toContain("boiler-email-draft.txt");
    expect(card.textContent).toContain("12 lines");
    // In a room there is no Library to open: the card stays a card.
    expect(card.tagName).toBe("DIV");
  });

  it("opens a saved file in the Library from a bot's conversation (UI-18)", () => {
    const saved: ToolEvent = { ...at, id: "f1", type: "file_saved", path: "library/boiler-email-draft.txt", lines: 12, status: "done" };
    const open = vi.fn();
    act(() => root.render(createElement(OpenSavedFileProvider, { value: open },
      createElement(ToolEventsProvider, { events: [saved] }, rowFor(saved, "Write")))));
    const card = host.querySelector<HTMLButtonElement>("button[data-file-card]")!;
    expect(card.getAttribute("aria-label")).toBe("Open boiler-email-draft.txt in the Library");
    act(() => card.click());
    expect(open).toHaveBeenCalledWith("library/boiler-email-draft.txt");
  });

  it("gives a finished edit a View that opens Changes on its file, in a bot's conversation (SV-04)", () => {
    renderTurn();
    expect(lines()[2]!.querySelector("[data-event-view]")).toBeNull();
    const open = vi.fn();
    act(() => root.render(createElement(OpenChangedFileProvider, { value: open }, createElement(ToolEventsProvider, { events: turn }, rowFor(turn[2]!, "Edit")))));
    const view = host.querySelector<HTMLButtonElement>("[data-event-view]")!;
    expect(view.textContent).toBe("View");
    expect(view.getAttribute("aria-label")).toBe("View the change to src/total.ts in Changes");
    act(() => view.click());
    expect(open).toHaveBeenCalledWith("src/total.ts");
  });
});

describe("system notes and compaction in plain words", () => {
  const note = (text: string): Message => ({ id: "n1", role: "bot", kind: "activity", at: 1, tool: { name: `notice: ${text}`, ok: true } });

  it("says a fresh session started in one short line, with the engine's words on expand", () => {
    const original = "Claude Code could not reopen this conversation's session, so it went on in a new one started from the chat; results of earlier tool calls did not carry over.";
    act(() => root.render(createElement(StatusActivityRow, { message: note(original) })));
    const row = host.querySelector<HTMLElement>("[data-system-note]")!;
    expect(row.querySelector("summary")!.textContent).toBe("Started a fresh session; earlier tool results were not carried over.");
    expect(row.textContent).toContain(original);
    expect(row.className).not.toMatch(/\bborder\b/);
  });

  it("keeps a plain note as it is, on one quiet line", () => {
    act(() => root.render(createElement(StatusActivityRow, { message: note("This chat now runs on another account.") })));
    const row = host.querySelector<HTMLElement>("[data-system-note]")!;
    expect(row.textContent).toBe("This chat now runs on another account.");
    expect(row.className).not.toMatch(/\bborder\b/);
  });

  it("says a command that failed with no output failed without a message (S3)", () => {
    const event: ToolEvent = { ...at, id: "c2", type: "command", command: "make", status: "failed" };
    act(() => root.render(createElement(EventLine, { event })));
    const details = host.querySelector<HTMLElement>("[data-event-details]")!;
    expect(details.textContent).toContain("It failed without a message.");
    expect(details.textContent).not.toContain("No output was recorded");
  });

  it("leaves out the routed-model note: the model chip says it (M11)", () => {
    act(() => root.render(createElement(StatusActivityRow, { message: note("This conversation runs on Fixture · Claude Fable 5, picked by model routing for Pepper. Switch it for this conversation in the model menu.") })));
    expect(host.querySelector("[data-system-note]")).toBeNull();
    expect(host.textContent).toBe("");
  });

  it("marks a compaction with one quiet line that opens to the summary", () => {
    const message: Message = { id: "k1", role: "bot", kind: "compaction", at: 1,
      compaction: { summary: "Fixed the cart total.", firstKeptId: "a", foldedThroughId: "b", tokensBefore: 90_000, by: "harness" } };
    act(() => root.render(createElement(CompactionChip, { message, botName: "Pepper" })));
    const line = host.querySelector<HTMLElement>('[data-testid="compaction-chip"]')!;
    expect(line.querySelector("summary")!.textContent).toBe("Compacted earlier messages. Pepper kept a summary.");
    expect(line.textContent).toContain("Fixed the cart total.");
    expect(line.className).not.toMatch(/\bborder\b/);
  });
});

describe("one row set for bot chats and rooms", () => {
  it("draws a member's step in a room exactly as the same step in a bot chat", async () => {
    vi.resetModules();
    vi.doMock("@/state/app-store", async (importOriginal) => ({
      ...await importOriginal<typeof import("@/state/app-store")>(),
      useAppSelector: <T,>(select: (state: { bots: []; groups: []; instances: [] }) => T) => select({ bots: [], groups: [], instances: [] }),
      useStoreActions: () => ({ dispatch: () => {} }),
    }));
    const { RoomToolChip } = await import("./group-view/RoomToolChip");
    const { ActivityChip } = await import("./chat-view/TranscriptRows");
    const { ChatRowsContext } = await import("./chat-view/rows");
    const { ToolEventsProvider: Provider } = await import("./ToolEvents");
    const message: Message = { id: "m1", role: "bot", kind: "activity", at: 1, turnId: "turn-1", tool: { name: "Bash", ok: false, itemId: "c1" } };
    const event: ToolEvent = { ...turn[1]!, turnId: "turn-1" };
    const draw = (row: ReturnType<typeof createElement>) => {
      act(() => root.render(createElement(Provider, { events: [event] }, row)));
      return host.querySelector("[data-event-line]")!.outerHTML;
    };
    const room = draw(createElement(RoomToolChip, { message, roomId: "room" }));
    const rows = { bots: [], dispatch: () => {} } as unknown as import("./chat-view/rows").ChatRows;
    const chat = draw(createElement(ChatRowsContext.Provider, { value: rows }, createElement(ActivityChip, { message, turnState: "unknown" })));
    expect(room).toContain("Ran pnpm test");
    expect(chat).toBe(room);
    vi.doUnmock("@/state/app-store");
  });

  it("never borrows another turn's event that reused the call id", () => {
    const other: ToolEvent = { ...turn[1]!, turnId: "turn-2" };
    act(() => root.render(createElement(ToolEventsProvider, { events: [other] },
      createElement(ToolActivity, { tool: { name: "Bash", ok: true, itemId: "c1" }, turnId: "turn-1", turnActive: false }))));
    expect(lines()).toHaveLength(0);
  });
});
