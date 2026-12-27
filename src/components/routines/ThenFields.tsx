import { ResultsDestination } from "@/components/routines/ResultsDestination";
import { t } from "@/lib/i18n";
import { durationLabel } from "@/lib/schedule-label";
import type { Bot } from "@/state/store";
import { Check, Field, fieldClass } from "./form-parts";
import type { RoutineDraft } from "./routine-draft";

const LIMITS = [15, 30, 45, 60, 90, 120, 180, 240];

export function ThenFields({ draft, bot, onChange }: { draft: RoutineDraft; bot?: Bot; onChange: (patch: Partial<RoutineDraft>) => void }) {
  const repeats = draft.when.repeat !== "once";
  // One set by a bot can lie between those offered here.
  const limits = draft.timeoutMinutes && !LIMITS.includes(draft.timeoutMinutes) ? [...LIMITS, draft.timeoutMinutes].sort((a, b) => a - b) : LIMITS;
  return <div className="space-y-4">
    {draft.groupId === null && <ResultsDestination bot={bot} value={draft.resultsThreadId} onChange={(resultsThreadId) => onChange({ resultsThreadId })} />}
    {draft.groupId === null && repeats && <Check label={t("routines.then.remember")} help={t("routines.then.rememberHelp")} checked={draft.continuity} onChange={(continuity) => onChange({ continuity })} />}
    {repeats && <Check label={t("routines.then.queue")} help={t(draft.overlap === "queue" ? "routines.then.queueHelp" : "routines.then.skipHelp")} checked={draft.overlap === "queue"} onChange={(on) => onChange({ overlap: on ? "queue" : "skip" })} />}
    <Field label={t("routines.then.limitLabel")}>
      <select value={draft.timeoutMinutes ?? ""} onChange={(event) => onChange({ timeoutMinutes: event.target.value ? Number(event.target.value) : null })} className={`${fieldClass} self-start`}>
        <option value="">{t("routines.then.noLimit")}</option>
        {limits.map((minutes) => <option key={minutes} value={minutes}>{durationLabel(minutes)}</option>)}
      </select>
    </Field>
  </div>;
}
