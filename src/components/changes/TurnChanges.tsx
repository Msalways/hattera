// Changes in this turn (UI-15, ui-plan 3.1): one summary row under a turn
// that changed files in the project folder. "+12 -4, Review all, Undo all";
// once nothing of the turn is kept, "No changes kept in this turn, Redo all".
// Review all opens the right panel's Changes tab in Code mode; in Personal,
// where that tab is hidden, it opens the turn's files right here, each with
// View, Undo or Redo. Undo and Redo go through the same checked routes as the
// Changes tab, and a refusal is said in words.
import { useState } from "react";
import { FileDiff as FileDiffIcon, FilePen, RotateCcw, RotateCw } from "lucide-react";
import type { ChangesTurn } from "../../../shared/api/changes";
import type { WorkMode } from "../../../shared/shows-in";
import { useStoreActions } from "@/state/app-store";
import { restoreTurn, type RestoreDirection } from "@/state/changes";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { FileDiff } from "../right-panel/ChangesTab";

/** The footer rows of a turn (Changes in this turn, Commands) share one pill. */
export const TURN_PILL = "flex min-h-7 items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-accent disabled:cursor-not-allowed disabled:opacity-50";

function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="shrink-0 font-mono text-[11.5px] tabular-nums">
      <span className="text-success">+{added}</span> <span className="text-danger">-{removed}</span>
    </span>
  );
}

export function TurnChanges({ turn, botId, threadId, mode, reload }: {
  turn: ChangesTurn;
  botId: string;
  threadId: string;
  mode: WorkMode;
  reload: () => void;
}) {
  const { dispatch } = useStoreActions();
  const [reviewing, setReviewing] = useState(false);
  const [viewing, setViewing] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "problem"; text: string } | null>(null);
  const undone = new Set(turn.undone);
  const kept = turn.files.filter((file) => !undone.has(file.path));
  const added = kept.reduce((sum, file) => sum + file.added, 0);
  const removed = kept.reduce((sum, file) => sum + file.removed, 0);

  const restore = async (direction: RestoreDirection, path?: string) => {
    setPending(true);
    setNotice(await restoreTurn(threadId, turn.turnId, direction, path));
    setPending(false);
    reload();
  };
  const reviewAll = () => {
    if (mode === "code") dispatch({ type: "togglePanel", open: true, tab: "changes" });
    else setReviewing((open) => !open);
  };

  return (
    <section
      aria-label={t("turnChanges.aria")}
      data-turn-changes={turn.turnId}
      data-kept={kept.length}
      className="w-full max-w-[840px] text-[13px]"
    >
      <div className="flex min-h-8 flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-2 py-1 text-ink-secondary">
        <FileDiffIcon size={14} aria-hidden="true" className="shrink-0 opacity-70" />
        {kept.length ? (
          <>
            <span>{t("turnChanges.kept")}</span>
            <Counts added={added} removed={removed} />
          </>
        ) : (
          <span>{t("turnChanges.none")}</span>
        )}
        <span className="flex flex-wrap items-center gap-1">
          <button type="button" aria-expanded={mode === "code" ? undefined : reviewing} onClick={reviewAll} data-turn-review-all className={TURN_PILL}>
            {reviewing && mode !== "code" ? t("turnChanges.hideReview") : t("turnChanges.reviewAll")}
          </button>
          {kept.length > 0 && (
            <button type="button" disabled={pending} onClick={() => void restore("undo")} data-turn-undo-all className={TURN_PILL}>
              <RotateCcw size={12} aria-hidden="true" />
              {t("turnChanges.undoAll")}
            </button>
          )}
          {undone.size > 0 && (
            <button type="button" disabled={pending} onClick={() => void restore("redo")} data-turn-redo-all className={TURN_PILL}>
              <RotateCw size={12} aria-hidden="true" />
              {t("turnChanges.redoAll")}
            </button>
          )}
        </span>
      </div>
      {notice && (
        <p role={notice.tone === "ok" ? "status" : "alert"} className={cn("mx-2 rounded-lg px-3 py-1.5 text-[12px]", notice.tone === "ok" ? "text-ink-secondary" : "bg-warning/10 text-ink")}>
          {notice.text}
        </p>
      )}
      {reviewing && mode !== "code" && (
        <ul aria-label={t("turnChanges.listAria")} className="mx-2 mt-1 flex flex-col rounded-xl bg-card p-2" data-turn-review-list>
          {turn.files.map((file) => {
            const isUndone = undone.has(file.path);
            const open = viewing === file.path;
            return (
              <li key={file.path} className="flex flex-col gap-1 py-1" data-turn-file={file.path}>
                <div className="flex min-w-0 items-center gap-2 px-1">
                  <FilePen size={14} aria-hidden="true" className="shrink-0 text-ink-secondary" />
                  <span className={cn("min-w-0 flex-1 truncate font-mono text-[12px]", isUndone ? "text-ink-tertiary line-through" : "text-ink")} title={file.path}>{file.path}</span>
                  {isUndone && <span className="shrink-0 text-[11px] text-ink-tertiary">{t("changes.undoneMark")}</span>}
                  {file.binary ? <span className="shrink-0 text-[11px] text-ink-tertiary">{t("changes.binaryShort")}</span> : <Counts added={file.added} removed={file.removed} />}
                  <button type="button" aria-expanded={open} onClick={() => setViewing(open ? null : file.path)} className={TURN_PILL}>
                    {open ? t("turnChanges.hideFile") : t("turnChanges.view")}
                  </button>
                  {file.undoable && (isUndone ? (
                    <button type="button" disabled={pending} onClick={() => void restore("redo", file.path)} data-turn-file-redo className={TURN_PILL}>{t("turnChanges.redo")}</button>
                  ) : (
                    <button type="button" disabled={pending} onClick={() => void restore("undo", file.path)} data-turn-file-undo className={TURN_PILL}>{t("turnChanges.undo")}</button>
                  ))}
                </div>
                {open && <div className="px-1"><FileDiff botId={botId} threadId={threadId} turnId={turn.turnId} file={file} /></div>}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
