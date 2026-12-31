// The one form of a routine, for a new one, a change, and what a bot prepared.
// It opens as the lines of its card, and each line opens in place. Saving
// goes through the shared reader (routine-draft.ts), as every other way does.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { ChevronDown, X } from "lucide-react";
import { useBotEditor } from "@/components/bot-settings/BotEditorContext";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { appendComposerDraft } from "@/lib/drafts";
import { t } from "@/lib/i18n";
import { boatCapableEngine } from "@/lib/remote-desktop";
import { doWords, changedLines, LINE_NAMES, conditionWords, madeWords, moreWords, routineTrouble, startWords, thenWords, turnedOnWords, whenWords, whoWords } from "@/lib/routine-words";
import type { Routine, RoutineRunOn } from "@/lib/routines";
import { useShowThreads } from "@/lib/thread-preferences";
import { shallowEqual, useAppSelector, useStoreActions } from "@/state/app-store";
import { openBotThread, type Bot } from "@/state/store";
import { holdsOutside, MAX_STARTS, readRoutineVersion, type RoutineLine } from "../../../shared/routine-version";
import { RoutineScheduleNote } from "../RoutineScheduleNote";
import { AppStartFields } from "./AppStartFields";
import { nextHour, roomCanRunGoal } from "./calendar-model";
import { fieldClass, KindChoice } from "./form-parts";
import { LatelyList } from "./LatelyList";
import { MoreFields } from "./MoreFields";
import { NextRuns } from "./NextRuns";
import { fieldsFor, OnlyIfFields } from "./OnlyIfFields";
import { PastVersions, VersionLines } from "./PastVersions";
import { MAX_CONDITIONS } from "../../../shared/routine-conditions";
import { canPin, draftOf, INTERVAL_LIMIT_MINUTES, leavesBehind, newDraft, readDraft, readFormWhen, rebase, withoutStart, withStart, withTime, type RoutineDraft } from "./routine-draft";
import { ThenFields } from "./ThenFields";
import { missingSettings, offerOf, useLately, useOfferedReads, useOfferedStarts } from "./use-app-starts";
import { AlsoGet, missingArguments, readOfferOf } from "./AlsoGet";
import { useFilePicker } from "./use-file-picker";
import { WhenFields } from "./WhenFields";
import { WhoFields } from "./WhoFields";

/** What goes along when a person changes between a routine and a call. */
export interface Typed { name: string; text: string }

export interface RoutineFormProps {
  /** The routine to change. Without one the form makes a new one. */
  routine?: Routine;
  /** Where a new one starts: the time and the bot that were pointed at. */
  at?: number;
  botId?: string;
  typed?: Typed;
  bots: Bot[];
  lockedBotId?: string;
  defaultRunOn?: RoutineRunOn;
  /** The person wants to plan a call instead. What they typed goes along. */
  onCall?: (typed: Typed) => void;
  onClose: () => void;
}

const offer = "rounded-lg bg-card px-3 py-1.5 text-[12.5px] font-medium text-accent-text hover:bg-raised disabled:opacity-40";
const add = "rounded-lg border border-hairline/50 px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-raised disabled:opacity-40";
const quiet = "rounded-lg px-3 py-2 text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-40";

function Notice({ tone = "calm", ref, children }: { tone?: "calm" | "warning"; ref?: Ref<HTMLDivElement>; children: ReactNode }) {
  return <div ref={ref} role="status" tabIndex={-1} className={cn("outline-none focus:ring-2 focus:ring-accent-border space-y-2 rounded-xl px-3.5 py-3 text-[12.5px] leading-relaxed text-ink", tone === "warning" ? "bg-warning/10" : "bg-inset")}>{children}</div>;
}

function Line({ line, words, open, problem, onToggle, children }: { line: RoutineLine; words: string; open: boolean; problem?: string; onToggle: () => void; children: ReactNode }) {
  const id = `routine-line-${line}`;
  return <div className="border-t border-hairline/40 first:border-t-0">
    <button type="button" aria-expanded={open} aria-controls={id} onClick={onToggle} className="flex w-full items-baseline gap-3 rounded-lg px-1 py-3 text-left hover:bg-raised/40">
      <span className="w-14 shrink-0 text-[12.5px] text-ink-secondary">{t(LINE_NAMES[line])}</span>
      <span className={cn("min-w-0 flex-1 text-[13.5px] text-ink", !open && "line-clamp-2 whitespace-pre-wrap break-words")}>{open && line === "do" ? "" : words}</span>
      <ChevronDown size={14} aria-hidden="true" className={cn("shrink-0 self-center text-ink-tertiary transition-transform motion-reduce:transition-none", open && "rotate-180")} />
    </button>
    {problem && <p role="alert" className="pb-2 pl-[72px] text-[12px] text-danger">{problem}</p>}
    {open && <div id={id} className="pb-4 pl-1 sm:pl-[72px]">{children}</div>}
  </div>;
}

export function RoutineForm({ routine: given, at: pointedAt, botId, bots, lockedBotId, defaultRunOn, typed, onCall, onClose }: RoutineFormProps) {
  const store = useAppSelector((state) => ({ bots: state.bots, groups: state.groups, instances: state.instances, config: state.config, routines: state.routines }), shallowEqual);
  const { dispatch } = useStoreActions();
  const { request: send, draft: creatingBot } = useBotEditor();
  const showThreads = useShowThreads();
  // The routine this form started from, and the one there is now: a bot or
  // another screen may have changed it since.
  const [base, setBase] = useState(given);
  const live = given && (store.routines.find((routine) => routine.id === given.id) ?? given);
  const [at] = useState(() => pointedAt ?? nextHour());
  const [draft, setDraft] = useState<RoutineDraft>(() => given ? draftOf(given, at)
    : { ...newDraft({ at, botId: lockedBotId ?? botId ?? bots[0]?.id ?? "", runOn: defaultRunOn }), ...typed });
  /** A new routine's time that nobody has touched gives way to an app. */
  const [firstWhen] = useState(draft.when);
  const [open, setOpen] = useState<RoutineLine | null>(given ? null : "do");
  // Once a person opens a line themselves, they are there to type in it.
  const [pointed, setPointed] = useState(Boolean(given));
  const [limitTouched, setLimitTouched] = useState(false);
  /** What the person asked for last, so that what is in its way is said. */
  const [tried, setTried] = useState<false | "save" | "on">(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDivElement>(null);
  useModalDialog(dialog, onClose);

  const choice = useRef<HTMLDivElement>(null);
  const doing = useRef<HTMLTextAreaElement>(null);
  const files = useFilePicker((added) => setDraft((current) => current.runOn === "cloud" ? current : { ...current, attachments: [...current.attachments, ...added].slice(0, 20) }));

  // One that is being made is not in the store yet, and a room has more bots
  // than the one whose settings this form was opened from.
  const everyone = [...bots, ...store.bots.filter(({ id }) => !bots.some((bot) => bot.id === id))];
  const names = { bots: everyone, groups: store.groups };
  const bot = everyone.find((candidate) => candidate.id === draft.botId);
  const started = useMemo(() => base && { routine: base, draft: draftOf(base, at) }, [base, at]);
  const now = Date.now();
  const read = readDraft(draft, now, started);
  const when = readFormWhen(draft, now, started);
  const schedule = "schedule" in when ? when.schedule ?? null : null;
  const { starts, onlyIf } = draft, fromApp = starts.length > 0, outside = holdsOutside(draft);
  // A bot that is being made gets its routines from apps once it is there.
  const offered = useOfferedStarts(!creatingBot), { offers } = offered;
  const readOffers = useOfferedReads(!creatingBot);
  const { lately, lookAgain } = useLately(starts, offers);
  const needed = starts.flatMap((start) => { const offer = offerOf(offers, start); return offer ? missingSettings(offer, start).map(({ words }) => words) : []; })[0];
  const neededRead = draft.reads.flatMap((one) => { const offer = readOfferOf(readOffers, one); return offer ? missingArguments(offer, one).map(({ words }) => words) : []; })[0];
  // On, it would run at once: its only time is behind it. One that starts
  // from an app goes on for that alone.
  const passed = !live?.enabled && !fromApp && schedule?.type === "once" && schedule.at <= now;
  const problems = [...(tried && "problems" in read ? read.problems : []), ...(tried === "on" && passed ? [{ line: "when" as const, words: t("routines.when.problem.past") }] : []),
    ...(tried === "on" && needed !== undefined ? [{ line: "when" as const, words: t("routines.start.fillIn", { setting: needed }) }] : []),
    ...(tried === "on" && neededRead !== undefined ? [{ line: "do" as const, words: t("routines.start.fillIn", { setting: neededRead }) }] : [])];
  const problemOf = (line: RoutineLine) => problems.filter((problem) => problem.line === line).map((problem) => problem.words).join(" ") || undefined;
  const change = (patch: Partial<RoutineDraft>) => setDraft((current) => ({ ...current, ...patch }));

  /** What a start says, to be named in the text: the run gets its value beside
   * the text, marked as what someone outside wrote. */
  const named = fromApp ? starts.flatMap(({ id }) => fieldsFor(draft, offers, id)).filter((field, place, all) => all.findIndex(({ key }) => key === field.key) === place) : [];
  const caret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (caret.current !== null) doing.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  }, [draft.text]);
  const putIn = (key: string) => {
    const at = doing.current?.selectionStart ?? draft.text.length, end = doing.current?.selectionEnd ?? at;
    const before = draft.text.slice(0, at), name = `${before && !/\s$/.test(before) ? " " : ""}{${key}}`;
    caret.current = before.length + name.length;
    change({ text: before + name + draft.text.slice(end) });
    doing.current?.focus();
  };

  const versionOf = (routine: Routine) => { const answer = readRoutineVersion(routine, { now, saved: true }); return answer.ok ? answer.version : null; };
  const liveVersion = live && versionOf(live);
  const baseVersion = base && versionOf(base);
  const changedByOthers = liveVersion && baseVersion ? changedLines(baseVersion, liveVersion) : [];
  const edited = !started || JSON.stringify(draft) !== JSON.stringify(started.draft);
  const start = (routine: Routine) => { setBase(routine); setDraft(draftOf(routine, at)); setTried(false); setError(""); };
  /** The routine as it is now under what the person typed. */
  const settle = (routine: Routine) => { setBase(routine); if (started) setDraft((current) => rebase(current, started.draft, draftOf(routine, at))); setError(""); };
  const unsettled = Boolean(live && edited && changedByOthers.length);
  // Nothing of the person's is lost by showing the newer one.
  if (live && changedByOthers.length && !edited) start(live);

  // A button that goes away with what it did leaves the keys with the page.
  useEffect(() => { if (!document.activeElement || document.activeElement === document.body) dialog.current?.focus(); }, [busy, base, live]);
  // So does one of a part of the form that draws itself anew.
  useEffect(() => {
    const seen = new MutationObserver(() => { if (document.activeElement === document.body) dialog.current?.focus(); });
    seen.observe(dialog.current!, { childList: true, subtree: true });
    return () => seen.disconnect();
  }, []);

  /** Sends one change of the routine and takes the answer as the new start. */
  const act = async (change: object, done: (routine: Routine) => void) => {
    if (busy) return;
    setBusy(true);
    setError("");
    // A change by someone else that has not reached this screen is not overwritten.
    const body = live && !creatingBot ? { ...change, seen: live.updatedAt } : change;
    try {
      const { routine } = await send(live ? `/api/routines/${live.id}` : "/api/routines", { method: live ? "PATCH" : "POST", body: JSON.stringify(body) }) as { routine: Routine };
      dispatch({ type: "routinePatched", routine });
      done(routine);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };
  /** `on` is left out for a change that leaves on or off as it is. */
  const save = (on?: boolean) => {
    // Whose words stay is the person's choice, and it is made above.
    if (unsettled) return choice.current?.focus();
    setTried(on ? "on" : "save");
    if ("problems" in read) { const first = read.problems[0]!.line; if (first !== "name") setOpen(first); return; }
    if (on && (passed || needed !== undefined)) return setOpen("when");
    if (on && neededRead !== undefined) return setOpen("do");
    void act({ ...read.input, ...(on === undefined ? {} : { enabled: on }) }, onClose);
  };

  const on = live?.enabled === true;
  const trouble = live ? routineTrouble(live) : "";
  // What was changed behind the person's back needs their word, not only a save.
  const needsWord = !on || live?.hold?.reason === "changed";
  const askBot = () => {
    const target = store.bots.find((candidate) => candidate.id === draft.botId);
    if (!live || !target) return;
    const threadId = target.mainThreadId ?? target.threadId;
    appendComposerDraft(`bot:${target.id}:${threadId}`, t("routines.form.askText", { name: live.name }));
    openBotThread(dispatch, target, threadId, showThreads);
    onClose();
  };
  const cloudReady = Boolean(store.config?.box?.configured && boatCapableEngine(store.instances, bot?.modelSelection.instanceId)?.snapshot.state === "available");
  const rooms = store.groups.filter(roomCanRunGoal);
  const line = (id: RoutineLine, words: string, children: ReactNode) => <Line key={id} line={id} words={words} open={open === id} problem={problemOf(id)} onToggle={() => { setPointed(true); setOpen(open === id ? null : id); }}>{children}</Line>;

  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-label={t(live ? "routines.form.change" : "routines.form.new")} tabIndex={-1} className="flex max-h-[94vh] w-full max-w-[640px] flex-col overflow-hidden rounded-2xl border border-hairline/60 bg-panel shadow-2xl outline-none">
      <div className="flex shrink-0 items-center gap-2 px-5 pt-4">
        <h2 className="min-w-0 flex-1 text-[13px] font-medium text-ink-secondary">{t(live ? "routines.form.change" : "routines.form.new")}</h2>
        {!live && onCall && <KindChoice kind="routine" onChange={() => onCall({ name: draft.name, text: draft.text })} />}
        <button type="button" onClick={onClose} aria-label={t("common.close")} className="rounded-full p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"><X size={16} /></button>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 pb-5 pt-2">
        <div>
          <input autoFocus={!live} value={draft.name} aria-label={t("routines.line.name")} placeholder={t("routines.form.namePlaceholder")} onChange={(event) => change({ name: event.target.value })}
            className="w-full bg-transparent py-1 text-[20px] font-semibold text-ink outline-none placeholder:font-normal placeholder:text-ink-tertiary" />
          {problemOf("name") && <p role="alert" className="text-[12px] text-danger">{problemOf("name")}</p>}
        </div>

        {trouble && <Notice tone="warning">{trouble}</Notice>}
        {live && unsettled && <Notice tone="warning" ref={choice}>
          <p>{t("routines.form.changedMeanwhile")}</p>
          {liveVersion && <VersionLines version={liveVersion} lines={changedByOthers} names={names} />}
          <div className="flex gap-1"><button type="button" className={offer} onClick={() => start(live)}>{t("routines.form.takeNew")}</button><button type="button" className={quiet} onClick={() => settle(live)}>{t("routines.form.keepMine")}</button></div>
        </Notice>}
        {live?.proposed && liveVersion && <Notice>
          <p>{t("routines.form.waiting")}</p>
          <VersionLines version={live.proposed} lines={changedLines(liveVersion, live.proposed)} names={names} />
          <div className="flex gap-1"><button type="button" disabled={busy} className={offer} onClick={() => void act({ proposed: "use" }, settle)}>{t("routines.form.useIt")}</button><button type="button" disabled={busy} className={quiet} onClick={() => void act({ proposed: "drop" }, settle)}>{t("routines.form.drop")}</button></div>
        </Notice>}

        <div>
          {line("when", [...(schedule ? [whenWords({ schedule })] : []), ...starts.map((start) => startWords(start, offers))].join(", ") || t("routines.when.choose"), <div className="space-y-4">
            {draft.timed && <WhenFields value={draft.when} onChange={(next) => change({
              when: next,
              ...(!live && !limitTouched && next.repeat !== draft.when.repeat ? { timeoutMinutes: next.repeat === "interval" ? INTERVAL_LIMIT_MINUTES : null } : {}),
            })} />}
            {starts.map((start) => <AppStartFields key={start.id} start={start} bot={bot?.name} offers={offered} onChange={(next) => change({ starts: starts.map((one) => one.id === start.id ? next : one) })} onRemove={() => change(withoutStart(draft, start.id))} />)}
            {(fromApp || offers.length > 0) && <div className="flex flex-wrap items-center gap-2">
              {offers.length > 0 && draft.groupId === null && starts.length + (draft.timed ? 1 : 0) < MAX_STARTS && <button type="button" className={add} disabled={!canPin(draft)} onClick={() => change(withStart(draft, draft.timed && (Boolean(live) || fromApp || pointedAt !== undefined || draft.when !== firstWhen)))}>{t("routines.start.add")}</button>}
              {fromApp && !draft.timed && starts.length < MAX_STARTS && <button type="button" className={add} disabled={!canPin(draft)} onClick={() => change(withTime(draft))}>{t("routines.start.addTime")}</button>}
              {fromApp && draft.timed && <button type="button" className={quiet} onClick={() => change({ timed: false })}>{t("routines.start.removeTime")}</button>}
              {fromApp && !canPin(draft) && <p className="w-full text-[12px] text-ink-secondary">{t("routines.start.noRoom", { count: MAX_CONDITIONS })}</p>}
              {draft.groupId !== null && <p className="text-[12px] text-ink-secondary">{t("routines.start.botsOnly")}</p>}
            </div>}
          </div>)}
          {fromApp && line("onlyIf", onlyIf.map((condition) => conditionWords(condition, { starts, offers })).join("; ") || t("routines.if.none"), <OnlyIfFields draft={draft} offers={offers} lately={lately} onChange={(next) => change({ onlyIf: next })} />)}
          {line("who", whoWords(draft, names), <WhoFields draft={draft} bots={bots} everyone={everyone} onNewBot={() => { dispatch({ type: "toggleNewBot", open: true }); onClose(); }} rooms={rooms} locked={Boolean(lockedBotId)} instances={store.instances} onChange={change} />)}
          {line("do", doWords(draft, readOffers) || t("routines.form.doEmpty"), <div className="space-y-2"><textarea ref={doing} autoFocus={pointed} aria-label={t("routines.line.do")} value={draft.text} onChange={(event) => change({ text: event.target.value })} rows={6} placeholder={t("routines.form.doPlaceholder")} className={cn(fieldClass, "w-full resize-y leading-relaxed placeholder:text-ink-tertiary")} />
            {named.length > 0 && <div role="group" aria-label={t("routines.do.fields")} className="flex flex-wrap items-center gap-1.5"><span className="text-[12px] text-ink-secondary">{t("routines.do.fields")}</span>
              {named.map((field) => <button key={field.key} type="button" onClick={() => putIn(field.key)} className="rounded-full bg-inset px-2.5 py-1 text-[11.5px] font-medium text-ink-secondary hover:text-ink">{field.words}</button>)}</div>}
            <AlsoGet draft={draft} offers={readOffers} starts={offers} onChange={(reads) => change({ reads })} /></div>)}
          {line("after", thenWords({
            resultsThreadId: draft.resultsThreadId, ...(draft.continuity && draft.when.repeat !== "once" && draft.groupId === null && !outside ? { continuity: true as const } : {}),
            ...(draft.overlap === "queue" && draft.timed && draft.when.repeat !== "once" ? { overlap: "queue" as const } : {}), ...(draft.timeoutMinutes ? { timeoutMinutes: draft.timeoutMinutes } : {}),
            ...(draft.perHour ? { perHour: draft.perHour } : {}), ...(draft.perDay ? { perDay: draft.perDay } : {}),
          }, draft, names, outside, fromApp), <ThenFields draft={draft} bot={bot} onChange={(patch) => { if ("timeoutMinutes" in patch) setLimitTouched(true); change(patch); }} />)}
          {line("more", moreWords(draft.groupId === null && !outside ? draft : { runOn: "maus" }), <MoreFields draft={draft} cloudReady={cloudReady} files={files} onChange={change} />)}
        </div>

        <div className="space-y-3 rounded-xl bg-inset/60 px-4 py-3">
          <NextRuns schedule={schedule} off={!on} />
          {fromApp && <LatelyList starts={starts} onlyIf={onlyIf} offers={offers} lately={lately} perHour={draft.perHour} perDay={draft.perDay} onLookAgain={lookAgain} />}
          <p className="text-[12px] leading-relaxed text-ink-secondary">{outside ? t("routines.form.fromApp", { name: bot?.name || t("routines.who.bot") }) : draft.groupId === null ? t("routines.form.rights", { name: bot?.name || t("routines.who.bot") }) : t("routines.form.rightsRoom")}</p>
          {leavesBehind(draft) && <p className="text-[12px] leading-relaxed text-warning">{t("routines.start.leaves")}</p>}
          <RoutineScheduleNote />
        </div>

        {live && !creatingBot && <div className="space-y-2">
          {[madeWords(live), turnedOnWords(live)].filter(Boolean).map((words) => <p key={words} className="text-[12px] text-ink-tertiary">{words}</p>)}
          {liveVersion && <PastVersions routine={live} current={liveVersion} names={names} busy={busy} onGoBack={(until) => void act({ goBackTo: until }, settle)} />}
        </div>}
        {error && <p role="alert" className="rounded-xl bg-danger/10 px-3 py-2.5 text-[12.5px] text-danger">{error}</p>}
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-hairline/40 px-5 py-3">
        {live && !creatingBot && bot && <button type="button" disabled={edited} aria-describedby={edited ? "routine-ask-help" : undefined} onClick={askBot} className={quiet}>{t("routines.form.ask", { name: bot.name })}</button>}
        {live && !creatingBot && bot && edited && <span id="routine-ask-help" className="text-[11.5px] text-ink-tertiary">{t("routines.form.askAfterSave")}</span>}
        <div className="ml-auto flex items-center gap-1.5">
          {needsWord && <button type="button" disabled={busy || files.busy} onClick={() => save(live ? undefined : false)} className={quiet}>{t(live ? "common.save" : "routines.form.saveOff")}</button>}
          <button type="button" disabled={busy || files.busy} onClick={() => save(needsWord ? true : undefined)} className="rounded-lg bg-accent px-4 py-2 text-[12.5px] font-semibold text-accent-ink hover:brightness-110 disabled:opacity-40">{t(!needsWord ? "common.save" : !live ? "routines.turnOn" : edited ? "routines.form.saveAndOn" : "routines.turnOn")}</button>
        </div>
      </div>
    </div>
  </div>;
}
