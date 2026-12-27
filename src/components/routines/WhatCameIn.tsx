// What became of the last things that happened in the app of a routine: which
// of them started it, and why the others did not.
import { useEffect, useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { niceDate, niceTime } from "@/lib/schedule-label";
import type { LocaleKey } from "@/locales";
import { routineRoutes } from "../../../shared/api/routines";
import type { RoutineEventOutcome, RoutineEventRow } from "../../../shared/routine-starts";

const SHOWN = 10, AGAIN_MS = 30_000;
/** What was missed long ago is no news. */
const MISSED_MS = 7 * 24 * 60 * 60_000;
/** The app's own name for a field, as words. */
const plain = (key: string) => key.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ");
const OUTCOMES: Record<RoutineEventOutcome, LocaleKey> = {
  waiting: "routines.cameIn.waiting", started: "routines.cameIn.started", filtered: "routines.cameIn.filtered", late: "routines.cameIn.late",
  before: "routines.cameIn.before", own: "routines.cameIn.own", stopped: "routines.cameIn.stopped", gone: "routines.cameIn.gone",
};
const when = (at: number) => `${niceDate(at)} · ${niceTime(at)}`;

/** `news`: changes when there may be more to show, such as another run. What
 * started nothing makes no such sign, so it also asks now and then. */
export function WhatCameIn({ routineId, news, onOpenRun }: { routineId: string; news: unknown; onOpenRun: (runId: string) => (() => void) | undefined }) {
  const [seen, setSeen] = useState<{ events: RoutineEventRow[]; missedAt?: number } | "asking" | "failed">("asking");
  useEffect(() => { setSeen("asking"); }, [routineId]);
  useEffect(() => {
    let gone = false;
    const ask = () => request(routineRoutes.events, { params: { id: routineId } }).then((answer) => { if (!gone) setSeen(answer); }, () => { if (!gone) setSeen("failed"); });
    void ask();
    const again = setInterval(ask, AGAIN_MS);
    return () => { gone = true; clearInterval(again); };
  }, [routineId, news]);
  if (seen === "asking") return null;
  if (seen === "failed") return <p className="text-[12px] text-ink-secondary">{t("routines.cameIn.failed")}</p>;
  // What was there before it went on is not news.
  const events = seen.events.filter(({ outcome }) => outcome !== "before").slice(0, SHOWN);
  return (
    <div className="space-y-1.5">
      {seen.missedAt !== undefined && Date.now() - seen.missedAt < MISSED_MS && <p className="text-[11.5px] leading-relaxed text-warning">{t("routines.cameIn.missed", { time: when(seen.missedAt) })}</p>}
      {events.length === 0 && <p className="text-[12px] text-ink-secondary">{t("routines.cameIn.none")}</p>}
      {events.length > 0 && <ul className="space-y-1">{events.map((event) => {
        const open = event.runId === undefined ? undefined : onOpenRun(event.runId);
        const words = t(OUTCOMES[event.outcome], { field: plain(event.reason ?? "") });
        return (
          <li key={event.id} className="flex items-baseline justify-between gap-2 text-[12px]">
            <span className="shrink-0 text-ink-secondary">{when(event.at)}</span>
            {open ? <button type="button" onClick={open} className="text-right text-accent-text hover:underline">{words}</button> : <span className="text-right text-ink">{words}</span>}
          </li>
        );
      })}</ul>}
    </div>
  );
}
