// What counts as one level of difficulty, in one line. It is the text a bot
// reads when it hands out work and judges how hard the work is, so it stands
// in quotes, and the owner can put it in their own words here or take
// Hattera's again. The words come from the server (`levelText`); none are
// written here.
import { useState } from "react";
import { t } from "@/lib/i18n";
import { LEVEL_TEXT_MAX } from "../../../shared/routing";

export function LevelText({ level, text, note, editing, busy, onSave, onClose }: {
  /** The level's name, for the controls. */
  level: string;
  text: string;
  /** What Hattera itself does with the level. */
  note: string | null;
  editing: boolean;
  busy: boolean;
  /** Empty takes Hattera's words again. True when it was saved. */
  onSave: (text: string) => Promise<boolean>;
  onClose: () => void;
}) {
  if (editing) return <LevelForm level={level} text={text} busy={busy} onSave={onSave} onClose={onClose} />;
  return (
    <p className="text-[12px] leading-relaxed text-ink-secondary [overflow-wrap:anywhere]">
      <span data-level-text>{t("settings.routing.models.level.quoted", { text })}</span>{note && <span data-level-note> {note}</span>}
    </p>
  );
}

function LevelForm({ level, text, busy, onSave, onClose }: Pick<Parameters<typeof LevelText>[0], "level" | "text" | "busy" | "onSave" | "onClose">) {
  const [draft, setDraft] = useState(text);
  const save = async (next: string) => {
    if (next === text || await onSave(next)) onClose();
  };
  return (
    <form data-level-form className="mt-1 space-y-1.5" onSubmit={(event) => { event.preventDefault(); if (draft.trim()) void save(draft.trim()); }}>
      <textarea autoFocus rows={2} value={draft} disabled={busy} maxLength={LEVEL_TEXT_MAX} aria-label={t("settings.routing.models.level.label", { level })}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); onClose(); } }}
        className="w-full rounded-lg border border-hairline/40 bg-card px-2 py-1.5 text-[12px] leading-relaxed text-ink focus:border-accent" />
      <div className="flex flex-wrap items-center gap-1.5">
        <button type="submit" disabled={busy || !draft.trim()} className="ui-button ui-button-sm">{t("common.save")}</button>
        <button type="button" disabled={busy} onClick={onClose} className="ui-button ui-button-sm">{t("common.cancel")}</button>
        <button type="button" disabled={busy} onClick={() => void save("")} className="ui-button ui-button-sm">{t("settings.routing.models.level.takeBack")}</button>
      </div>
    </form>
  );
}
