import { t } from "@/lib/i18n";
import { monthName } from "@/lib/schedule-label";
import type { LocaleKey } from "@/locales";
import { cronEditorValue, isCronChoice } from "./cron-editor";
import { Check, Days, Field, fieldClass } from "./form-parts";
import { inAWeek, REPEATS, type Repeat, type WhenDraft } from "./when-draft";

const REPEAT_NAMES: Record<Repeat, LocaleKey> = {
  once: "routines.when.once", daily: "routines.when.daily", weekdays: "routines.when.weekdays", days: "routines.when.someDays",
  interval: "routines.when.interval", monthly: "routines.when.monthly", yearly: "routines.when.yearly", cron: "routines.when.cron",
};
const ZONES = ["UTC", ...(typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : [])];

export function WhenFields({ value, repeats = REPEATS, onChange }: { value: WhenDraft; repeats?: readonly Repeat[]; onChange: (next: WhenDraft) => void }) {
  const set = (patch: Partial<WhenDraft>) => onChange({ ...value, ...patch });
  const setCron = (patch: Partial<WhenDraft["cron"]>) => set({ cron: { ...value.cron, ...patch } });
  const choose = (repeat: Repeat) => {
    // The expression starts with what was chosen in words.
    const words = repeat === "cron" && isCronChoice(value.repeat) ? cronEditorValue(value.repeat, value.cron, Date.now()).schedule : null;
    set({ repeat, ...(words ? { cron: { ...value.cron, expression: words.expression } } : {}) });
  };
  const { repeat, between } = value;
  return <div className="space-y-3">
    <div className="flex flex-wrap items-end gap-3">
      <Field label={t("routines.when.repeat")}>
        <select aria-label={t("routines.when.repeat")} value={repeat} onChange={(event) => choose(event.target.value as Repeat)} className={fieldClass}>
          {repeats.map((id) => <option key={id} value={id}>{t(REPEAT_NAMES[id])}</option>)}
        </select>
      </Field>
      {repeat === "once" && <Field label={t("routines.when.date")}><input type="date" value={value.date} onChange={(event) => set({ date: event.target.value })} className={fieldClass} /></Field>}
      {["once", "daily", "weekdays", "days"].includes(repeat) && <Field label={t("routines.when.time")}><input type="time" value={value.time} onChange={(event) => set({ time: event.target.value })} className={fieldClass} /></Field>}
      {repeat === "interval" && <Field label={t("routines.when.minutes")}><input type="number" min={5} max={1_440} step={1} value={value.every || ""} onChange={(event) => set({ every: Number(event.target.value) })} className={`${fieldClass} w-28 tabular-nums`} /></Field>}
      {repeat === "yearly" && <Field label={t("routines.when.month")}><select value={value.cron.month} onChange={(event) => setCron({ month: event.target.value })} className={fieldClass}>{Array.from({ length: 12 }, (_, index) => <option key={index} value={String(index + 1)}>{monthName(index + 1)}</option>)}</select></Field>}
      {(repeat === "monthly" || repeat === "yearly") && <>
        <Field label={t("routines.when.dayOfMonth")}><select value={value.cron.day} onChange={(event) => setCron({ day: event.target.value })} className={fieldClass}>{Array.from({ length: 31 }, (_, index) => <option key={index} value={String(index + 1)}>{index + 1}</option>)}<option value="L">{t("routines.when.lastDay")}</option></select></Field>
        <Field label={t("routines.when.time")}><input type="time" value={value.cron.time} onChange={(event) => setCron({ time: event.target.value })} className={fieldClass} /></Field>
      </>}
    </div>
    {repeat === "days" && <Days label={t("routines.when.days")} value={value.days} onChange={(days) => set({ days })} />}
    {(repeat === "monthly" || repeat === "yearly") && Number(value.cron.day) > 28 && <p className="text-[11.5px] text-ink-secondary">{t("routines.when.shortMonths")}</p>}
    {repeat === "cron" && <Field label={t("routines.when.cron")}>
      <input value={value.cron.expression} onChange={(event) => setCron({ expression: event.target.value })} placeholder="0 9 1 * *" spellCheck={false} autoComplete="off" className={`${fieldClass} font-mono`} />
      <span className="leading-relaxed">{t("routines.when.cronHelp")}</span>
    </Field>}
    {isCronChoice(repeat) && <Field label={t("routines.when.zone")}>
      <input list="routine-time-zones" value={value.cron.timeZone} onChange={(event) => setCron({ timeZone: event.target.value })} spellCheck={false} autoComplete="off" className={fieldClass} />
      <datalist id="routine-time-zones">{ZONES.map((zone) => <option key={zone} value={zone} />)}</datalist>
    </Field>}
    {repeat === "interval" && <>
      <Days label={t("routines.when.days")} value={value.intervalDays} onChange={(intervalDays) => set({ intervalDays })} />
      <div className="flex flex-wrap items-center gap-3">
        <Check label={t("routines.when.between")} checked={between !== null} onChange={(on) => set({ between: on ? { start: "09:00", end: "17:00" } : null })} />
        {between && <span className="flex items-center gap-2 text-[12.5px] text-ink-secondary">
          <input type="time" aria-label={t("routines.when.from")} value={between.start} onChange={(event) => set({ between: { ...between, start: event.target.value } })} className={fieldClass} />–
          <input type="time" aria-label={t("routines.when.to")} value={between.end} onChange={(event) => set({ between: { ...between, end: event.target.value } })} className={fieldClass} />
        </span>}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Check label={t("routines.when.ends")} checked={value.lastDay !== null} onChange={(on) => set({ lastDay: on ? inAWeek(Date.now()) : null })} />
        {value.lastDay !== null && <input type="date" aria-label={t("routines.when.endDate")} value={value.lastDay} onChange={(event) => set({ lastDay: event.target.value })} className={fieldClass} />}
      </div>
    </>}
  </div>;
}
