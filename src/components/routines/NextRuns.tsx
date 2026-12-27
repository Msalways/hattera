// The next five times, as the computer that runs the routine works them out.
import { useEffect, useState } from "react";
import { request } from "@/lib/api";
import { activeLocale, t } from "@/lib/i18n";
import type { RoutineSchedule } from "@/lib/routines";
import { routineRoutes, type RoutineTimesPreview } from "../../../shared/api/routines";

const hereZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

export function NextRuns({ schedule, off = false }: { schedule: RoutineSchedule | null; off?: boolean }) {
  const [preview, setPreview] = useState<RoutineTimesPreview | null>(null);
  const asked = JSON.stringify(schedule);
  useEffect(() => {
    let gone = false;
    const body = JSON.parse(asked) as RoutineSchedule | null;
    // A time that is being typed is not asked about at every key.
    const timer = body && body.type !== "once" && setTimeout(() => {
      request(routineRoutes.preview, { body: { schedule: body } })
        .then((answer) => { if (!gone) setPreview(answer); })
        .catch(() => { if (!gone) setPreview(null); });
    }, 150);
    return () => { gone = true; if (timer) clearTimeout(timer); };
  }, [asked]);
  // One that runs a single time says so where its time is.
  if (!schedule || schedule.type === "once" || !preview || preview.problem) return null;
  const timeZone = schedule.type === "cron" ? schedule.timeZone : preview.timeZone;
  const format = new Intl.DateTimeFormat(activeLocale(), { timeZone, weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return <div data-next-runs>
    <div className="text-[12px] font-medium text-ink">{t(off ? "routines.next.off" : "routines.next.on")}</div>
    {preview.next.length
      ? <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-0.5 text-[12px] text-ink-secondary">{preview.next.map((at) => <li key={at}><time dateTime={new Date(at).toISOString()}>{format.format(at)}</time></li>)}</ul>
      : <p className="mt-1 text-[12px] text-ink-secondary">{t("routines.next.none")}</p>}
    {timeZone !== hereZone() && <p className="mt-1 text-[11.5px] text-ink-tertiary">{t("routines.next.zone", { zone: timeZone })}</p>}
  </div>;
}
