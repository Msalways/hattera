// The Ask-mode edit card (UI-14, ui-plan 3.1): a turn that asks to change
// several files reads as one card. Each file has View, Apply and Skip; the
// footer applies or skips every edit of the turn the card shows, and nothing
// the turn asks after the click (SV-06 answers exactly the named cards).
// On a phone (ui-plan 3.11) the card is compact: one line naming the files,
// Apply all in this turn and Skip all, and the per-file rows behind View.
// The same card serves a bot's chat and a room's (UI-32).
import { useState } from "react";
import { FilePen } from "lucide-react";
import { useStoreActions } from "@/state/app-store";
import type { Bot, Message } from "@/state/store";
import { cn } from "@/lib/cn";
import { PHONE_SCREEN, useMediaQuery } from "@/lib/use-media-query";
import { t } from "@/lib/i18n";
import { editTarget, type TurnEdits } from "@/lib/turn-edits";
import { approvalDecision, pendingApprovals } from "../PendingApproval";

// Buttons reach a 44px touch height on a phone (plan 3.11).
const PILL = "min-h-8 max-md:min-h-11 rounded-full px-3 py-1 text-[12.5px] transition-colors disabled:cursor-not-allowed disabled:opacity-50";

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

/** The files of a compact card's line: the first few, then how many more. */
const COMPACT_FILES = 3;
function compactFiles(cards: readonly Message[]): string {
  const names = cards.map((card) => editTarget(card).split("/").at(-1) ?? "");
  const shown = names.slice(0, COMPACT_FILES).join(", ");
  return names.length > COMPACT_FILES ? t("turnEdits.compactMore", { files: shown, count: String(names.length - COMPACT_FILES) }) : shown;
}

export function TurnEditCard({ group, threadId, bot }: { group: TurnEdits; threadId: string; bot: Pick<Bot, "name"> }) {
  const { dispatch } = useStoreActions();
  const phone = useMediaQuery(PHONE_SCREEN, false);
  const [rowsOpen, setRowsOpen] = useState(false);
  // After Apply all or Skip all, the cards settle as the engine takes each
  // answer; until then the buttons stay off so one click is one answer.
  const [answering, setAnswering] = useState<string | null>(null);
  const ids = group.cards.flatMap((card) => (card.card?.requestId ? [card.card.requestId] : []));
  const busy = answering === ids.join(",");
  const answerAll = (behavior: "allow" | "deny") => {
    setAnswering(ids.join(","));
    dispatch({ type: "answerTurn", threadId, turnId: group.turnId, behavior, requestIds: ids });
  };
  const rows = (
    <ul className="mt-2 divide-y divide-hairline/30">
      {group.cards.map((card) => <EditRow key={card.id} message={card} threadId={threadId} name={bot.name} busy={busy} />)}
    </ul>
  );
  return (
    <div className={cn("w-full max-w-[840px] rounded-2xl border border-accent/40 bg-card", phone ? "p-3" : "p-4")}
      data-turn-edits={group.turnId} data-turn-edits-compact={phone ? "" : undefined} data-tour="approval">
      {phone ? (
        <>
          <p className="text-[13.5px] text-ink">
            <span className="font-semibold">{t("turnEdits.compactTitle", { name: bot.name, count: String(ids.length) })}</span>{" "}
            <span data-turn-edits-files="" className="font-mono text-[12.5px] text-ink-secondary">{compactFiles(group.cards)}</span>
          </p>
          {rowsOpen && rows}
        </>
      ) : (
        <>
          <div className="text-[15px] font-semibold text-ink">{t("turnEdits.title", { name: bot.name, count: String(ids.length) })}</div>
          <p className="mt-0.5 text-[13px] text-ink-secondary">{t("turnEdits.why")}</p>
          {rows}
        </>
      )}
      <div className={cn("flex flex-wrap items-center justify-end gap-2 border-t border-hairline/30", phone ? "mt-2 pt-2" : "mt-3 pt-3")}>
        {phone ? (
          <button type="button" aria-expanded={rowsOpen} onClick={() => setRowsOpen((value) => !value)} data-turn-edits-view
            className={cn(PILL, "me-auto text-ink-secondary hover:bg-control hover:text-ink")}>
            {rowsOpen ? t("turnEdits.hide") : t("turnEdits.view")}
          </button>
        ) : (
          <span className="me-auto text-[12px] text-ink-tertiary">{t("turnEdits.hint")}</span>
        )}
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
