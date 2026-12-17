// The right panel's Terminal tab (K4, UI-41): an interactive shell in the
// chat's project folder, for the owner at this computer. In a workspace
// (SV-05) it shows the writer lease (read-only while a run holds it, Take
// over and Hand back), commands waiting for the owner, and the commands the
// bots ran there with their exit codes (../terminal/TerminalRows.tsx). The
// server decides everything that matters (who may open it, which folder,
// which shell, what environment); this tab asks for a single-use ticket,
// opens the socket with it and draws what the shell prints. Server side: server/routes/terminal.ts.
//
// The shell ends when this tab unmounts: another tab, the panel closed, the
// chat switched or the window gone. Nothing it prints goes into a message
// unless the owner selects it and presses "Send to chat", which adds the
// selection to the message box as a draft they can still edit or delete.
import { FitAddon } from "@xterm/addon-fit";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { MessageSquarePlus, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  terminalRoutes,
  type TerminalClientFrame,
  type TerminalEndReason,
  type TerminalHistoryEntry,
  type TerminalLease,
  type TerminalRefusal,
  type TerminalServerFrame,
} from "../../../shared/api/terminal";
import { useThreadToolEvents } from "@/state/resources";
import { useStoreActions } from "@/state/app-store";
import { useOpenThreadChanges } from "@/state/changes";
import { findCodeRefs, resolveCodeRef } from "@/lib/code-refs";
import { BotCommands, LeaseBar, WaitingRows } from "../terminal/TerminalRows";
import type { Bot } from "@/state/store";
import { request } from "@/lib/api";
import { appendComposerDraft } from "@/lib/drafts";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { isTerminalToggleShortcut } from "@/lib/right-panel";
import { refusalOf, terminalExcerpt } from "@/lib/terminal";
import type { LocaleKey } from "@/locales";

type Status =
  | { kind: "connecting" }
  | { kind: "open"; folder: string }
  | { kind: "ended"; reason: TerminalEndReason; exitCode?: number }
  | { kind: "refused"; code: TerminalRefusal | "failed" };

const REFUSAL_TEXT: Record<TerminalRefusal | "failed", LocaleKey> = {
  not_owner: "terminal.refused.notOwner",
  hosted: "terminal.refused.hosted",
  no_folder: "terminal.refused.noFolder",
  folder_refused: "terminal.refused.folderRefused",
  unavailable: "terminal.refused.unavailable",
  too_many: "terminal.refused.tooMany",
  failed: "terminal.refused.failed",
};

const END_TEXT: Record<TerminalEndReason, LocaleKey> = {
  exit: "terminal.ended.exit",
  closed: "terminal.ended.closed",
  replaced: "terminal.ended.replaced",
  idle: "terminal.ended.idle",
  signed_out: "terminal.ended.signedOut",
  shutdown: "terminal.ended.shutdown",
  error: "terminal.ended.error",
};

/** Close codes the server sends before a session exists (TERMINAL_CLOSE). */
const CLOSE_REFUSAL: Record<number, TerminalRefusal> = { 4403: "not_owner", 4429: "too_many", 4503: "unavailable" };

/** The skin's colours, read from the tokens where the terminal sits, so the
 * Hattera light and Midnight skins both carry over. */
function themeFrom(element: Element): ITheme {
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

/** How many of the thread's bot commands have finished: the history is read
 * again when it grows. */
function finishedCommands(events: ReturnType<typeof useThreadToolEvents>): number {
  return (events ?? []).filter((event) => event.type === "command" && event.status !== "running").length;
}

export function TerminalTab({ bot }: { bot: Bot }) {
  const host = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<Status>({ kind: "connecting" });
  const [hasSelection, setHasSelection] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const terminal = useRef<Terminal | null>(null);
  // SV-05: the workspace's writer lease and the bots' commands in this folder.
  const [lease, setLease] = useState<TerminalLease | null>(null);
  const [history, setHistory] = useState<TerminalHistoryEntry[]>([]);
  const [leasePending, setLeasePending] = useState(false);
  const [leaseError, setLeaseError] = useState(false);
  const events = useThreadToolEvents(bot.threadId);
  const finished = useMemo(() => finishedCommands(events), [events]);
  // UI-42: a failure line naming a file this chat changed ("src/total.ts:14")
  // gets "Show the fix", which opens Changes at that line.
  const { dispatch } = useStoreActions();
  const changes = useOpenThreadChanges();
  const changedPaths = useMemo(() => {
    const kept = changes?.state.status === "ready" && changes.state.changes.tracked ? changes.state.changes.turns : [];
    return [...new Set(kept.flatMap((turn) => turn.files.map((file) => file.path)))];
  }, [changes?.state]);
  const showFix = useCallback((_entry: TerminalHistoryEntry, line: string) => {
    for (const ref of findCodeRefs(line)) {
      const path = resolveCodeRef(ref.path, changedPaths);
      if (!path) continue;
      const hint = ref.line !== undefined ? t("terminal.history.showFixHint", { path, line: ref.line }) : t("changes.ref.open", { path });
      return (
        <button type="button" title={hint} aria-label={hint} data-terminal-show-fix={path}
          onClick={() => dispatch({ type: "focusPanelFile", tab: "changes", threadId: bot.threadId, path, ...(ref.line !== undefined ? { line: ref.line } : {}) })}
          className="shrink-0 rounded px-1.5 font-sans text-[11.5px] font-medium text-accent-text hover:bg-raised">
          {t("terminal.history.showFix")}
        </button>
      );
    }
    return null;
  }, [changedPaths, dispatch, bot.threadId]);

  useEffect(() => {
    const controller = new AbortController();
    request(terminalRoutes.history, { params: { threadId: bot.threadId }, signal: controller.signal })
      .then((answer) => {
        setHistory(answer.entries);
        setLease(answer.lease);
      })
      // No history (not the owner, no folder): the shell's own status says why.
      .catch(() => undefined);
    return () => controller.abort();
  }, [bot.threadId, finished]);

  // Typing reaches the shell only while the lease allows it; the server
  // holds input back anyway, this keeps the keys from looking accepted.
  useEffect(() => {
    if (terminal.current) terminal.current.options.disableStdin = lease !== null && !lease.writable;
  }, [lease, status]);

  const changeLease = async (route: typeof terminalRoutes.takeOver | typeof terminalRoutes.handBack) => {
    setLeasePending(true);
    setLeaseError(false);
    try {
      setLease(await request(route, { params: { threadId: bot.threadId } }));
    } catch {
      setLeaseError(true);
    } finally {
      setLeasePending(false);
    }
  };

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    let disposed = false;
    let socket: WebSocket | null = null;
    const fontFamily = getComputedStyle(element).getPropertyValue("--font-mono").trim() || "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";
    const term = new Terminal({
      cursorBlink: true,
      fontFamily,
      fontSize: 12.5,
      lineHeight: 1.2,
      scrollback: 5_000,
      theme: themeFrom(element),
    });
    terminal.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(element);
    // The app's own chord reaches the app, not the shell: Ctrl+` hides the
    // tab again. Every other key belongs to the shell.
    term.attachCustomKeyEventHandler((event) => !isTerminalToggleShortcut(event));
    try { fit.fit(); } catch { /* not laid out yet; the observer fits it */ }
    term.focus();

    const send = (frame: TerminalClientFrame) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
    };
    const dataListener = term.onData((data) => send({ type: "input", data }));
    const resizeListener = term.onResize(({ cols, rows }) => send({ type: "resize", cols, rows }));
    const selectionListener = term.onSelectionChange(() => setHasSelection(term.hasSelection()));
    const resize = new ResizeObserver(() => { try { fit.fit(); } catch { /* hidden */ } });
    resize.observe(element);
    // A skin change re-colours the terminal.
    const skin = new MutationObserver(() => { term.options.theme = themeFrom(element); });
    skin.observe(document.documentElement, { attributes: true });

    const abort = new AbortController();
    void request(terminalRoutes.ticket, { params: { threadId: bot.threadId }, body: { cols: term.cols, rows: term.rows }, signal: abort.signal })
      .then((ticket) => {
        if (disposed) return;
        const url = new URL(`${ticket.socketPath}?${new URLSearchParams({ ticket: ticket.ticket })}`, location.href);
        url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
        socket = new WebSocket(url.href);
        socket.binaryType = "arraybuffer";
        let ended = false;
        socket.onmessage = (event) => {
          if (event.data instanceof ArrayBuffer) {
            term.write(new Uint8Array(event.data));
            return;
          }
          let frame: TerminalServerFrame;
          try { frame = JSON.parse(String(event.data)) as TerminalServerFrame; } catch { return; }
          if (frame.type === "ready") {
            setStatus({ kind: "open", folder: frame.folder });
            // The panel may have been resized while the shell started.
            send({ type: "resize", cols: term.cols, rows: term.rows });
          }
          else if (frame.type === "lease") {
            const { type: _type, ...next } = frame;
            setLease(next);
          }
          else if (frame.type === "end") {
            ended = true;
            setStatus({ kind: "ended", reason: frame.reason, ...(frame.exitCode !== undefined ? { exitCode: frame.exitCode } : {}) });
          }
        };
        socket.onclose = (event) => {
          if (disposed || ended) return;
          const refusal = CLOSE_REFUSAL[event.code];
          setStatus(refusal ? { kind: "refused", code: refusal } : { kind: "ended", reason: "closed" });
        };
      })
      .catch((error: unknown) => {
        if (!disposed) setStatus({ kind: "refused", code: refusalOf(error) });
      });

    return () => {
      disposed = true;
      abort.abort();
      // Closing the socket ends the shell and its process group on the server.
      socket?.close(1000);
      dataListener.dispose();
      resizeListener.dispose();
      selectionListener.dispose();
      resize.disconnect();
      skin.disconnect();
      term.dispose();
      terminal.current = null;
    };
  }, [bot.threadId, attempt]);

  const restart = useCallback(() => {
    setStatus({ kind: "connecting" });
    setHasSelection(false);
    setAttempt((n) => n + 1);
  }, []);

  const sendToChat = () => {
    const selection = terminal.current?.getSelection() ?? "";
    if (!selection.trim()) return;
    appendComposerDraft(`bot:${bot.id}:${bot.threadId}`, terminalExcerpt(selection));
    terminal.current?.clearSelection();
  };

  const live = status.kind === "open";
  return (
    <div data-terminal-tab className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-hairline/40 px-3 py-1.5">
        <span
          aria-hidden
          className={cn("size-1.5 shrink-0 rounded-full", live ? "bg-success" : status.kind === "connecting" ? "bg-ink-tertiary" : "bg-hairline")}
        />
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-secondary" title={live ? status.folder : undefined} data-terminal-folder>
          {live ? status.folder : status.kind === "connecting" ? t("terminal.connecting") : t("terminal.notRunning")}
        </span>
        <button
          type="button"
          onClick={sendToChat}
          disabled={!hasSelection}
          title={t("terminal.sendToChatHint")}
          className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:pointer-events-none disabled:opacity-40"
          data-terminal-send
        >
          <MessageSquarePlus size={14} aria-hidden />
          {t("terminal.sendToChat")}
        </button>
      </div>
      <LeaseBar lease={lease} pending={leasePending} onTakeOver={() => void changeLease(terminalRoutes.takeOver)} onHandBack={() => void changeLease(terminalRoutes.handBack)} />
      {leaseError && <p role="alert" className="shrink-0 border-b border-hairline/40 px-3 py-1.5 text-[12px] text-danger">{t("terminal.lease.failed")}</p>}
      <WaitingRows threadId={bot.threadId} />
      <BotCommands entries={history} renderFailure={showFix} />
      {(status.kind === "ended" || status.kind === "refused") && (
        <div role="status" className="flex shrink-0 items-start gap-2 border-b border-hairline/40 bg-panel px-3 py-2 text-[12.5px] text-ink-secondary" data-terminal-status={status.kind === "ended" ? status.reason : status.code}>
          <p className="min-w-0 flex-1">
            {status.kind === "ended"
              ? t(END_TEXT[status.reason], { code: status.exitCode ?? 0 })
              : t(REFUSAL_TEXT[status.code])}
          </p>
          {(status.kind === "ended" || status.code === "too_many" || status.code === "failed") && (
            <button type="button" onClick={restart} className="flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 font-medium text-accent-text hover:bg-raised">
              <RotateCcw size={13} aria-hidden />
              {t("terminal.restart")}
            </button>
          )}
        </div>
      )}
      <div
        ref={host}
        aria-label={t("terminal.aria", { name: bot.name })}
        className="min-h-0 flex-1 overflow-hidden bg-inset px-2 py-1.5"
        data-terminal-screen
      />
    </div>
  );
}
