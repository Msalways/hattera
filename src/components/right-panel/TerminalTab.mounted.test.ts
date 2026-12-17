// @vitest-environment happy-dom
// K4: the Terminal tab. It asks for a ticket for its own thread, opens the
// socket with it, draws the shell's bytes, sends keystrokes and size, shows
// why it ended or was refused, closes the socket when it goes, and puts only
// a selection into the message box, and only on "Send to chat". The terminal
// emulator, fetch and WebSocket are substituted: no server, no shell.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { getDraft } from "@/lib/drafts";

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
// The terminal is a Code mode tab (UI-21).
const { setWorkMode } = await import("@/lib/work-mode");

let root: Root;
let host: HTMLDivElement;
const network = vi.fn<typeof fetch>();
const bot = { id: "pepper", threadId: "t1", name: "Pepper", messages: [], modelSelection: { instanceId: "x", model: "m" } } as unknown as Bot;
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); }); };

beforeEach(() => {
  setWorkMode("code");
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", network);
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  network.mockReset();
  terms.length = 0;
  FakeSocket.all = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const ticket = () => new Response(JSON.stringify({ ticket: "tkt", folder: "/work/shop", socketPath: "/api/terminal/socket" }));

async function mountOpen() {
  network.mockImplementation(async () => ticket());
  act(() => root.render(createElement(TerminalTab, { bot })));
  await settle();
  const socket = FakeSocket.all[0]!;
  socket.open();
  act(() => socket.frame({ type: "ready", folder: "/work/shop", shell: "/bin/zsh" }));
  return { socket, term: terms[0]! };
}

describe("the Terminal tab", () => {
  it("asks for its own thread's ticket at the terminal's size and opens the socket with it", async () => {
    const { socket } = await mountOpen();
    const [url, init] = network.mock.calls[0]!;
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
    network.mockImplementation(async () => ticket());
    await act(() => (host.querySelector('[data-terminal-status] button') as HTMLButtonElement).click());
    await settle();
    expect(network).toHaveBeenCalledTimes(2);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it("explains a refusal in words", async () => {
    network.mockImplementation(async () => new Response(JSON.stringify({ error: "no", code: "not_owner" }), { status: 403 }));
    act(() => root.render(createElement(TerminalTab, { bot })));
    await settle();
    expect(host.querySelector('[data-terminal-status="not_owner"]')!.textContent).toContain("Only the owner can open a terminal");
    expect(FakeSocket.all).toHaveLength(0);
  });

  it("closes the socket, which ends the shell, when the tab goes away", async () => {
    const { socket, term } = await mountOpen();
    act(() => root.render(createElement("div")));
    expect(socket.closedWith).toBe(1000);
    expect(term.disposed).toBe(true);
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
