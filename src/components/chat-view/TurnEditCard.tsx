// The Ask-mode edit card (UI-14, ui-plan 3.1): a turn that asks to change
// several files reads as one card. Each file has View, Apply and Skip; the
// footer applies or skips every edit of the turn the card shows, and nothing
// the turn asks after the click (SV-06 answers exactly the named cards).
import { useState } from "react";
import { FilePen } from "lucide-react";
import { useStoreActions } from "@/state/app-store";
import type { Bot, Message } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { editTarget, type TurnEdits } from "@/lib/turn-edits";
import { approvalDecision, pendingApprovals } from "../PendingApproval";

const PILL = "min-h-8 rounded-full px-3 py-1 text-[12.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-50";

function EditRow({ message, threadId, name, busy }: { message: Message; threadId: string; name: string; busy: boolean }) {
  const { dispatch } = useStoreActions();
  const [open, setOpen] = useState(false);
  const pending = pendingApprovals([message])[0];
  const file = editTarget(message);
  if (!pending) return null;
  const answer = (behavior: "allow" | "deny") => dispatch(approvalDecision(pending, threadId, undefined, behavior));
  return (
    <li className="flex flex-col gap-1.5 py-2" data-turn-edit={pending.requestId}>
      <div className="flex flex-wrap items-center gap-2">
        <FilePen size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />
        <span className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-ink" title={file}>{file}</span>
        <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)} className={cn(PILL, "text-ink-secondary hover:bg-control hover:text-ink")}>
          {open ? t("turnEdits.hide") : t("turnEdits.view")}
        </button>
        <button type="button" disabled={busy} onClick={() => answer("deny")} data-turn-edit-skip className={cn(PILL, "border border-hairline/50 text-ink hover:bg-control")}>
          {t("turnEdits.skip")}
        </button>
        <button type="button" disabled={busy} onClick={() => answer("allow")} data-turn-edit-apply className={cn(PILL, "bg-accent font-medium text-white hover:brightness-110")}>
          {t("turnEdits.apply")}
        </button>
      </div>
      {open && (
        <pre
          tabIndex={0}
          aria-label={t("turnEdits.aria.change", { name, file })}
          className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset px-3 py-2 font-mono text-[12px] leading-relaxed text-ink"
        >
          {message.card?.subtitle}
        </pre>
      )}
    </li>
  );
}

export function TurnEditCard({ group, threadId, bot }: { group: TurnEdits; threadId: string; bot: Pick<Bot, "name"> }) {
  const { dispatch } = useStoreActions();
  // After Apply all or Skip all, the cards settle as the engine takes each
  // answer; until then the buttons stay off so one click is one answer.
  const [answering, setAnswering] = useState<string | null>(null);
  const ids = group.cards.flatMap((card) => (card.card?.requestId ? [card.card.requestId] : []));
  const busy = answering === ids.join(",");
  const answerAll = (behavior: "allow" | "deny") => {
    setAnswering(ids.join(","));
    dispatch({ type: "answerTurn", threadId, turnId: group.turnId, behavior, requestIds: ids });
  };
  return (
    <div className="w-full max-w-[840px] rounded-2xl border border-accent/40 bg-card p-4" data-turn-edits={group.turnId} data-tour="approval">
      <div className="text-[15px] font-semibold text-ink">{t("turnEdits.title", { name: bot.name, count: String(ids.length) })}</div>
      <p className="mt-0.5 text-[13px] text-ink-secondary">{t("turnEdits.why")}</p>
      <ul className="mt-2 divide-y divide-hairline/30">
        {group.cards.map((card) => <EditRow key={card.id} message={card} threadId={threadId} name={bot.name} busy={busy} />)}
      </ul>
      <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-hairline/30 pt-3">
        <span className="me-auto text-[12px] text-ink-tertiary">{t("turnEdits.hint")}</span>
        <button type="button" disabled={busy} onClick={() => answerAll("deny")} data-turn-edits-skip-all className={cn(PILL, "border border-danger/40 text-danger hover:bg-danger/10")}>
          {t("turnEdits.skipAll")}
        </button>
        <button type="button" disabled={busy} onClick={() => answerAll("allow")} data-turn-edits-apply-all className={cn(PILL, "bg-accent font-medium text-white hover:brightness-110")}>
          {t("turnEdits.applyAll")}
        </button>
      </div>
    </div>
  );
}
