// The versions that ran before, and the way back to one.
import { useEffect, useState } from "react";
import { request } from "@/lib/api";
import { t } from "@/lib/i18n";
import { changedLines, lineWords, LINE_NAMES, type Names } from "@/lib/routine-words";
import { routineDateTime } from "@/lib/routine-display";
import type { Routine } from "@/lib/routines";
import { routineRoutes } from "../../../shared/api/routines";
import type { RoutinePastVersion } from "../../../shared/routines";
import type { RoutineLine, RoutineVersion } from "../../../shared/routine-version";

/** The lines that are different there, each with what stood in it. */
export function VersionLines({ version, lines, names }: { version: RoutineVersion; lines: readonly RoutineLine[]; names: Names }) {
  return <dl className="space-y-0.5 text-[12px]">
    {lines.map((line) => <div key={line} className="flex gap-2"><dt className="w-14 shrink-0 text-ink-tertiary">{t(LINE_NAMES[line])}</dt><dd className="line-clamp-3 min-w-0 whitespace-pre-wrap break-words text-ink-secondary">{lineWords(version, line, names)}</dd></div>)}
  </dl>;
}

export function PastVersions({ routine, current, names, busy, onGoBack }: {
  routine: Routine; current: RoutineVersion; names: Names; busy: boolean; onGoBack: (until: number) => void;
}) {
  const [open, setOpen] = useState(false);
  const [versions, setVersions] = useState<RoutinePastVersion[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    let gone = false;
    setError("");
    request(routineRoutes.versions, { params: { id: routine.id } })
      .then((answer) => { if (!gone) setVersions([...answer.versions].sort((a, b) => b.until - a.until)); })
      .catch((cause: unknown) => { if (!gone) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { gone = true; };
  }, [open, routine.id, routine.updatedAt]);
  if (!routine.pastVersions) return null;
  return <div>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="text-[12.5px] text-accent-text hover:underline">{t("routines.past.title", { count: routine.pastVersions })}</button>
    {open && error && <p role="alert" className="mt-2 text-[12px] text-danger">{error}</p>}
    {open && versions && <ul className="mt-2 space-y-2">{versions.map(({ version, until }) => {
      const lines = changedLines(current, version);
      return <li key={until} className="rounded-lg border border-hairline/40 p-3">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="text-[12px] text-ink">{t("routines.past.until", { date: routineDateTime(until) })}</span>
          <button type="button" disabled={busy} onClick={() => onGoBack(until)} className="rounded-lg px-2 py-1 text-[12px] font-medium text-accent-text hover:bg-raised disabled:opacity-40">{t("routines.past.goBack")}</button>
        </div>
        {lines.length ? <VersionLines version={version} lines={lines} names={names} /> : <p className="text-[12px] text-ink-secondary">{t("routines.past.same")}</p>}
      </li>;
    })}</ul>}
  </div>;
}
