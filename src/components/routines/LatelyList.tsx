// What happened in the app lately, and which of it would have started this
// routine. It follows the conditions while they are edited: nothing is asked
// again, no model works on it, and nothing starts.
import { useState } from "react";
import { Check, Minus } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { routineDateTime } from "@/lib/routine-display";
import { conditionWords, startWords, valueWords, watchTrouble } from "@/lib/routine-words";
import { needsValues, type RoutineCondition } from "../../../shared/routine-conditions";
import type { AppStart, OfferedStart } from "../../../shared/routine-starts";
import { tryOut, type PastEvent } from "../../../shared/routine-tryout";
import { startKey } from "../../../shared/routine-version";
import { missingSettings, offerOf, type Lately } from "./use-app-starts";

const FIRST = 6;

/** An event in a line: the first things it says that a person can read. */
function headline({ key, fields }: PastEvent, offer: OfferedStart | undefined): string {
  const said = (offer?.fields ?? []).filter(({ kind }) => kind === "text" || kind === "people" || kind === "words")
    .flatMap(({ key: field, kind }) => { const value = fields[field]; return value == null || value === "" || (Array.isArray(value) && !value.length) ? [] : [(Array.isArray(value) ? value : [value]).map((one) => valueWords(kind, one)).join(", ")]; });
  return said.slice(0, 2).join(" · ") || key;
}

export function LatelyList({ starts, onlyIf, offers, lately }: { starts: readonly AppStart[]; onlyIf: readonly RoutineCondition[]; offers: readonly OfferedStart[]; lately: Record<string, Lately> }) {
  const [all, setAll] = useState(false);
  // One that is still being filled in would stop everything.
  const conditions = onlyIf.filter(({ compare, values }) => !needsValues(compare) || values?.length);
  const its = starts.map((start) => ({ start, offer: offerOf(offers, start), past: lately[startKey(start)] }));
  const waiting = its.some(({ start, offer, past }) => offer && !missingSettings(offer, start).length && !past);
  const notes = its.flatMap(({ start, past }) => !past ? [] : "failed" in past ? [past.failed] : past.trouble ? [watchTrouble(past.trouble)] : past.unknown ? [t("routines.lately.unknown", { app: startWords(start, offers) })] : []);
  const read = its.flatMap(({ start, past }) => past && "events" in past && !past.trouble && !past.unknown ? [{ start: start.id, events: past.events }] : []);
  const tried = tryOut(conditions, read);
  const names = { starts, offers };
  return <div data-lately className="space-y-2" aria-live="polite">
    <div className="text-[12px] font-medium text-ink">{waiting ? t("routines.lately.looking")
      : !read.length ? t("routines.lately.title")
        : tried.of ? t("routines.lately.would", { would: tried.would, of: tried.of, date: routineDateTime(tried.events.at(-1)!.event.at) }) : t("routines.lately.nothing")}</div>
    {!read.length && !notes.length && !waiting && <p className="text-[12px] text-ink-secondary">{t("routines.lately.first")}</p>}
    {notes.map((words) => <p key={words} className="text-[12px] text-warning">{words}</p>)}
    {conditions.map((condition, at) => tried.reach[at] === "none" || tried.reach[at] === "all"
      ? <p key={at} className={cn("text-[12px]", tried.reach[at] === "none" ? "text-warning" : "text-ink-secondary")}>{t(tried.reach[at] === "none" ? "routines.lately.stopsAll" : "routines.lately.stopsNone", { condition: conditionWords(condition, names) })}</p> : null)}
    {tried.events.length > 0 && <ul className="space-y-1">
      {(all ? tried.events : tried.events.slice(0, FIRST)).map(({ start, event, stoppedBy }) => {
        const would = stoppedBy === undefined;
        const why = would ? t("routines.lately.yes") : stoppedBy === "own" ? t("routines.lately.own") : t("routines.lately.no", { condition: conditionWords(conditions[stoppedBy]!, names) });
        return <li key={`${start}/${event.key}`} data-would={would} className="flex items-baseline gap-2 text-[12px]">
          {would ? <Check size={12} aria-hidden="true" className="shrink-0 translate-y-0.5 text-success" /> : <Minus size={12} aria-hidden="true" className="shrink-0 translate-y-0.5 text-ink-tertiary" />}
          <span className="min-w-0 flex-1"><span className={cn("block truncate", would ? "text-ink" : "text-ink-secondary")}>{headline(event, its.find((one) => one.start.id === start)?.offer)}</span><span className={would ? "sr-only" : "block truncate text-[11.5px] text-ink-tertiary"}>{why}</span></span>
          <time dateTime={new Date(event.at).toISOString()} className="shrink-0 text-[11.5px] text-ink-tertiary">{routineDateTime(event.at)}</time>
        </li>;
      })}
    </ul>}
    {tried.events.length > FIRST && !all && <button type="button" onClick={() => setAll(true)} className="text-[12px] text-accent-text hover:underline">{t("routines.lately.more", { count: tried.events.length - FIRST })}</button>}
    {its.some(({ past }) => past && "events" in past && past.more) && <p className="text-[11.5px] text-ink-tertiary">{t("routines.lately.cut")}</p>}
  </div>;
}
