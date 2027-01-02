// What came in from the app a routine starts from, and what became of it.
import { useEffect, useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { routineDateTime } from "@/lib/routine-display";
import type { RoutineRun } from "@/lib/routines";
import type { LocaleKey } from "@/locales";
import { routineRoutes } from "../../../shared/api/routines";
import type { RoutineEventOutcome, RoutineEventRow } from "../../../shared/routine-starts";

const FIRST = 5;
const OUTCOMES: Record<RoutineEventOutcome, LocaleKey> = {
  waiting: "routines.cameIn.waiting", started: "routines.cameIn.started", filtered: "routines.cameIn.filtered", late: "routines.cameIn.late", before: "routines.cameIn.before",
  own: "routines.cameIn.own", stopped: "routines.cameIn.stopped", gone: "routines.cameIn.gone", unreadable: "routines.cameIn.unreadable",
};

/** `version`: another one whenever there may be more to show. */
export function CameIn({ routineId, version, runs, onOpenRun }: { routineId: string; version: string | number; runs: readonly RoutineRun[]; onOpenRun?: ((run: RoutineRun) => void) | undefined }) {
  const [known, setKnown] = useState<{ events: RoutineEventRow[]; missedAt?: number } | null>(null);
  const [error, setError] = useState("");
  const [all, setAll] = useState(false);
  useEffect(() => {
    let gone = false;
    const load = () => void request(routineRoutes.events, { params: { id: routineId } })
      .then((answer) => { if (!gone) { setKnown(answer); setError(""); } })
      .catch((cause: unknown) => { if (!gone) setError(cause instanceof Error ? cause.message : String(cause)); });
    load();
    // Not everything that comes in starts a run, so nothing else tells of it.
    const timer = setInterval(load, 30_000);
    return () => { gone = true; clearInterval(timer); };
  }, [routineId, version]);
  if (error) return <p role="alert" className="text-[12px] text-danger">{error}</p>;
  if (!known) return null;
  const { events, missedAt } = known;
  return <div className="space-y-1.5">
    {missedAt !== undefined && <p data-missed className="text-[12px] text-warning">{t("routines.cameIn.missed", { date: routineDateTime(missedAt) })}</p>}
    {!events.length && <p className="text-[12px] text-ink-secondary">{t("routines.cameIn.none")}</p>}
    {events.length > 0 && <ul className="space-y-2">{(all ? events : events.slice(0, FIRST)).map(({ id, at, outcome, name, reason, runId }) => {
      const words = t(OUTCOMES[outcome], { field: reason ?? "" }), run = runs.find((one) => one.id === runId);
      const became = run && onOpenRun ? <button type="button" onClick={() => onOpenRun(run)} className="min-w-0 text-left text-accent-text hover:underline">{words}</button> : <span className="min-w-0 text-ink-secondary">{words}</span>;
      return <li key={id} className="text-[12px]">
        <div className="flex items-baseline justify-between gap-2">
        {name ? <span className="min-w-0 break-words text-ink">{name}</span> : became}
        <time dateTime={new Date(at).toISOString()} className="shrink-0 text-[11.5px] text-ink-tertiary">{routineDateTime(at)}</time>
        </div>
        {name && became}
      </li>;
    })}</ul>}
    {events.length > FIRST && !all && <button type="button" onClick={() => setAll(true)} className="text-[12px] text-accent-text hover:underline">{t("routines.lately.more", { count: events.length - FIRST })}</button>}
  </div>;
}
