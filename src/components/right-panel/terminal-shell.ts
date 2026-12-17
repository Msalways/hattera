// One chat's shell in this window (K4): the terminal emulator, its screen and
// the socket to the server's shell, kept apart from the Terminal tab so the
// tab can come and go while the shell keeps running (src/lib/terminal-shells.ts
// says when it ends). The tab attaches the shell's screen to its own element
// while it is shown and detaches it when it goes; output that arrives in
// between is drawn on the hidden screen, so nothing is lost or replayed.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import {
  terminalRoutes,
  type TerminalClientFrame,
  type TerminalEndReason,
  type TerminalLease,
  type TerminalRefusal,
  type TerminalServerFrame,
} from "../../../shared/api/terminal";
import { request } from "@/lib/api";
import { isTerminalToggleShortcut } from "@/lib/right-panel";
import { refusalOf } from "@/lib/terminal";
import { forgetShell, keepShell, liveShell, type LiveShell } from "@/lib/terminal-shells";

export type ShellStatus =
  | { kind: "connecting" }
  | { kind: "open"; folder: string }
  | { kind: "ended"; reason: TerminalEndReason; exitCode?: number }
  | { kind: "refused"; code: TerminalRefusal | "failed" };

/** Close codes the server sends before a session exists (TERMINAL_CLOSE). */
const CLOSE_REFUSAL: Record<number, TerminalRefusal> = { 4403: "not_owner", 4429: "too_many", 4503: "unavailable" };

/** The skin's colours, read from the tokens where the terminal sits, so the
 * Hattera light and Midnight skins both carry over. */
export function themeFrom(element: Element): ITheme {
  const style = getComputedStyle(element);
  const token = (name: string) => style.getPropertyValue(name).trim() || undefined;
  return {
    background: token("--color-inset"),
    foreground: token("--color-ink"),
    cursor: token("--color-accent"),
    cursorAccent: token("--color-inset"),
    selectionBackground: token("--color-accent-border"),
    selectionForeground: token("--color-accent-ink"),
  };
}

export class TerminalShell implements LiveShell {
  readonly term: Terminal;
  /** The screen's own element, moved into whichever tab shows it. */
  readonly element: HTMLDivElement;
  status: ShellStatus = { kind: "connecting" };
  private readonly fit = new FitAddon();
  private readonly abort = new AbortController();
  private socket: WebSocket | null = null;
  private ended = false;
  private readonly statusListeners = new Set<(status: ShellStatus) => void>();
  private readonly leaseListeners = new Set<(lease: TerminalLease) => void>();

  /** Starts the chat's shell with its screen in `host` (for the font and
   * colours, and so the emulator measures a laid-out element). */
  constructor(readonly threadId: string, host: HTMLElement) {
    this.element = document.createElement("div");
    this.element.style.height = "100%";
    this.element.style.width = "100%";
    host.append(this.element);
    const fontFamily = getComputedStyle(host).getPropertyValue("--font-mono").trim() || "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
    this.term = new Terminal({ cursorBlink: true, fontFamily, fontSize: 12.5, lineHeight: 1.2, scrollback: 5_000, theme: themeFrom(host) });
    this.term.loadAddon(this.fit);
    this.term.open(this.element);
    // The app's own chord reaches the app, not the shell: Ctrl+` hides the
    // tab again. Every other key belongs to the shell.
    this.term.attachCustomKeyEventHandler((event) => !isTerminalToggleShortcut(event));
    this.fitNow();
    this.term.onData((data) => this.send({ type: "input", data }));
    this.term.onResize(({ cols, rows }) => this.send({ type: "resize", cols, rows }));
    keepShell(threadId, this);
    this.connect();
  }

  /** Show the screen in a tab's element. */
  attach(host: HTMLElement): void {
    if (this.element.parentElement !== host) host.append(this.element);
    this.term.options.theme = themeFrom(host);
    this.fitNow();
    this.term.focus();
  }

  /** Take the screen out of a tab that is going away; the shell runs on. */
  detach(): void {
    this.element.remove();
  }

  fitNow(): void {
    try { this.fit.fit(); } catch { /* not laid out yet, or hidden */ }
  }

  onStatus(listener: (status: ShellStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => { this.statusListeners.delete(listener); };
  }

  onLease(listener: (lease: TerminalLease) => void): () => void {
    this.leaseListeners.add(listener);
    return () => { this.leaseListeners.delete(listener); };
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    forgetShell(this.threadId, this);
    this.abort.abort();
    // Closing the socket ends the shell and its process group on the server.
    this.socket?.close(1000);
    this.statusListeners.clear();
    this.leaseListeners.clear();
    this.term.dispose();
    this.element.remove();
  }

  private setStatus(status: ShellStatus): void {
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }

  private send(frame: TerminalClientFrame): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(frame));
  }

  private connect(): void {
    const term = this.term;
    void request(terminalRoutes.ticket, { params: { threadId: this.threadId }, body: { cols: term.cols, rows: term.rows }, signal: this.abort.signal })
      .then((ticket) => {
        if (this.ended) return;
        const url = new URL(`${ticket.socketPath}?${new URLSearchParams({ ticket: ticket.ticket })}`, location.href);
        url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        const socket = new WebSocket(url.href);
        this.socket = socket;
        socket.binaryType = "arraybuffer";
        let finished = false;
        socket.onmessage = (event) => {
          if (event.data instanceof ArrayBuffer) {
            term.write(new Uint8Array(event.data));
            return;
          }
          let frame: TerminalServerFrame;
          try { frame = JSON.parse(String(event.data)) as TerminalServerFrame; } catch { return; }
          if (frame.type === "ready") {
            this.setStatus({ kind: "open", folder: frame.folder });
            // The panel may have been resized while the shell started.
            this.send({ type: "resize", cols: term.cols, rows: term.rows });
          } else if (frame.type === "lease") {
            const { type: _type, ...lease } = frame;
            for (const listener of this.leaseListeners) listener(lease);
          } else if (frame.type === "end") {
            finished = true;
            this.setStatus({ kind: "ended", reason: frame.reason, ...(frame.exitCode !== undefined ? { exitCode: frame.exitCode } : {}) });
          }
        };
        socket.onclose = (event) => {
          if (this.ended || finished) return;
          const refusal = CLOSE_REFUSAL[event.code];
          this.setStatus(refusal ? { kind: "refused", code: refusal } : { kind: "ended", reason: "closed" });
        };
      })
      .catch((error: unknown) => {
        if (!this.ended) this.setStatus({ kind: "refused", code: refusalOf(error) });
      });
  }
}

/** The chat's live shell in this window, shown in `host`, or a new one. */
export function shellFor(threadId: string, host: HTMLElement): TerminalShell {
  const live = liveShell(threadId);
  if (live instanceof TerminalShell) {
    live.attach(host);
    return live;
  }
  const shell = new TerminalShell(threadId, host);
  shell.attach(host);
  return shell;
}
