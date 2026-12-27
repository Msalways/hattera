// Plans a call: bots invited to a room at a time. Not a routine: nothing is
// done on its own, so it has none of a routine's lines.
import { useRef, useState } from "react";
import { X } from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { api } from "@/lib/api";
import type { CalendarCall, CalendarCallAttachment, CalendarCallInput } from "@/lib/calendar-calls";
import { t } from "@/lib/i18n";
import { durationLabel } from "@/lib/schedule-label";
import type { Bot } from "@/state/store";
import { EVENT_DURATION_OPTIONS } from "./calendar-model";
import { AttachmentChips, BotPicker } from "./editor-pickers";
import { Field, fieldClass, KindChoice } from "./form-parts";
import type { Typed } from "./RoutineForm";
import { useFilePicker } from "./use-file-picker";
import { readWhen, whenDraftFor, type Repeat } from "./when-draft";
import { WhenFields } from "./WhenFields";

const CALL_REPEATS: readonly Repeat[] = ["once", "daily", "weekdays", "days"];

export function CallEditor({ call, at, durationMinutes: length = 30, botIds: invited = [], bots, typed, onRoutine, onClose, onSaved }: {
  call?: CalendarCall;
  at: number;
  durationMinutes?: number;
  botIds?: string[];
  bots: Bot[];
  typed?: Typed;
  /** The person wants a routine instead. What they typed goes along. */
  onRoutine?: (typed: Typed) => void;
  onClose: () => void;
  onSaved: (call: CalendarCall) => void;
}) {
  const [name, setName] = useState(call?.name ?? typed?.name ?? "");
  const [text, setText] = useState(call?.description ?? typed?.text ?? "");
  const [started] = useState(() => whenDraftFor(call?.schedule, at));
  const [when, setWhen] = useState(started);
  const [durationMinutes, setDurationMinutes] = useState(call?.durationMinutes ?? length);
  const [botIds, setBotIds] = useState(call?.botIds ?? invited);
  const [attachments, setAttachments] = useState<CalendarCallAttachment[]>(call?.attachments ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const dialog = useRef<HTMLDivElement>(null);
  useModalDialog(dialog, onClose);
  const files = useFilePicker((added) => setAttachments((current) => [...current, ...added].slice(0, 20)));

  const save = async () => {
    const read = readWhen(when, Date.now(), call && { schedule: call.schedule, draft: started });
    if (!name.trim()) return setError(t("routines.problem.name"));
    if (!botIds.length) return setError(t("calls.needBots"));
    if ("problem" in read) return setError(t(read.problem));
    if (read.schedule.type !== "once" && read.schedule.type !== "daily") return;
    const input: CalendarCallInput = { name, description: text, botIds, schedule: read.schedule, durationMinutes, attachments };
    setBusy(true);
    setError("");
    try {
      const answer = await api<{ call: CalendarCall }>(call ? `/api/calendar-calls/${call.id}` : "/api/calendar-calls", { method: call ? "PATCH" : "POST", body: JSON.stringify(input) });
      onSaved(answer.call);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  const title = t(call ? "calls.change" : "calls.new");
  return <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-3" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
    <div ref={dialog} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} className="flex max-h-[94vh] w-full max-w-[640px] flex-col overflow-hidden rounded-2xl border border-hairline/60 bg-panel shadow-2xl outline-none">
      <div className="flex shrink-0 items-center gap-2 px-5 pt-4">
        <h2 className="min-w-0 flex-1 text-[13px] font-medium text-ink-secondary">{title}</h2>
        {!call && onRoutine && <KindChoice kind="call" onChange={() => onRoutine({ name, text })} />}
        <button type="button" onClick={onClose} aria-label={t("common.close")} className="rounded-full p-1.5 text-ink-secondary hover:bg-raised hover:text-ink"><X size={16} /></button>
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 pb-5 pt-2">
        <input autoFocus value={name} aria-label={t("routines.line.name")} placeholder={t("calls.namePlaceholder")} onChange={(event) => setName(event.target.value)}
          className="w-full bg-transparent py-1 text-[20px] font-semibold text-ink outline-none placeholder:font-normal placeholder:text-ink-tertiary" />
        <WhenFields value={when} repeats={CALL_REPEATS} onChange={setWhen} />
        <Field label={t("calls.length")}><select value={durationMinutes} onChange={(event) => setDurationMinutes(Number(event.target.value))} className={`${fieldClass} self-start`}>
          {EVENT_DURATION_OPTIONS.map((minutes) => <option key={minutes} value={minutes}>{durationLabel(minutes)}</option>)}
        </select></Field>
        <div className="space-y-1.5">
          <div className="text-[12px] text-ink-secondary">{t("routines.drawer.guests")}</div>
          {bots.length ? <BotPicker bots={bots} selected={botIds} multiple onChange={setBotIds} /> : <p className="text-[12.5px] text-ink-secondary">{t("routines.who.noBots")}</p>}
        </div>
        <Field label={t("routines.drawer.agenda")}><textarea value={text} onChange={(event) => setText(event.target.value)} rows={4} className={`${fieldClass} resize-y leading-relaxed`} /></Field>
        <div className="space-y-2">
          {files.input}
          <button type="button" onClick={files.open} disabled={files.busy} className="rounded-lg border border-hairline/50 px-3 py-1.5 text-[12.5px] font-medium text-ink hover:bg-raised disabled:opacity-50">{t(files.busy ? "routines.more.adding" : "routines.more.addFile")}</button>
          <AttachmentChips attachments={attachments} onRemove={(id) => setAttachments((current) => current.filter((file) => file.id !== id))} />
          {files.notice && <p className="text-[11.5px] text-warning">{files.notice}</p>}
        </div>
        {error && <p role="alert" className="rounded-xl bg-danger/10 px-3 py-2.5 text-[12.5px] text-danger">{error}</p>}
      </div>
      <div className="flex shrink-0 justify-end gap-1.5 border-t border-hairline/40 px-5 py-3">
        <button type="button" onClick={onClose} className="rounded-lg px-3 py-2 text-[12.5px] text-ink-secondary hover:bg-raised hover:text-ink">{t("common.cancel")}</button>
        <button type="button" disabled={busy || files.busy} onClick={() => void save()} className="rounded-lg bg-accent px-4 py-2 text-[12.5px] font-semibold text-accent-ink hover:brightness-110 disabled:opacity-40">{t(call ? "common.save" : "calls.plan")}</button>
      </div>
    </div>
  </div>;
}
