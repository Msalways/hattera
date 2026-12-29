import { FileText, Loader2, Repeat2 } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { Routine, RoutineRun } from "@/lib/routines";
import { latestRoutineRun, routineDateTime, routineRunLabel, routineRunTone } from "@/lib/routine-display";
import { routineState, routineTrouble, STATE_NAMES, whenWords, whoWords } from "@/lib/routine-words";
import type { Bot, Group } from "@/state/store";
import { RoutineNotices } from "./RoutineNotices";
import { CutLines } from "./CutLines";

export function RoutineList({ routines, runs, bots, groups = [], loading, error, onOpen, onLogs }: {
  routines: Routine[];
  runs: RoutineRun[];
  bots?: Bot[];
  groups?: Group[];
  loading?: boolean;
  error?: boolean;
  onOpen: (routine: Routine) => void;
  onLogs: (routine: Routine) => void;
}) {
  const sorted = [...routines].sort((a, b) => Number(b.enabled) - Number(a.enabled) || (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity) || a.name.localeCompare(b.name));
  return <div className="space-y-3" aria-label={t("routines.list")}>
    {error && <div role="alert" className="rounded-lg bg-danger/10 p-3 text-[12px] text-danger">{t("routines.loadError")}</div>}
    {loading && <p role="status" className="flex items-center gap-2 p-3 text-[12px] text-ink-secondary"><Loader2 size={14} className="animate-spin" />{t("routines.loading")}</p>}
    {!loading && !error && sorted.length === 0 && <div className="rounded-xl border border-dashed border-hairline/50 p-5 text-center text-[13px] text-ink-secondary"><Repeat2 size={20} className="mx-auto mb-2 opacity-60" />{t("routines.empty")}</div>}
    <RoutineNotices routines={bots ? sorted.filter((routine) => !bots.some((bot) => bot.hidden && bot.id === routine.botId)) : sorted} onOpen={onOpen} />
    {sorted.map((routine) => {
      const latest = latestRoutineRun(routine.id, runs);
      const state = routineState(routine);
      const trouble = routineTrouble(routine);
      return <article key={routine.id} className="rounded-xl border border-hairline/40 bg-card p-3.5" aria-label={routine.name}>
        <div className="flex items-start gap-2">
          <button type="button" onClick={() => onOpen(routine)} className="min-w-0 flex-1 text-left hover:text-accent">
            <span className="block truncate text-[13px] font-semibold text-ink">{routine.name}</span>
            <span className="mt-1 block text-[11.5px] leading-relaxed text-ink-secondary">{bots && `${whoWords({ ...routine, groupId: routine.target === "room-goal" ? routine.groupId : null }, { bots, groups })} · `}{whenWords(routine)}</span>
          </button>
          <span className={cn("shrink-0 rounded-full bg-inset px-2 py-0.5 text-[10px]", state === "on" ? "text-success" : trouble ? "text-warning" : "text-ink-secondary")}>{t(STATE_NAMES[state])}</span>
        </div>
        {trouble && <p className="mt-2 text-[12px] leading-relaxed text-ink">{trouble}</p>}
        {routine.proposed && <p className="mt-2 text-[12px] text-ink">{t("routines.waitingChange")}</p>}
        {state === "on" && routine.nextRunAt != null && <div className="mt-2 text-[11.5px] text-ink-secondary">{t("routines.nextRun", { time: routineDateTime(routine.nextRunAt) })}</div>}
        <div className="mt-1 flex items-start justify-between gap-2">
          <div className="min-w-0 text-[11.5px]">
            {latest ? <><span className={routineRunTone(latest)}>{t("routines.latestRun", { status: routineRunLabel(latest) })}</span><span className="block text-[10.5px] text-ink-secondary">{routineDateTime(latest.finishedAt ?? latest.startedAt ?? latest.scheduledFor)}</span></> : <span className="text-ink-secondary">{t("routines.neverRun")}</span>}
          </div>
          <button type="button" onClick={() => onLogs(routine)} aria-label={t("routines.logsFor", { name: routine.name })} className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[11px] text-ink-secondary hover:bg-raised hover:text-ink"><FileText size={12} />{t("routines.logs")}</button>
        </div>
        {!latest?.attention && !latest?.error && <CutLines cuts={latest?.cuts} className="mt-2" />}
        {latest && (latest.attention || latest.error || latest.output) && <p className={cn("mt-2 line-clamp-2 whitespace-pre-wrap text-[11.5px] leading-relaxed", latest.error ? "text-danger" : "text-ink-secondary")}>{latest.attention || latest.error || latest.output}</p>}
        {!!routine.failureStreak && <p className="mt-2 text-[11.5px] text-danger">{t("routines.failureStreak", { count: routine.failureStreak })}</p>}
        {!!routine.skippedRuns && <p className="mt-2 text-[11.5px] text-ink-secondary">
          {t("routines.skippedRuns", { count: routine.skippedRuns })}
          {routine.lastSkippedAt != null && <> · {t("routines.lastSkipped", { date: routineDateTime(routine.lastSkippedAt) })}</>}
        </p>}
      </article>;
    })}
  </div>;
}
