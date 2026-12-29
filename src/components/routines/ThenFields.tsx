import { ResultsDestination } from "@/components/routines/ResultsDestination";
import { t } from "@/lib/i18n";
import { durationLabel } from "@/lib/schedule-label";
import type { Bot } from "@/state/store";
import { START_LIMITS } from "../../../shared/routine-starts";
import { holdsOutside } from "../../../shared/routine-version";
import { Check, Field, fieldClass } from "./form-parts";
import type { RoutineDraft } from "./routine-draft";

const LIMITS = [15, 30, 45, 60, 90, 120, 180, 240];

export function ThenFields({ draft, bot, onChange }: { draft: RoutineDraft; bot?: Bot; onChange: (patch: Partial<RoutineDraft>) => void }) {
  const repeats = draft.timed && draft.when.repeat !== "once", fromApp = draft.starts.length > 0, outside = holdsOutside(draft), plain = draft.groupId === null && !outside;
  const limit = (key: "perHour" | "perDay", label: string) => <Field label={label}><input type="number" min={1} max={START_LIMITS.max} step={1} aria-label={label} placeholder={String(START_LIMITS[key])} value={draft[key] ?? ""}
    onChange={(event) => onChange({ [key]: event.target.value === "" ? null : Number(event.target.value) })} className={`${fieldClass} w-28 tabular-nums`} /></Field>;
  // One set by a bot can lie between those offered here.
  const limits = draft.timeoutMinutes && !LIMITS.includes(draft.timeoutMinutes) ? [...LIMITS, draft.timeoutMinutes].sort((a, b) => a - b) : LIMITS;
  return <div className="space-y-4">
    {outside && <p className="text-[12.5px] leading-relaxed text-ink-secondary">{t("routines.then.ownHelp")}</p>}
    {fromApp && <div className="space-y-1.5"><div className="flex flex-wrap items-end gap-3">{limit("perHour", t("routines.then.mostAnHour"))}{limit("perDay", t("routines.then.mostADay"))}</div>
      <p className="text-[11.5px] leading-relaxed text-ink-secondary">{t("routines.then.mostHelp")}</p></div>}
    {plain && <ResultsDestination bot={bot} value={draft.resultsThreadId} onChange={(resultsThreadId) => onChange({ resultsThreadId })} />}
    {plain && repeats && <Check label={t("routines.then.remember")} help={t("routines.then.rememberHelp")} checked={draft.continuity} onChange={(continuity) => onChange({ continuity })} />}
    {repeats && <Check label={t("routines.then.queue")} help={t(draft.overlap === "queue" ? "routines.then.queueHelp" : "routines.then.skipHelp")} checked={draft.overlap === "queue"} onChange={(on) => onChange({ overlap: on ? "queue" : "skip" })} />}
    <Field label={t("routines.then.limitLabel")}>
      <select value={draft.timeoutMinutes ?? ""} onChange={(event) => onChange({ timeoutMinutes: event.target.value ? Number(event.target.value) : null })} className={`${fieldClass} self-start`}>
        <option value="">{t("routines.then.noLimit")}</option>
        {limits.map((minutes) => <option key={minutes} value={minutes}>{durationLabel(minutes)}</option>)}
      </select>
    </Field>
  </div>;
}
