import { useId } from "react";
import { t } from "@/lib/i18n";
import type { Bot } from "@/state/store";
import { fieldClass } from "./form-parts";

/** A destination is just an existing conversation, not another execution mode.
 * Null is the bot's main one. */
export function ResultsDestination({ bot, value, onChange }: {
  bot?: Bot;
  value: string | null;
  onChange: (threadId: string | null) => void;
}) {
  const id = useId();
  const tasks = (bot?.tasks ?? []).filter((task) => !task.routineRunId);
  const selectedMissing = value !== null && !tasks.some((task) => task.threadId === value);
  const groups = [...(bot?.projects ?? []), { id: "", name: t("folder.none") }];
  return <div className="min-w-0 space-y-1.5">
    <label htmlFor={id} className="block text-[12px] text-ink-secondary">{t("routines.then.where")}</label>
    <select id={id} aria-describedby={`${id}-help`} disabled={!bot} value={value ?? ""} onChange={(event) => onChange(event.target.value || null)} className={`${fieldClass} w-full disabled:opacity-50`}>
      <option value="">{t("routines.then.mainOption")}</option>
      {selectedMissing && <option value={value} disabled>{t("routines.then.gone")}</option>}
      {groups.map((group) => {
        const members = tasks.filter((task) => group.id ? task.projectId === group.id : !bot?.projects?.some((project) => project.id === task.projectId));
        return members.length ? <optgroup key={group.id} label={group.name}>
          {members.map((task) => <option key={task.threadId} value={task.threadId}>{task.title}</option>)}
        </optgroup> : null;
      })}
    </select>
    <p id={`${id}-help`} className="text-[11.5px] leading-relaxed text-ink-secondary">{t("routines.then.whereHelp")}</p>
  </div>;
}
