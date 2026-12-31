import { useRef, useState, type ReactNode } from "react";
import { CheckCircle2, CircleAlert, Cloud, ExternalLink, FileText, Laptop, Loader2, Pause, Play, Trash2, UsersRound, Video, X, XCircle } from "lucide-react";
import { BotAvatar } from "@/components/Avatar";
import { LEVEL_NAMES } from "@/components/model-groups/level-names";
import { routineRunLabel, routineRunsOn, routineRunTime } from "@/lib/routine-display";
import { routineState, routineTrouble, STATE_NAMES, whenWords } from "@/lib/routine-words";
import { useShowThreads } from "@/lib/thread-preferences";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { durationLabel, niceDate, niceTime, scheduleLabel } from "@/lib/schedule-label";
import { isRoutineProblemRun, type RoutineRun } from "@/lib/routines";
import { api, openBotThread, openNotificationTarget, useStore, type Bot } from "@/state/store";
import { type CalendarEventItem, statusState } from "./calendar-model";
import { AttachmentChips } from "./editor-pickers";
import { holdsOutside } from "../../../shared/routine-version";
import { CameIn } from "./CameIn";
import { NextRuns } from "./NextRuns";
import { CutLines } from "./CutLines";

export function EventDetails({
  item,
  bots,
  onClose,
  onEdit,
  onCallChanged,
  onOpenRoom,
  onOpenRun,
}: {
  item: CalendarEventItem;
  bots: Bot[];
  onClose: () => void;
  onEdit: () => void;
  onCallChanged: (id: string | null) => void;
  onOpenRoom: (id: string) => void;
  /** Opens one of the routine's recent runs in this drawer. */
  onOpenRun?: (run: RoutineRun) => void;
}) {
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  const [working, setWorking] = useState(false);
  const runNowPending = useRef(false);
  const [starting, setStarting] = useState(false);
  // undefined preserves the selected historical run; null clears it for a new attempt.
  const [submittedRun, setSubmittedRun] = useState<RoutineRun | null | undefined>(undefined);
  const [error, setError] = useState("");
  const isCall = item.kind === "call";
  const routine = item.kind === "routine" ? item.routine : null;
  const run = submittedRun === undefined
    ? item.kind === "routine" ? item.run : null
    : submittedRun && (state.routineRuns.find((candidate) => candidate.id === submittedRun.id) ?? submittedRun);
  const call = item.kind === "call" ? item.call : null;
  const isRoomGoal = !isCall && (run?.target ?? routine?.target) === "room-goal";
  const goalGroupId = isRoomGoal ? run?.groupId ?? routine?.groupId : undefined;
  const goalGroup = state.groups.find((group) => group.id === goalGroupId);
  const executionThreadId = run?.executionThreadId ?? run?.threadId;
  const botIds = call?.botIds ?? [run?.botId ?? routine?.botId ?? ""];
  const invited = botIds.flatMap((id) => bots.find((bot) => bot.id === id) ?? []);
  const primary = invited[0];
  const executionOwner = isRoomGoal ? goalGroup : primary;
  const canOpenExecution = Boolean(executionThreadId && (executionOwner?.threadId === executionThreadId || executionOwner?.tasks?.some((task) => task.threadId === executionThreadId)));
  // A run snapshots where it reported (older runs: the chat that made the
  // routine). A routine without a chosen thread reports to the main thread,
  // which its own view opens; a run never redirects to it.
  const resultsThreadId = run ? run.resultsThreadId ?? run.sourceThreadId : routine?.resultsThreadId;
  // One that takes in what others wrote gets a thread of its own at its first run.
  const ownResults = Boolean(!run && routine && !resultsThreadId && holdsOutside(routine));
  const openResultsId = resultsThreadId ?? (!run && !ownResults && routine?.target === "bot" ? primary?.mainThreadId : undefined);
  const canOpenResults = openResultsId && [...state.bots, ...state.groups].some((owner) => owner.threadId === openResultsId || owner.tasks?.some((task) => task.threadId === openResultsId));
  const title = call?.name ?? run?.routineName ?? routine?.name ?? "Routine";
  const description = call?.description ?? run?.prompt ?? routine?.prompt ?? "";
  const attachments = call?.attachments ?? run?.attachments ?? routine?.attachments ?? [];
  const roomId = call?.botIds.length === 1 ? primary?.id : undefined;
  const shownState = routine && routineState(routine);
  const trouble = routine ? routineTrouble(routine) : "";
  const safetyLimit = run ? run.timeoutMinutes : routine?.timeoutMinutes;

  // UI-52: one "Open its thread": where the results went (a run's own
  // destination, or the routine's), else where the run ran, else a room
  // goal's room.
  const threadTarget = routineThreadTarget({ canOpenExecution, canOpenResults: Boolean(canOpenResults && openResultsId), roomGoal: Boolean(isRoomGoal && goalGroup) });
  const openItsThread = () => {
    if (threadTarget === "execution") return openRunTask();
    if (threadTarget === "results" && openResultsId) openNotificationTarget(dispatch, { botId: botIds[0], threadId: openResultsId }, state, showThreads);
    else if (threadTarget === "room" && goalGroup) onOpenRoom(goalGroup.id);
    onClose();
  };
  const openRunTask = () => {
    if (!executionThreadId) return;
    if (isRoomGoal && goalGroupId) {
      dispatch({ type: "switchGroupTask", groupId: goalGroupId, threadId: executionThreadId });
      onOpenRoom(goalGroupId);
    } else if (primary) {
      openBotThread(dispatch, primary, executionThreadId, showThreads);
    }
    onClose();
  };

  // One that changed since it was turned on waits for the person's word.
  const on = Boolean(routine?.enabled && routine.hold?.reason !== "changed");
  const invoke = async (path: string, method = "POST", body?: unknown) => {
    setWorking(true);
    setError("");
    try {
      const response = await api(path, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (response.routine) dispatch({ type: "routinePatched", routine: response.routine });
      if (response.run) dispatch({ type: "routineRunPatched", run: response.run });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(false);
    }
  };

  /** Turning on is said about what is on this screen, so the server refuses it for anything newer. */
  const switchTo = (enabled: boolean) => { if (routine) void invoke(`/api/routines/${routine.id}`, "PATCH", enabled ? { enabled, seen: routine.updatedAt } : { enabled }); };
  const switchClass = "flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-hairline/50 bg-control px-3 py-2 text-[12px] font-medium text-ink hover:bg-raised-hover disabled:opacity-40";

  const runRoutineNow = () => {
    if (!routine || working || runNowPending.current) return;
    runNowPending.current = true;
    setStarting(true);
    setSubmittedRun(null);
    setWorking(true);
    setError("");
    // The store flushes pending model and approval-level changes before it
    // starts the run. Keep this button pending through that barrier and the
    // POST so a double-click cannot create two routine runs.
    dispatch({
      type: "runRoutine",
      routineId: routine.id,
      // Prefer subsequent SSE records over this response, which may already be stale.
      onStarted: setSubmittedRun,
      onError: (cause) => setError(cause instanceof Error ? cause.message : String(cause)),
      onSettled: () => {
        runNowPending.current = false;
        setStarting(false);
        setWorking(false);
      },
    });
  };

  const joinRoom = async () => {
    if (!call) return;
    setWorking(true);
    setError("");
    try {
      const { group: created } = await api(`/api/calendar-calls/${call.id}/room`, { method: "POST" });
      dispatch({ type: "groupPatched", group: created });
      onOpenRoom(created.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(false);
    }
  };

  const deleteEvent = async () => {
    if (!window.confirm(`Delete “${title}”?`)) return;
    if (call) {
      await api(`/api/calendar-calls/${call.id}`, { method: "DELETE" });
      onCallChanged(call.id);
    } else if (routine) {
      dispatch({ type: "deleteRoutine", routineId: routine.id });
    }
    onClose();
  };

  const routineId = routine?.id ?? run?.routineId;
  const itsRuns = routineId ? state.routineRuns.filter((candidate) => candidate.routineId === routineId) : [];
  const recentRuns = [...itsRuns].sort((left, right) => routineRunTime(right) - routineRunTime(left)).slice(0, 3);
  const runOn = run?.runOn ?? routine?.runOn;
  const runsOn = routineRunsOn({ roomGoal: isRoomGoal, runOn, computer: primary?.computer, cloudHome: state.config?.cloudHome === true });
  const resultsOwner = resultsThreadId
    ? [...state.bots, ...state.groups].find((owner) => owner.threadId === resultsThreadId || owner.tasks?.some((task) => task.threadId === resultsThreadId))
    : undefined;
  const resultsTitle = !resultsThreadId
    ? t(ownResults ? "routines.then.own" : "routines.then.mainOption")
    : resultsOwner?.tasks?.find((task) => task.threadId === resultsThreadId)?.title ?? resultsOwner?.name ?? t("routines.then.gone");

  return (
    <aside aria-label={t("routines.drawer.label")} className="flex h-full w-[min(310px,100vw)] shrink-0 flex-col border-l border-hairline/40 bg-panel">
      <div className="flex items-start gap-3 border-b border-hairline/40 px-4 py-3.5">
        {isCall
          ? <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent-text"><Video size={16} /></span>
          : isRoomGoal
            ? <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent-text"><UsersRound size={16} /></span>
            : primary && <BotAvatar bot={primary} state={run ? statusState(run.status) : routine?.enabled === false ? "sleeping" : "idle"} size={36} animated={false} />}
        <div className="min-w-0 flex-1">
          <div className="break-words text-[15px] font-semibold leading-snug text-ink">{title}</div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5">
            {routine && <span className={cn("rounded-full px-2 py-0.5 text-[10.5px] font-medium", shownState === "on" ? "bg-success/15 text-success" : "bg-inset text-ink-secondary")}>{t(STATE_NAMES[shownState!])}</span>}
            <span className="text-[11px] text-ink-secondary">{niceDate(item.at)} · {niceTime(item.at)}{isCall ? ` – ${niceTime(item.at + item.durationMinutes * 60_000)}` : ""}</span>
          </div>
        </div>
        <button type="button" onClick={onClose} className="rounded-full p-1.5 text-ink-secondary hover:bg-raised hover:text-ink" aria-label={t("routines.drawer.close")}><X size={16} /></button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-4">
        {trouble && <p className="rounded-xl bg-warning/10 px-3 py-2.5 text-[12px] leading-relaxed text-ink">{trouble}</p>}
        {routine?.proposed && <p className="rounded-xl bg-inset px-3 py-2.5 text-[12px] leading-relaxed text-ink">{t("routines.waitingChange")}</p>}
        {run && <div role="status" aria-live="polite" className="rounded-xl border border-hairline/40 bg-inset p-3"><div className="flex items-center gap-2 text-[12px] font-medium text-ink">{run.status === "running" && <Loader2 size={13} className="animate-spin text-accent" />}{routineRunLabel(run)}</div><CutLines cuts={run.cuts} className="mt-2" />{run.output && <div className="mt-2 max-h-48 overflow-y-auto whitespace-pre-wrap text-[11.5px] leading-relaxed text-ink-secondary">{run.output}</div>}{run.error && <div className="mt-2 text-[11.5px] text-danger">{run.error}</div>}</div>}
        {run?.attention && <div className="flex items-start gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-warning"><CircleAlert size={15} className="mt-0.5 shrink-0" /><div className="min-w-0 whitespace-pre-wrap text-[11.5px] leading-relaxed">{run.attention}</div></div>}
        {run?.status === "waiting" && !run.attention && <div className="rounded-xl border border-warning/30 bg-warning/10 px-3 py-2.5 text-[11.5px] text-warning">This run is waiting. Open its execution thread for more context.</div>}

        <DrawerField label={isCall ? t("routines.drawer.guests") : isRoomGoal ? t("routines.drawer.lead") : t("routines.drawer.bot")}>
          <div className="flex flex-wrap gap-1.5">
            {invited.map((bot) => <div key={bot.id} className="flex items-center gap-1.5 rounded-full border border-hairline/50 bg-inset py-0.5 pl-0.5 pr-2.5"><BotAvatar bot={bot} state="idle" size={22} animated={false} /><span className="text-[12px] text-ink">{bot.name}</span></div>)}
            {invited.length === 0 && <span className="text-[12.5px] text-ink-secondary">{t("routines.unavailableBot")}</span>}
          </div>
        </DrawerField>
        {isRoomGoal && <DrawerField label={t("routines.drawer.group")}><div className="text-[12.5px] text-ink">{goalGroup?.name ?? t("routines.drawer.groupUnavailable")}</div></DrawerField>}
        {(routine || call) && (
          <DrawerField label={t("routines.drawer.schedule")}>
            <div className="text-[12.5px] text-ink">{routine ? whenWords(routine) : scheduleLabel(call!.schedule)}</div>
            {routine?.schedule && <div className="mt-2"><NextRuns schedule={routine.schedule} off={!routine.enabled} /></div>}
          </DrawerField>
        )}
        {description && <DrawerField label={isCall ? t("routines.drawer.agenda") : t("routines.drawer.what")}><div className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-ink">{description}</div></DrawerField>}
        {!isCall && (
          <DrawerField label={t("routines.drawer.runsOn")}>
            <div className="flex items-start gap-2 text-[12.5px] text-ink">{runOn === "cloud" ? <Cloud size={14} className="mt-0.5 shrink-0 text-ink-secondary" /> : <Laptop size={14} className="mt-0.5 shrink-0 text-ink-secondary" />}<span>{runsOn.label}</span></div>
            <div className="mt-0.5 text-[11px] leading-relaxed text-ink-secondary">{runsOn.hint}</div>
          </DrawerField>
        )}
        {!isCall && !isRoomGoal && <DrawerField label={t("routines.then.where")}><div className="text-[12.5px] text-ink">{resultsTitle}</div></DrawerField>}
        {attachments.length > 0 && <DrawerField label="Attachments"><AttachmentChips attachments={attachments} />{call && <div className="mt-1.5 text-[11px] leading-relaxed text-ink-secondary">{call.botIds.length > 1 ? "These references will be shared in the group when the event starts." : "These references stay with the event and are available when you join the group."}</div>}</DrawerField>}
        {!isCall && safetyLimit != null && <DrawerField label={t("routines.drawer.runLimit")}><div className="text-[12.5px] text-ink">{t("routines.then.limit", { time: durationLabel(safetyLimit) })}</div></DrawerField>}
        {routine?.level && <DrawerField label={t("routines.level.label")}><div className="text-[12.5px] text-ink">{t(LEVEL_NAMES[routine.level])}</div></DrawerField>}
        {routine?.starts?.length ? <DrawerField label={t("routines.cameIn.title")}><CameIn routineId={routine.id} version={`${routine.updatedAt}/${itsRuns.length}`} runs={itsRuns} onOpenRun={onOpenRun} /></DrawerField> : null}
        {!isCall && (
          <DrawerField label={t("routines.logs")} action={routine && <button type="button" onClick={() => { dispatch({ type: "showRoutines", section: "logs", routineId: routine.id, botId: routine.botId }); onClose(); }} className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-accent-text hover:bg-raised"><FileText size={11} />{t("routines.drawer.allRuns")}</button>}>
            {recentRuns.length === 0
              ? <div className="text-[12px] text-ink-secondary">{t("routines.drawer.noRuns")}</div>
              : <div className="space-y-1">{recentRuns.map((recent) => <RecentRunRow key={recent.id} run={recent} current={recent.id === run?.id} onOpen={() => onOpenRun?.(recent)} />)}</div>}
          </DrawerField>
        )}
        {error && <div role="alert" className="rounded-lg bg-danger/10 px-3 py-2 text-[11.5px] text-danger">{error}</div>}
      </div>

      <div className="space-y-2 border-t border-hairline/40 px-4 py-3">
        {routine && (
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={runRoutineNow} disabled={working} className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-[12px] font-semibold text-accent-ink hover:brightness-110 disabled:opacity-50">{starting ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}{starting ? t("routines.starting") : t("routines.runNow")}</button>
            {!on && shownState !== "finished" && <button disabled={working} onClick={() => switchTo(true)} className={switchClass}><Play size={13} />{t("routines.turnOn")}</button>}
            {routine.enabled && <button disabled={working} onClick={() => switchTo(false)} className={switchClass}><Pause size={13} />{t("routines.turnOff")}</button>}
          </div>
        )}
        {routine && <p className="text-[11.5px] text-ink-tertiary">{holdsOutside(routine) ? t("routines.form.fromApp", { name: primary?.name ?? t("routines.who.bot") }) : routine.target === "room-goal" ? t("routines.realRunRoom") : t("routines.realRun", { name: primary?.name ?? t("routines.who.bot") })}</p>}
        <div className="flex flex-wrap items-center gap-1">
          {roomId && <button onClick={() => onOpenRoom(roomId)} className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-[12px] font-semibold text-accent-ink hover:brightness-110"><ExternalLink size={13} />Join group</button>}
          {call && call.botIds.length > 1 && <button onClick={joinRoom} disabled={working} className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-2 text-[12px] font-semibold text-accent-ink hover:brightness-110 disabled:opacity-50"><ExternalLink size={13} />Join group</button>}
          {threadTarget && <button type="button" data-open-its-thread={threadTarget} onClick={openItsThread} className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink"><ExternalLink size={13} />{t("routines.openItsThread")}</button>}
          {run && ["queued", "running", "waiting"].includes(run.status) && <button onClick={() => void invoke(`/api/routine-runs/${run.id}/cancel`)} disabled={working} className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40"><X size={13} />Cancel run</button>}
          <div className="ml-auto flex items-center gap-1">
            {(routine || call) && <button onClick={onEdit} className="rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-ink hover:bg-raised">{t("routines.edit")}</button>}
            {(routine || call) && <button onClick={() => void deleteEvent()} className="rounded-lg p-2 text-ink-secondary hover:bg-danger/10 hover:text-danger" title={t("routines.delete")} aria-label={t("routines.delete")}><Trash2 size={14} /></button>}
          </div>
        </div>
      </div>
    </aside>
  );
}

function DrawerField({ label, action, children }: { label: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section>
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <h3 className="text-[10.5px] font-semibold uppercase tracking-wider text-ink-tertiary">{label}</h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function runDurationLabel(run: RoutineRun): string | null {
  if (run.startedAt == null || run.finishedAt == null || run.finishedAt < run.startedAt) return null;
  const seconds = Math.round((run.finishedAt - run.startedAt) / 1_000);
  if (seconds < 60) return `${seconds}s`;
  return durationLabel(Math.round(seconds / 60));
}

function RecentRunRow({ run, current, onOpen }: { run: RoutineRun; current: boolean; onOpen: () => void }) {
  const at = run.startedAt ?? run.scheduledFor;
  const duration = runDurationLabel(run);
  const ok = run.status === "completed" && (!run.goalStatus || run.goalStatus === "completed");
  const problem = isRoutineProblemRun(run) || run.goalStatus === "failed" || run.goalStatus === "blocked";
  const active = ["queued", "running", "waiting"].includes(run.status);
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-label={t("routines.openRun", { name: run.routineName, status: routineRunLabel(run) })}
      aria-current={current || undefined}
      className={cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-raised", current && "bg-raised")}
    >
      {ok
        ? <CheckCircle2 size={14} className="shrink-0 text-success" aria-hidden="true" />
        : problem
          ? <XCircle size={14} className="shrink-0 text-danger" aria-hidden="true" />
          : active
            ? <Loader2 size={14} className="shrink-0 animate-spin text-accent" aria-hidden="true" />
            : <CircleAlert size={14} className="shrink-0 text-ink-tertiary" aria-hidden="true" />}
      <span className="min-w-0 flex-1 truncate text-[12px] text-ink">{new Date(at).toLocaleDateString([], { month: "short", day: "numeric" })}</span>
      <span className="shrink-0 text-[11px] tabular-nums text-ink-secondary">{niceTime(at)}{duration ? ` · ${duration}` : ""}</span>
    </button>
  );
}

/** Which thread the routine's one "Open its thread" opens (UI-52): where
 * the results went, else where the run ran, else a room goal's room. */
export function routineThreadTarget(input: { canOpenExecution: boolean; canOpenResults: boolean; roomGoal: boolean }): "execution" | "results" | "room" | null {
  if (input.canOpenResults) return "results";
  if (input.canOpenExecution) return "execution";
  if (input.roomGoal) return "room";
  return null;
}
