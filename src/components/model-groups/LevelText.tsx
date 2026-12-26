// What counts as one level of difficulty, in one line. It is the text the
// model that hands out work reads when it decides how hard the work is, so
// the owner can put it in their own words here, and take Hattera's again. The
// words come from the server (`levelText`); none are written here.
import { useState } from "react";
import { t } from "@/lib/i18n";
import { LEVEL_TEXT_MAX } from "../../../shared/routing";

export function LevelText({ level, text, note, busy, onSave, onEmpty }: {
  /** The level's name, for the controls. */
  level: string;
  text: string;
  /** What Hattera itself does with the level. */
  note: string | null;
  busy: boolean;
  /** Empty takes Hattera's words again. True when it was saved. */
  onSave: (text: string) => Promise<boolean>;
  /** Take every model out of the level. */
  onEmpty: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const save = async (next: string) => {
    if (next === text || await onSave(next)) setDraft(null);
  };
  if (draft === null) {
    return (
      <p className="mt-0.5 text-[12px] leading-relaxed text-ink-secondary">
        <span data-level-text className="[overflow-wrap:anywhere]">{text}</span>{note && <span data-level-note> · {note}</span>}{" "}
        <button type="button" onClick={() => setDraft(text)} aria-label={t("settings.routing.models.level.editAria", { level })}
          className="rounded-sm underline decoration-dotted underline-offset-2 hover:text-ink">{t("settings.routing.models.level.edit")}</button>{" "}
        <button type="button" onClick={onEmpty} aria-label={t("settings.routing.models.level.emptyAria", { level })}
          className="rounded-sm underline decoration-dotted underline-offset-2 hover:text-ink">{t("settings.routing.models.level.empty")}</button>
      </p>
    );
  }
  return (
    <form data-level-form className="mt-1 space-y-1.5" onSubmit={(event) => { event.preventDefault(); if (draft.trim()) void save(draft.trim()); }}>
      <textarea autoFocus rows={2} value={draft} disabled={busy} maxLength={LEVEL_TEXT_MAX} aria-label={t("settings.routing.models.level.label", { level })}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); setDraft(null); } }}
        className="w-full rounded-lg border border-hairline/40 bg-card px-2 py-1.5 text-[12px] leading-relaxed text-ink focus:border-accent" />
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="submit" disabled={busy || !draft.trim()} className="ui-button ui-button-sm">{t("common.save")}</button>
        <button type="button" disabled={busy} onClick={() => setDraft(null)} className="ui-button ui-button-sm">{t("common.cancel")}</button>
        <button type="button" disabled={busy} onClick={() => void save("")} className="ui-button ui-button-sm">{t("settings.routing.models.level.takeBack")}</button>
      </div>
    </form>
  );
}
