// The right panel's Terminal tab (K4, UI-41): an interactive shell in the
// chat's project folder, for the owner at this computer. In a workspace
// (SV-05) it shows the writer lease (read-only while a run holds it, Take
// over and Hand back), commands waiting for the owner, and the commands the
// bots ran there with their exit codes (../terminal/TerminalRows.tsx). The
// server decides everything that matters (who may open it, which folder,
// which shell, what environment); the chat's shell (./terminal-shell.ts)
// asks for a single-use ticket, opens the socket with it and draws what the
// shell prints, and this tab shows it. Server side: server/routes/terminal.ts.
//
// The shell lives as long as its chat stays open (src/lib/terminal-shells.ts):
// another tab, the panel closed or "Show the fix" opening Changes only take
// this view away, and coming back shows the same shell. It ends when the
// chat closes, the window goes, or on the server's idle and limit rules.
// Nothing it prints goes into a message
// unless the owner selects it and presses "Send to chat", which adds the
// selection to the message box as a draft they can still edit or delete.
import type { Terminal } from "@xterm/xterm";
import { MessageSquarePlus, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  terminalRoutes,
  type TerminalEndReason,
  type TerminalHistoryEntry,
  type TerminalLease,
  type TerminalRefusal,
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
import { terminalExcerpt } from "@/lib/terminal";
import { endShell } from "@/lib/terminal-shells";
import { shellFor, themeFrom, type ShellStatus } from "./terminal-shell";
import type { LocaleKey } from "@/locales";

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

/** How many of the thread's bot commands have finished: the history is read
 * again when it grows. */
function finishedCommands(events: ReturnType<typeof useThreadToolEvents>): number {
  return (events ?? []).filter((event) => event.type === "command" && event.status !== "running").length;
}

export function TerminalTab({ bot }: { bot: Bot }) {
  const host = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<ShellStatus>({ kind: "connecting" });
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
    // The chat's shell outlives this tab (src/lib/terminal-shells.ts): the
    // tab shows its screen and lets go of it when it goes.
    const shell = shellFor(bot.threadId, element);
    terminal.current = shell.term;
    setStatus(shell.status);
    const offStatus = shell.onStatus(setStatus);
    const offLease = shell.onLease(setLease);
    setHasSelection(shell.term.hasSelection());
    const selectionListener = shell.term.onSelectionChange(() => setHasSelection(shell.term.hasSelection()));
    const resize = new ResizeObserver(() => shell.fitNow());
    resize.observe(element);
    // A skin change re-colours the terminal.
    const skin = new MutationObserver(() => { shell.term.options.theme = themeFrom(element); });
    skin.observe(document.documentElement, { attributes: true });
    return () => {
      offStatus();
      offLease();
      selectionListener.dispose();
      resize.disconnect();
      skin.disconnect();
      shell.detach();
      terminal.current = null;
    };
  }, [bot.threadId, attempt]);

  const restart = useCallback(() => {
    endShell(bot.threadId);
    setStatus({ kind: "connecting" });
    setHasSelection(false);
    setAttempt((n) => n + 1);
  }, [bot.threadId]);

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
