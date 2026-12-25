// What the Terminal tab shows beside the owner's shell (UI-41, SV-05):
// - the writer lease of the workspace it runs in: while a run holds it the
//   shell is read-only, with Take over; once the owner holds it, Hand back;
// - commands waiting for the owner's answer in this chat, with Allow once and
//   Deny (the same answer as the card in the chat and the Needs you tray);
// - the commands the bots ran in this folder, each with who ran it, its exit
//   code and the last lines it printed. The owner's own commands are in the
//   shell itself and are not kept.
import { ChevronDown, ChevronRight, Hand, LockKeyhole } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { TerminalHistoryEntry, TerminalLease } from "../../../shared/api/terminal";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { useBots } from "@/state/resources";
import { useWaitingCommands } from "./waiting-commands";

const BUTTON = "flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[12px] font-medium text-accent-text hover:bg-raised disabled:opacity-50";

/** The lease line: nothing while the workspace is free. */
export function LeaseBar({ lease, pending, onTakeOver, onHandBack }: { lease: TerminalLease | null; pending: boolean; onTakeOver: () => void; onHandBack: () => void }) {
  if (!lease || lease.holder === "free") return null;
  const run = lease.holder === "run";
  // Hattera's merge job (C8): locked, with no Take over until it ends.
  const merge = lease.holder === "merge";
  return (
    <div role="status" className="flex shrink-0 items-center gap-2 border-b border-hairline/40 bg-panel px-3 py-2 text-[12.5px] text-ink-secondary" data-terminal-lease={lease.holder}>
      {run || merge ? <LockKeyhole size={14} aria-hidden className="shrink-0" /> : <Hand size={14} aria-hidden className="shrink-0" />}
      <p className="min-w-0 flex-1">{t(merge ? "terminal.lease.merge" : run ? "terminal.lease.run" : "terminal.lease.owner")}</p>
      {merge ? null : run ? (
        <button type="button" disabled={pending} onClick={onTakeOver} className={BUTTON} data-terminal-take-over>{t("terminal.lease.takeOver")}</button>
      ) : (
        <button type="button" disabled={pending} onClick={onHandBack} className={BUTTON} data-terminal-hand-back>{t("terminal.lease.handBack")}</button>
      )}
    </div>
  );
}

/** Commands waiting for the owner in this chat, answered here as in the chat. */
export function WaitingRows({ threadId }: { threadId: string }) {
  const { waiting, busy, error, decide } = useWaitingCommands(threadId);
  const bots = useBots();
  if (waiting.length === 0 && !error) return null;
  return (
    <div className="flex shrink-0 flex-col gap-2 border-b border-hairline/40 px-3 py-2" data-terminal-waiting>
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      {waiting.map((row) => {
        const name = bots.find((bot) => bot.id === row.botId)?.name;
        return (
          <div key={row.itemId} className="rounded-lg bg-raised/40 px-3 py-2" data-terminal-approval={row.requestId}>
            <div className="text-[12px] font-medium text-ink">{name ? t("terminal.waiting.wants", { name }) : t("terminal.waiting.title")}</div>
            {row.text && <pre className="mt-1 whitespace-pre-wrap break-words rounded bg-inset px-2 py-1.5 font-mono text-[12px] text-ink">{row.text}</pre>}
            {row.notOnce && <p className="mt-1.5 text-[12px] text-ink-secondary" data-terminal-not-once>{t("terminal.waiting.notOnce")}</p>}
            <div className="mt-2 flex gap-2">
              {!row.notOnce && <button type="button" data-terminal-allow disabled={busy.has(row.itemId)} onClick={() => decide(row, "allow")}
                className="rounded-md bg-accent px-3 py-1 text-[12px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-50">
                {t("needsYou.action.allow")}
              </button>}
              <button type="button" data-terminal-deny disabled={busy.has(row.itemId)} onClick={() => decide(row, "deny")}
                className="rounded-md px-3 py-1 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50">
                {t("needsYou.action.deny")}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** "exit 0", "exit 1", or "no exit code" for a command stopped without one. */
export const exitText = (entry: TerminalHistoryEntry) =>
  entry.exitCode === null ? t("terminal.history.noExit") : t("terminal.history.exit", { code: entry.exitCode });

/** The bots' commands in this folder, oldest first like a shell, folded to
 * one line (the newest) until opened. */
export function BotCommands({ entries, renderFailure }: { entries: readonly TerminalHistoryEntry[]; renderFailure?: (entry: TerminalHistoryEntry, line: string) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const bots = useBots();
  if (entries.length === 0) return null;
  const nameOf = (entry: TerminalHistoryEntry) => bots.find((bot) => bot.id === entry.by.botId)?.name ?? t("terminal.history.aBot");
  const last = entries.at(-1)!;
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <div className="flex shrink-0 flex-col border-b border-hairline/40" data-terminal-history>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} data-terminal-history-toggle
        className="flex min-w-0 items-center gap-1.5 px-3 py-1.5 text-left text-[12px] text-ink-secondary hover:bg-raised/60 hover:text-ink">
        <Chevron size={13} aria-hidden className="shrink-0" />
        <span className="shrink-0 font-medium">{t("terminal.history.title", { count: entries.length })}</span>
        {!open && (
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-tertiary">
            {t("terminal.history.last", { name: nameOf(last), command: last.command, exit: exitText(last) })}
          </span>
        )}
      </button>
      {open && (
        <ol className="max-h-[40vh] overflow-y-auto px-3 pb-2" aria-label={t("terminal.history.aria")}>
          {entries.map((entry, index) => (
            <li key={`${entry.at}:${index}`} className="mt-1.5 rounded-lg bg-inset px-2.5 py-1.5" data-terminal-entry={index}>
              <div className="flex items-start gap-2 text-[12px]">
                <span className="shrink-0 font-medium text-ink-secondary" data-terminal-entry-by>{nameOf(entry)}</span>
                <code className="min-w-0 flex-1 whitespace-pre-wrap break-words font-mono text-ink">$ {entry.command}</code>
                <span className={cn("shrink-0 tabular-nums text-[11px]", entry.exitCode === 0 ? "text-ink-secondary" : "text-danger")} data-terminal-entry-exit>{exitText(entry)}</span>
              </div>
              {entry.failureLines && entry.failureLines.length > 0 && (
                <ul className="mt-1 flex flex-col gap-0.5 text-[11.5px]" data-terminal-failures>
                  {entry.failureLines.map((line, lineIndex) => (
                    <li key={lineIndex} className="flex items-start gap-2 font-mono text-danger">
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{line}</span>
                      {renderFailure?.(entry, line)}
                    </li>
                  ))}
                </ul>
              )}
              {entry.tail && <pre className="mt-1 max-h-32 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11.5px] leading-snug text-ink-secondary">{entry.tail}</pre>}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
