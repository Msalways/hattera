// The Terminal on a phone (UI-61, plan 3.11): read-only output plus approval
// rows. No shell and no typing: a phone reaches no terminal route (UI-08).
// What it shows is what the chat already knows: the commands this thread's
// bots ran, from their structured tool events (SV-02), each with its exit
// code and the last lines it printed; and above them, any command waiting for
// the owner, with Allow once and Deny sending the same answer as its card in
// the thread and the Needs you tray (decideRequest through the request).
import { useMemo, useState } from "react";
import { SquareTerminal } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { useStoreActions } from "@/state/app-store";
import { useNeedsYou, useThreadToolEvents } from "@/state/resources";
import type { NeedsYouItem } from "../../../shared/api/needs-you";
import type { ToolEvent } from "../../../shared/tool-events";
import { mainAction } from "../needs-you/needs-you-items";

export type CommandEvent = Extract<ToolEvent, { type: "command" }>;

/** A command waiting for the owner in this thread. */
export interface WaitingCommand {
  itemId: string;
  threadId: string;
  requestId: string;
  text: string;
}

/** What the phone's Terminal shows for one thread: the approvals waiting in
 * it, oldest first, and the commands its bots ran, newest first. */
export function phoneTerminalRows(
  threadId: string,
  events: readonly ToolEvent[] | undefined,
  items: readonly NeedsYouItem[] | null,
): { waiting: WaitingCommand[]; commands: CommandEvent[] } {
  const waiting = (items ?? []).flatMap((item): WaitingCommand[] => {
    const action = mainAction(item);
    if (action.kind !== "decide" || action.threadId !== threadId) return [];
    return [{ itemId: item.id, threadId: action.threadId, requestId: action.requestId, text: item.text ?? "" }];
  }).reverse();
  const commands = (events ?? [])
    .filter((event): event is CommandEvent => event.type === "command")
    .sort((a, b) => b.startedAt - a.startedAt);
  return { waiting, commands };
}

function commandState(event: CommandEvent): { label: string; tone: "quiet" | "ok" | "failed" } {
  if (event.status === "running") return { label: t("phone.terminal.running"), tone: "quiet" };
  if (event.status === "stopped") return { label: t("phone.terminal.stopped"), tone: "quiet" };
  if (typeof event.exitCode === "number") return { label: t("phone.terminal.exit", { code: event.exitCode }), tone: event.exitCode === 0 ? "ok" : "failed" };
  return { label: event.status === "failed" ? t("phone.terminal.failed") : t("phone.terminal.done"), tone: event.status === "failed" ? "failed" : "ok" };
}

export function PhoneTerminal({ bot }: { bot: Bot }) {
  const { dispatch } = useStoreActions();
  const events = useThreadToolEvents(bot.threadId);
  const items = useNeedsYou();
  const { waiting, commands } = useMemo(() => phoneTerminalRows(bot.threadId, events, items), [bot.threadId, events, items]);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");

  const decide = (row: WaitingCommand, behavior: "allow" | "deny") => {
    setError("");
    setBusy((current) => new Set(current).add(row.itemId));
    dispatch({
      type: "decideRequest",
      threadId: row.threadId,
      requestId: row.requestId,
      behavior,
      message: behavior === "deny" ? "Denied by the user." : undefined,
      onError: (message) => {
        setBusy((current) => { const next = new Set(current); next.delete(row.itemId); return next; });
        setError(message);
      },
    });
  };

  return (
    <div data-phone-terminal className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 py-3">
      <div className="flex items-center gap-2 text-[12.5px] text-ink-secondary">
        <SquareTerminal size={15} aria-hidden className="shrink-0" />
        <span>{t("phone.terminal.readOnly")}</span>
      </div>
      {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      {waiting.length > 0 && (
        <ul aria-label={t("phone.terminal.waiting")} className="flex flex-col gap-2">
          {waiting.map((row) => (
            <li key={row.itemId} data-phone-terminal-approval={row.requestId} className="rounded-lg border border-hairline/50 bg-raised/40 px-3 py-2.5">
              <div className="text-[11.5px] font-medium text-accent-text">{t("phone.terminal.waiting")}</div>
              {row.text && <pre className="mt-1 whitespace-pre-wrap break-words rounded bg-inset px-2 py-1.5 font-mono text-[12px] text-ink">{row.text}</pre>}
              <div className="mt-2 flex gap-2">
                <button type="button" data-phone-terminal-allow="" disabled={busy.has(row.itemId)} onClick={() => decide(row, "allow")}
                  className="min-h-11 rounded-full bg-accent px-4 text-[13px] font-medium text-accent-ink hover:brightness-110 disabled:opacity-50">
                  {t("needsYou.action.allow")}
                </button>
                <button type="button" data-phone-terminal-deny="" disabled={busy.has(row.itemId)} onClick={() => decide(row, "deny")}
                  className="min-h-11 rounded-full border border-danger/40 px-4 text-[13px] text-danger hover:bg-danger/10 disabled:opacity-50">
                  {t("needsYou.action.deny")}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {commands.length === 0 && waiting.length === 0 ? (
        <p data-phone-terminal-empty className="py-6 text-center text-[12.5px] text-ink-secondary">{t("phone.terminal.empty")}</p>
      ) : (
        <ol className="flex flex-col gap-2">
          {commands.map((event) => {
            const state = commandState(event);
            return (
              <li key={event.id} data-phone-terminal-command={event.id} className="rounded-lg bg-inset px-3 py-2">
                <div className="flex items-start gap-2">
                  <code className="min-w-0 flex-1 whitespace-pre-wrap break-words font-mono text-[12px] text-ink">$ {event.command}</code>
                  <span className={cn("shrink-0 text-[11px] tabular-nums",
                    state.tone === "failed" ? "text-danger" : state.tone === "ok" ? "text-ink-secondary" : "text-ink-tertiary")}>
                    {state.label}
                  </span>
                </div>
                {event.tail && <pre className="mt-1.5 max-h-40 overflow-y-auto whitespace-pre-wrap break-words font-mono text-[11.5px] leading-snug text-ink-secondary">{event.tail}</pre>}
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
