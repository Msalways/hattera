// The Only if line: a field, how to compare it, and the values, which can be
// ticked from what really happened in the app.
import { useState } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { COMPARISON_NAMES, compareName, startWords, valueWords } from "@/lib/routine-words";
import { COMPARISONS, MAX_CONDITIONS, MAX_CONDITION_VALUES, needsValues, type Comparison, type ConditionValue, type RoutineCondition } from "../../../shared/routine-conditions";
import type { OfferedField, OfferedStart } from "../../../shared/routine-starts";
import { startKey } from "../../../shared/routine-version";
import { Field, fieldClass } from "./form-parts";
import type { RoutineDraft } from "./routine-draft";
import { offerOf, type Lately } from "./use-app-starts";

const MOST_OFFERED = 8, LONGEST_OFFERED = 80;

/** What a condition can be about: a field of its start, or one that all have. */
export function fieldsFor(draft: Pick<RoutineDraft, "starts">, offers: readonly OfferedStart[], start: string | undefined): OfferedField[] {
  const lists = draft.starts.filter(({ id }) => start === undefined || id === start).map((one) => offerOf(offers, one)?.fields ?? []);
  return (lists[0] ?? []).filter((field) => lists.every((list) => list.some(({ key, kind }) => key === field.key && kind === field.kind)));
}

/** The values this field had lately, the most frequent first. */
export function seenValues({ field, compare, start }: RoutineCondition, draft: Pick<RoutineDraft, "starts">, lately: Record<string, Lately>): ConditionValue[] {
  const counts = new Map<ConditionValue, number>();
  for (const one of draft.starts) {
    const past = start === undefined || start === one.id ? lately[startKey(one)] : undefined;
    for (const { fields } of past && "events" in past ? past.events : []) {
      const value = fields[field];
      const items = new Set((Array.isArray(value) ? value : value == null ? [] : [value]).flatMap((item): ConditionValue[] => {
        if (compare === "includes-outside") return typeof item === "string" ? [/@([^\s@<>]+\.[^\s@<>]+)>?\s*$/.exec(item)?.[1]?.toLowerCase() ?? ""].filter(Boolean) : [];
        return typeof item === "string" && (!item.trim() || item.length > LONGEST_OFFERED) ? [] : [item];
      }));
      for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
    }
  }
  return [...counts].sort((a, b) => b[1] - a[1]).map(([value]) => value).slice(0, MOST_OFFERED);
}

function Values({ condition, seen, onChange }: { condition: RoutineCondition; seen: ConditionValue[]; onChange: (values: ConditionValue[]) => void }) {
  const [typed, setTyped] = useState("");
  const { kind } = condition, values = condition.values ?? [];
  if (kind === "yes-no") return <select aria-label={t("routines.if.value")} value={String(values[0] ?? "")} onChange={(event) => onChange([event.target.value === "true"])} className={fieldClass}>
    <option value="true">{t("routines.if.yes")}</option><option value="false">{t("routines.if.no")}</option>
  </select>;
  const add = () => {
    const text = typed.trim();
    const value = kind === "number" ? Number(text) : kind === "time" ? new Date(text).getTime() : text;
    if (!text || (typeof value === "number" && !Number.isFinite(value))) return;
    if (!values.includes(value)) onChange([...values, value]);
    setTyped("");
  };
  const shown = [...values, ...seen.filter((value) => !values.includes(value))];
  // What stands in the field when the person goes on counts as typed, but not
  // when they go on to tick one of the values here: then that was what they meant.
  return <div className="min-w-0 flex-1 basis-full space-y-2" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) add(); }}>
    {shown.length > 0 && <div role="group" aria-label={t("routines.if.values")} className="flex flex-wrap gap-1.5">
      {shown.map((value) => {
        const chosen = values.includes(value);
        return <button key={String(value)} type="button" aria-pressed={chosen} disabled={!chosen && values.length >= MAX_CONDITION_VALUES} onMouseDown={(event) => event.preventDefault()}
          onClick={() => { setTyped(""); onChange(chosen ? values.filter((one) => one !== value) : [...values, value]); }}
          className={cn("max-w-full truncate rounded-full px-2.5 py-1.5 text-[11.5px] font-medium", chosen ? "bg-accent/15 text-accent-text ring-1 ring-accent-border" : "bg-inset text-ink-secondary hover:text-ink")}>{valueWords(kind, value)}</button>;
      })}
    </div>}
    <input aria-label={t("routines.if.value")} placeholder={t(values.length ? "routines.if.another" : "routines.if.value")} type={kind === "number" ? "number" : kind === "time" ? "datetime-local" : "text"} value={typed} autoComplete="off" spellCheck={false}
      onChange={(event) => setTyped(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); add(); } }} className={`${fieldClass} w-full`} />
  </div>;
}

export function OnlyIfFields({ draft, offers, lately, onChange }: { draft: RoutineDraft; offers: readonly OfferedStart[]; lately: Record<string, Lately>; onChange: (onlyIf: RoutineCondition[]) => void }) {
  const { starts, timed, onlyIf } = draft;
  // With one start and no time there is nothing to choose.
  const several = starts.length > 1 || timed;
  const about = (field: OfferedField, start: string | undefined): RoutineCondition =>
    ({ field: field.key, kind: field.kind, compare: COMPARISONS[field.kind][0], ...(field.kind === "yes-no" ? { values: [true] } : {}), ...(start ? { start } : {}) });
  const set = (at: number, next: RoutineCondition) => onChange(onlyIf.map((one, place) => place === at ? next : one));
  // The first start that has something to go by: another may be unfinished.
  const first = several ? starts.find(({ id }) => fieldsFor(draft, offers, id).length)?.id : undefined;
  const firstField = several && first === undefined ? undefined : fieldsFor(draft, offers, first)[0];
  return <div className="space-y-3">
    {onlyIf.length > 1 && <p className="text-[12px] text-ink-secondary">{t("routines.if.all")}</p>}
    {onlyIf.map((condition, at) => {
      const fields = fieldsFor(draft, offers, condition.start);
      const known = fields.some(({ key, kind }) => key === condition.field && kind === condition.kind);
      const choose = (key: string) => { const field = fields.find((one) => one.key === key); if (field) set(at, about(field, condition.start)); };
      const compare = (next: Comparison) => {
        const { values, ...rest } = condition;
        // A domain is not an address, so what was ticked for one is not kept for the other.
        const keep = values && needsValues(next) && (next === "includes-outside") === (condition.compare === "includes-outside");
        set(at, { ...rest, compare: next, ...(keep ? { values } : {}) });
      };
      return <div key={at} role="group" aria-label={t("routines.if.condition", { count: at + 1 })} className="flex items-start gap-3 rounded-xl bg-inset/60 p-3">
        <div className="flex min-w-0 flex-1 flex-wrap items-end gap-3">
          {several && <Field label={t("routines.if.start")}><select aria-label={t("routines.if.start")} value={condition.start ?? ""} onChange={(event) => { const { start: _before, ...rest } = condition; set(at, { ...rest, ...(event.target.value ? { start: event.target.value } : {}) }); }} className={fieldClass}>
            {(!timed || !condition.start) && <option value="">{timed ? "" : t("routines.if.everyStart")}</option>}
            {starts.map((one) => <option key={one.id} value={one.id}>{startWords(one, offers)}</option>)}
          </select></Field>}
          <Field label={t("routines.if.field")}><select aria-label={t("routines.if.field")} value={condition.field} onChange={(event) => choose(event.target.value)} className={fieldClass}>
            {!known && <option value={condition.field}>{condition.field}</option>}
            {fields.map((field) => <option key={field.key} value={field.key}>{field.words}</option>)}
          </select></Field>
          <Field label={t("routines.if.compare")}><select aria-label={t("routines.if.compare")} value={condition.compare} onChange={(event) => compare(event.target.value as Comparison)} className={fieldClass}>
            {(Object.keys(COMPARISON_NAMES) as Comparison[]).filter((one) => (COMPARISONS[condition.kind] as readonly Comparison[]).includes(one)).map((one) => <option key={one} value={one}>{compareName(condition.kind, one)}</option>)}
          </select></Field>
          {needsValues(condition.compare) && <Values key={`${condition.field}/${condition.compare}`} condition={condition} seen={seenValues(condition, draft, lately)} onChange={(values) => { const { values: _before, ...rest } = condition; set(at, { ...rest, ...(values.length ? { values } : {}) }); }} />}
        </div>
        <button type="button" aria-label={t("routines.if.remove")} onClick={() => onChange(onlyIf.filter((_, place) => place !== at))} className="shrink-0 rounded-full p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"><X size={14} /></button>
      </div>;
    })}
    {firstField && onlyIf.length < MAX_CONDITIONS && <button type="button" onClick={() => onChange([...onlyIf, about(firstField, first)])} className="rounded-lg border border-hairline/50 px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-raised">{t("routines.if.add")}</button>}
  </div>;
}
