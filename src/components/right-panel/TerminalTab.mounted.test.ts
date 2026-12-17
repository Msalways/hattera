// @vitest-environment happy-dom
// K4: the Terminal tab. It asks for a ticket for its own thread, opens the
// socket with it, draws the shell's bytes, sends keystrokes and size, shows
// why it ended or was refused, keeps the shell while its chat stays open
// (the tab going away only hides it), ends it when the chat closes, and puts only
// a selection into the message box, and only on "Send to chat". The terminal
// emulator, fetch and WebSocket are substituted: no server, no shell.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, type AppState, type Bot, type useStore } from "@/state/store";
import { getDraft } from "@/lib/drafts";
import { ThreadChangesContext, type ThreadChanges } from "@/state/changes";
import type { TerminalHistoryResponse } from "../../../shared/api/terminal";
import type { NeedsYouBotItem } from "../../../shared/api/needs-you";
import type { ToolEvent } from "../../../shared/tool-events";

const terms = vi.hoisted(() => [] as FakeTerminal[]);
interface FakeTerminal {
  cols: number;
  rows: number;
  written: (string | Uint8Array)[];
  keyHandler?: (event: KeyboardEvent) => boolean;
  data?: (data: string) => void;
  selection: string;
  selectionChanged?: () => void;
  disposed: boolean;
}

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    written: (string | Uint8Array)[] = [];
    keyHandler?: (event: KeyboardEvent) => boolean;
    data?: (data: string) => void;
    selection = "";
    selectionChanged?: () => void;
    disposed = false;
    options: Record<string, unknown> = {};
    constructor() { terms.push(this as unknown as FakeTerminal); }
    loadAddon() {}
    open() {}
    focus() {}
    attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean) { this.keyHandler = handler; }
    onData(listener: (data: string) => void) { this.data = listener; return { dispose: () => {} }; }
    onResize() { return { dispose: () => {} }; }
    onSelectionChange(listener: () => void) { this.selectionChanged = listener; return { dispose: () => {} }; }
    write(data: string | Uint8Array) { this.written.push(data); }
    hasSelection() { return this.selection !== ""; }
    getSelection() { return this.selection; }
    clearSelection() { this.selection = ""; }
    dispose() { this.disposed = true; }
  },
}));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class { fit() {} } }));
vi.mock("@xterm/xterm/css/xterm.css", () => ({}));

class FakeSocket {
  static all: FakeSocket[] = [];
  static OPEN = 1;
  readyState = 0;
  binaryType = "";
  sent: string[] = [];
  closedWith?: number;
  onmessage?: (event: { data: unknown }) => void;
  onclose?: (event: { code: number }) => void;
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  send(data: string) { this.sent.push(data); }
  close(code?: number) { this.closedWith = code; }
  open() { this.readyState = 1; }
  frame(frame: unknown) { this.onmessage?.({ data: JSON.stringify(frame) }); }
  bytes(text: string) { this.onmessage?.({ data: new TextEncoder().encode(text).buffer }); }
}

const { TerminalTab } = await import("./TerminalTab");
const { endShellsExcept, useChatShells } = await import("@/lib/terminal-shells");
// The terminal is a Code mode tab (UI-21).
const { setWorkMode } = await import("@/lib/work-mode");

let root: Root;
let host: HTMLDivElement;
const network = vi.fn<typeof fetch>();
const bot = { id: "pepper", threadId: "t1", name: "Pepper", messages: [], modelSelection: { instanceId: "x", model: "m" } } as unknown as Bot;
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); }); };
const dispatch = vi.fn();
const builder = { ...bot, id: "builder", threadId: "t-builder", name: "Builder" } as unknown as Bot;

/** The tab inside a store fixture: the bots, their tool events and Needs you. */
let changes: ThreadChanges | null = null;
function render(app: Partial<AppState> = {}) {
  const value = { state: { ...initialState, bots: [bot, builder], ...app }, dispatch } as unknown as ReturnType<typeof useStore>;
  const tab = createElement(ThreadChangesContext.Provider, { value: changes }, createElement(TerminalTab, { bot }));
  act(() => root.render(createElement(BotEditorStore, { value, children: tab })));
}

const NO_HISTORY: TerminalHistoryResponse = { workspaceId: null, entries: [], lease: null };
let history: TerminalHistoryResponse = NO_HISTORY;
/** The ticket and history routes; POSTs to take over or hand back answer `lease`. */
function serve(lease?: TerminalHistoryResponse["lease"]) {
  network.mockImplementation(async (url) => {
    const path = String(url);
    if (path.endsWith("/terminal/history")) return new Response(JSON.stringify(history));
    if (path.endsWith("/terminal/take-over") || path.endsWith("/terminal/hand-back")) return new Response(JSON.stringify(lease));
    return ticket();
  });
}
const calls = (suffix: string) => network.mock.calls.filter(([url]) => String(url).endsWith(suffix));

beforeEach(() => {
  setWorkMode("code");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", network);
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  network.mockReset();
  dispatch.mockReset();
  history = NO_HISTORY;
  changes = null;
  terms.length = 0;
  FakeSocket.all = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); endShellsExcept(null); host.remove(); vi.unstubAllGlobals(); });

const ticket = () => new Response(JSON.stringify({ ticket: "tkt", folder: "/work/shop", socketPath: "/api/terminal/socket" }));

async function mountOpen(app: Partial<AppState> = {}) {
  serve();
  render(app);
  await settle();
  const socket = FakeSocket.all[0]!;
  socket.open();
  act(() => socket.frame({ type: "ready", folder: "/work/shop", shell: "/bin/zsh" }));
  return { socket, term: terms[0]! };
}

describe("the Terminal tab", () => {
  it("asks for its own thread's ticket at the terminal's size and opens the socket with it", async () => {
    const { socket } = await mountOpen();
    const [url, init] = calls("/terminal/ticket")[0]!;
    expect(String(url)).toBe("/api/threads/t1/terminal/ticket");
    expect(JSON.parse(String(init!.body))).toEqual({ cols: 80, rows: 24 });
    expect(socket.url).toBe(`ws://${location.host}/api/terminal/socket?ticket=tkt`);
    expect(socket.binaryType).toBe("arraybuffer");
    expect(host.querySelector("[data-terminal-folder]")!.textContent).toBe("/work/shop");
  });

  it("draws the shell's bytes, sends keystrokes, and tells the shell its size once ready", async () => {
    const { socket, term } = await mountOpen();
    act(() => socket.bytes("hello\r\n"));
    expect(new TextDecoder().decode(term.written[0] as Uint8Array)).toBe("hello\r\n");
    term.data!("ls\r");
    expect(socket.sent.map((frame) => JSON.parse(frame))).toEqual([
      { type: "resize", cols: 80, rows: 24 },
      { type: "input", data: "ls\r" },
    ]);
  });

  it("leaves Ctrl+` to the app and every other key to the shell", async () => {
    const { term } = await mountOpen();
    const key = (init: KeyboardEventInit) => new KeyboardEvent("keydown", init);
    expect(term.keyHandler!(key({ key: "`", code: "Backquote", ctrlKey: true }))).toBe(false);
    expect(term.keyHandler!(key({ key: "c", code: "KeyC", ctrlKey: true }))).toBe(true);
    expect(term.keyHandler!(key({ key: "\\", code: "Backslash", ctrlKey: true }))).toBe(true);
  });

  it("says how the shell ended and offers to start again", async () => {
    const { socket } = await mountOpen();
    act(() => socket.frame({ type: "end", reason: "exit", exitCode: 2 }));
    expect(host.querySelector('[data-terminal-status="exit"]')!.textContent).toContain("The shell exited with code 2.");
    await act(() => (host.querySelector('[data-terminal-status] button') as HTMLButtonElement).click());
    await settle();
    expect(calls("/terminal/ticket")).toHaveLength(2);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it("explains a refusal in words", async () => {
    network.mockImplementation(async () => new Response(JSON.stringify({ error: "no", code: "not_owner" }), { status: 403 }));
    render();
    await settle();
    expect(host.querySelector('[data-terminal-status="not_owner"]')!.textContent).toContain("Only the owner can open a terminal");
    expect(FakeSocket.all).toHaveLength(0);
  });

  it("keeps the shell when the tab goes away, and shows the same one when it comes back", async () => {
    const { socket, term } = await mountOpen();
    act(() => socket.bytes("$ pnpm dev\r\n"));
    // Another tab, the panel closed, or Show the fix opening Changes.
    act(() => root.render(createElement("div")));
    expect(socket.closedWith).toBeUndefined();
    expect(term.disposed).toBe(false);
    // The shell runs on and its output lands on the hidden screen.
    act(() => socket.bytes("ready on :5173\r\n"));
    expect(term.written.map((chunk) => new TextDecoder().decode(chunk as Uint8Array))).toEqual(["$ pnpm dev\r\n", "ready on :5173\r\n"]);
    render();
    await settle();
    expect(calls("/terminal/ticket")).toHaveLength(1);
    expect(FakeSocket.all).toHaveLength(1);
    expect(terms).toHaveLength(1);
    expect(host.querySelector("[data-terminal-folder]")!.textContent).toBe("/work/shop");
    expect(host.querySelector("[data-terminal-screen]")!.childElementCount).toBe(1);
    term.data!("q");
    expect(JSON.parse(socket.sent.at(-1)!)).toEqual({ type: "input", data: "q" });
  });

  it("ends the shell when its chat closes, even with the tab hidden", async () => {
    // The app keeps the open chat's shells (App.tsx); the tab is shown or not.
    function Chat({ open, tab }: { open: string | null; tab: boolean }) {
      useChatShells(open);
      return tab ? createElement(TerminalTab, { bot }) : createElement("div");
    }
    const value = { state: { ...initialState, bots: [bot, builder] }, dispatch } as unknown as ReturnType<typeof useStore>;
    const show = (open: string | null, tab: boolean) =>
      act(() => root.render(createElement(BotEditorStore, { value, children: createElement(ThreadChangesContext.Provider, { value: null }, createElement(Chat, { open, tab })) })));
    serve();
    show("t1", true);
    await settle();
    const socket = FakeSocket.all[0]!;
    socket.open();
    show("t1", false);
    expect(socket.closedWith).toBeUndefined();
    show("t-builder", false);
    expect(socket.closedWith).toBe(1000);
    expect(terms[0]!.disposed).toBe(true);
  });

  it("puts only the selection into the message box, and only on Send to chat", async () => {
    const { socket, term } = await mountOpen();
    act(() => socket.bytes("secret build output\r\n"));
    expect(getDraft(localStorage, "bot:pepper:t1") ?? "").not.toContain("build output");
    const send = host.querySelector("[data-terminal-send]") as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    term.selection = "FAIL src/total.test.ts";
    act(() => term.selectionChanged!());
    expect(send.disabled).toBe(false);
    act(() => send.click());
    expect(getDraft(localStorage, "bot:pepper:t1")).toBe("From my terminal:\n```\nFAIL src/total.test.ts\n```");
  });
});

const WORKSPACE = "ws-1";
const entry = (command: string, exitCode: number | null, at: number, extra: Partial<TerminalHistoryResponse["entries"][number]> = {}) =>
  ({ by: { kind: "bot" as const, botId: "builder", threadId: "t-builder" }, command, exitCode, at, ...extra });
const waitingItem = (id: string): NeedsYouBotItem => ({
  id, kind: "approval", botId: "builder", where: { threadId: "t1" }, link: "/bot/pepper/thread/t1",
  createdAt: 1, mode: "both", blocking: true, durable: false, read: "new", requestId: `r-${id}`, text: "rm -rf dist",
});

describe("the Terminal tab in a workspace (UI-41)", () => {
  it("lists the bots' commands in the folder with who ran them and their exit codes, folded to the newest", async () => {
    history = { workspaceId: WORKSPACE, lease: { workspaceId: WORKSPACE, holder: "free", writable: true },
      entries: [entry("pnpm build", 0, 1), entry("pnpm test cart", 1, 2, { tail: "1 failed", failureLines: ["src/total.ts:14 expected 3"] })] };
    await mountOpen();
    const toggle = host.querySelector("[data-terminal-history-toggle]")!;
    expect(toggle.textContent).toBe("Bots' commands (2)Builder: pnpm test cart, exit 1");
    expect(host.querySelector("[data-terminal-entry]")).toBeNull();
    // A free workspace shows no lease line.
    expect(host.querySelector("[data-terminal-lease]")).toBeNull();
    await act(() => (toggle as HTMLButtonElement).click());
    const rows = [...host.querySelectorAll("[data-terminal-entry]")];
    expect(rows.map((row) => [row.querySelector("[data-terminal-entry-by]")!.textContent, row.querySelector("code")!.textContent, row.querySelector("[data-terminal-entry-exit]")!.textContent]))
      .toEqual([["Builder", "$ pnpm build", "exit 0"], ["Builder", "$ pnpm test cart", "exit 1"]]);
    expect(rows[1]!.querySelector("[data-terminal-failures]")!.textContent).toBe("src/total.ts:14 expected 3");
    expect(rows[1]!.textContent).toContain("1 failed");
  });

  it("is read only while a run holds the lease; Take over makes it the owner's, Hand back gives it back", async () => {
    history = { workspaceId: WORKSPACE, entries: [], lease: { workspaceId: WORKSPACE, holder: "run", runId: "run-1", writable: false } };
    const { term } = await mountOpen();
    expect(host.querySelector('[data-terminal-lease="run"]')!.textContent).toContain("so the terminal is read only");
    expect((term as unknown as { options: Record<string, unknown> }).options.disableStdin).toBe(true);
    serve({ workspaceId: WORKSPACE, holder: "owner", writable: true });
    await act(() => (host.querySelector("[data-terminal-take-over]") as HTMLButtonElement).click());
    await settle();
    expect(calls("/terminal/take-over").map(([url, init]) => [String(url), init?.method])).toEqual([["/api/threads/t1/terminal/take-over", "POST"]]);
    expect(host.querySelector('[data-terminal-lease="owner"]')!.textContent).toContain("You have this folder");
    expect((term as unknown as { options: Record<string, unknown> }).options.disableStdin).toBe(false);
    serve({ workspaceId: WORKSPACE, holder: "free", writable: true });
    await act(() => (host.querySelector("[data-terminal-hand-back]") as HTMLButtonElement).click());
    await settle();
    expect(calls("/terminal/hand-back")).toHaveLength(1);
    expect(host.querySelector("[data-terminal-lease]")).toBeNull();
  });

  it("a lease frame from the shell turns it read only when a run takes the workspace", async () => {
    history = { workspaceId: WORKSPACE, entries: [], lease: { workspaceId: WORKSPACE, holder: "free", writable: true } };
    const { socket, term } = await mountOpen();
    act(() => socket.frame({ type: "lease", workspaceId: WORKSPACE, holder: "run", runId: "run-2", writable: false }));
    expect(host.querySelector('[data-terminal-lease="run"]')).not.toBeNull();
    expect((term as unknown as { options: Record<string, unknown> }).options.disableStdin).toBe(true);
  });

  it("a command waiting for the owner is answered here as in the chat", async () => {
    await mountOpen({ needsYou: [waitingItem("one")] });
    const row = host.querySelector('[data-terminal-approval="r-one"]')!;
    expect(row.textContent).toContain("Builder wants to run");
    expect(row.textContent).toContain("rm -rf dist");
    act(() => (row.querySelector("[data-terminal-allow]") as HTMLButtonElement).click());
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "decideRequest", threadId: "t1", requestId: "r-one", behavior: "allow" }));
    expect((row.querySelector("[data-terminal-allow]") as HTMLButtonElement).disabled).toBe(true);
  });

  it("reads the history again when a bot's command in this chat finishes", async () => {
    const running: ToolEvent = { id: "c1", type: "command", command: "pnpm test", status: "running", startedAt: 1 } as ToolEvent;
    await mountOpen({ toolEvents: { t1: [running] } });
    expect(calls("/terminal/history")).toHaveLength(1);
    render({ toolEvents: { t1: [{ ...running, status: "done", exitCode: 0 } as ToolEvent] } });
    await settle();
    expect(calls("/terminal/history")).toHaveLength(2);
  });

  it("UI-42: a failure line naming a file this chat changed offers Show the fix, which opens Changes at that line", async () => {
    changes = { reload: () => {}, state: { status: "ready", changes: { tracked: true, folder: "/ws", turns: [
      { turnId: "turn-1", at: 1, undone: [], files: [{ path: "src/total.ts", status: "changed", added: 1, removed: 1, binary: false, undoable: true }] },
    ] } } };
    history = { workspaceId: WORKSPACE, lease: null, entries: [entry("pnpm test", 1, 1, { failureLines: ["src/total.ts:14 expected 3, got 2", "other/thing.ts:2 timeout"] })] };
    await mountOpen();
    await act(() => (host.querySelector("[data-terminal-history-toggle]") as HTMLButtonElement).click());
    const fixes = [...host.querySelectorAll("[data-terminal-show-fix]")];
    // Only the file this chat changed gets the button.
    expect(fixes.map((button) => button.getAttribute("data-terminal-show-fix"))).toEqual(["src/total.ts"]);
    expect(fixes[0]!.textContent).toBe("Show the fix");
    act(() => (fixes[0] as HTMLButtonElement).click());
    expect(dispatch).toHaveBeenCalledWith({ type: "focusPanelFile", tab: "changes", threadId: "t1", path: "src/total.ts", line: 14 });
  });
});

