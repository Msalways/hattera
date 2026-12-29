// What happened in the app lately, and which of it would have started this
// routine. It follows the conditions while they are edited: nothing is asked
// again, no model works on it, and nothing starts.
import { useState } from "react";
import { Check, Minus } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { routineDateTime } from "@/lib/routine-display";
import { conditionWords, startWords, valueWords, watchTrouble } from "@/lib/routine-words";
import { readCondition, type RoutineCondition } from "../../../shared/routine-conditions";
import { START_LIMITS, type AppStart, type OfferedStart } from "../../../shared/routine-starts";
import { tryOut, type PastEvent } from "../../../shared/routine-tryout";
import { startKey } from "../../../shared/routine-version";
import { latelyFailed, missingSettings, offerOf, type Lately } from "./use-app-starts";

const FIRST = 6;

/** An event in a line: the first things it says that a person can read. */
function headline({ key, fields }: PastEvent, offer: OfferedStart | undefined): string {
  const said = (offer?.fields ?? []).filter(({ kind }) => kind === "text" || kind === "people" || kind === "words")
    .flatMap(({ key: field, kind }) => { const value = fields[field]; return value == null || value === "" || (Array.isArray(value) && !value.length) ? [] : [(Array.isArray(value) ? value : [value]).map((one) => valueWords(kind, one)).join(", ")]; });
  return said.slice(0, 2).join(" · ") || key;
}

/** The conditions as a run gets them. One that is still being filled in is
 * left out: it would stop everything. */
export const finished = (onlyIf: readonly RoutineCondition[]): RoutineCondition[] =>
  onlyIf.flatMap((condition) => { try { return [readCondition(condition)]; } catch { return []; } });

export function LatelyList({ starts, onlyIf, offers, lately, perHour, perDay, onLookAgain }: { perHour: number | null; perDay: number | null; onLookAgain: () => void; starts: readonly AppStart[]; onlyIf: readonly RoutineCondition[]; offers: readonly OfferedStart[]; lately: Record<string, Lately> }) {
  const [all, setAll] = useState(false);
  const conditions = finished(onlyIf);
  const its = starts.map((start) => ({ start, offer: offerOf(offers, start), past: lately[startKey(start)] }));
  const waiting = its.some(({ start, offer, past }) => offer && !missingSettings(offer, start).length && !past);
  const notes = its.flatMap(({ start, past }) => !past ? [] : "failed" in past ? [past.failed] : past.trouble ? [watchTrouble(past.trouble)] : past.unknown ? [t("routines.lately.unknown", { app: startWords(start, offers) })] : []);
  const read = its.flatMap(({ start, past }) => past && "events" in past && !past.trouble && !past.unknown ? [{ start: start.id, events: past.events }] : []);
  const tried = tryOut(conditions, read);
  const names = { starts, offers };
  // What still keeps the app from being asked, the first thing only.
  const missing = its.flatMap(({ start, offer }) => offer ? missingSettings(offer, start).map(({ words }) => words) : [])[0];
  const first = its.some(({ start }) => !start.app || !start.start) ? t("routines.lately.first") : missing !== undefined ? t("routines.start.fillIn", { setting: missing }) : "";
  const hour = perHour ?? START_LIMITS.perHour, day = perDay ?? START_LIMITS.perDay;
  return <div data-lately className="space-y-2">
    <div aria-live="polite" className="text-[12px] font-medium text-ink">{waiting ? t("routines.lately.looking")
      : !read.length ? t("routines.lately.title")
        : tried.of ? t("routines.lately.would", { would: tried.would, of: tried.of, date: routineDateTime(tried.events.at(-1)!.event.at) }) : t("routines.lately.nothing")}</div>
    {!read.length && !notes.length && !waiting && first && <p className="text-[12px] text-ink-secondary">{first}</p>}
    {tried.would > Math.min(hour, day) && <p className="text-[12px] text-ink-secondary">{t("routines.lately.limits", { hour, day })}</p>}
    {notes.map((words) => <p key={words} className="text-[12px] text-warning">{words}</p>)}
    {its.some(({ past }) => past && latelyFailed(past)) && <button type="button" onClick={onLookAgain} className="text-[12px] text-accent-text hover:underline">{t("routines.lately.again")}</button>}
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
