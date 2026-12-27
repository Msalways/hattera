// The few controls the lines of the routine form are made of.
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { dayName } from "@/lib/schedule-label";
import { ALL_DAYS } from "./when-draft";

export const fieldClass = "min-w-0 rounded-lg border border-hairline/50 bg-inset px-3 py-2 text-[13px] text-ink outline-none focus:border-accent [color-scheme:var(--code-color-scheme)]";

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return <label className="flex min-w-0 flex-col gap-1.5 text-[12px] text-ink-secondary"><span>{label}</span>{children}</label>;
}

export function Check({ label, help, checked, onChange }: { label: string; help?: string; checked: boolean; onChange: (on: boolean) => void }) {
  return <label className="flex items-start gap-2.5 text-[12.5px] text-ink">
    <input type="checkbox" aria-label={label} checked={checked} onChange={(event) => onChange(event.target.checked)} className="mt-0.5 accent-accent" />
    <span>{label}{help && <span className="mt-0.5 block text-[11.5px] leading-relaxed text-ink-secondary">{help}</span>}</span>
  </label>;
}

/** Two or three choices side by side. */
export function Choice<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly { id: T; label: string }[]; onChange: (id: T) => void }) {
  return <div role="group" aria-label={label} className="inline-flex rounded-lg bg-inset p-0.5">
    {options.map(({ id, label: name }) => <button key={id} type="button" aria-pressed={id === value} onClick={() => onChange(id)}
      className={cn("rounded-md px-3 py-1.5 text-[12.5px] font-medium", id === value ? "bg-raised text-ink shadow-sm" : "text-ink-secondary hover:text-ink")}>{name}</button>)}
  </div>;
}

export function Days({ label, value, onChange }: { label: string; value: readonly number[]; onChange: (days: number[]) => void }) {
  return <div role="group" aria-label={label} className="flex flex-wrap gap-1.5">
    {ALL_DAYS.map((day) => {
      const chosen = value.includes(day);
      return <button key={day} type="button" aria-label={dayName(day, "long")} aria-pressed={chosen}
        onClick={() => onChange(chosen ? value.filter((other) => other !== day) : [...value, day].sort())}
        className={cn("min-w-10 rounded-full px-2.5 py-1.5 text-[11.5px] font-medium", chosen ? "bg-accent/15 text-accent-text ring-1 ring-accent-border" : "bg-inset text-ink-secondary hover:text-ink")}>{dayName(day)}</button>;
    })}
  </div>;
}

/** A new entry in the calendar is a routine or a call. */
export const KindChoice = ({ kind, onChange }: { kind: "routine" | "call"; onChange: () => void }) => <Choice label={t("routines.kind.label")} value={kind}
  options={[{ id: "routine", label: t("routines.kind.routine") }, { id: "call", label: t("routines.kind.call") }]} onChange={(next) => { if (next !== kind) onChange(); }} />;
