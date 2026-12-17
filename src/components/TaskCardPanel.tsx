// Phase 1b (1b-01): what a room thread is for. While features.taskThreads is
// on, each wire GroupTask carries its kind, status and card state; a thread
// with a card shows it above the messages, where the owner edits it, closes
// the thread or reopens it. Closed threads sit in a collapsed list in the
// thread picker. Nothing here shows while the flag is off: the tasks then
// carry no kind.
//
// 1b-05: while the thread has a discussion open, the card shows "Round n of
// 3" (rounds that ran out of its budget) and the owner's grant of 3 more.
import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight, ClipboardList } from "lucide-react";
import { request } from "@/lib/api";
import { routingRoutes } from "../../shared/api/routing";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { cn } from "@/lib/cn";
import {
  DISCUSSION_ROUNDS,
  TASK_CARD_LIMITS,
  type RoomDiscussionState,
  type RoomThreadKind,
  type RoomThreadView,
  type RoomThreadWireFields,
  type TaskCard,
} from "../../shared/routing";
import type { GroupTask } from "../../shared/wire";
import { errorText } from "./ModelPoolSettings";
import { SideSheet } from "./SideSheet";

const KIND_KEYS: Record<RoomThreadKind, LocaleKey> = {
  overview: "room.threads.kind.overview",
  task: "room.threads.kind.task",
  decision: "room.threads.kind.decision",
  question: "room.threads.kind.question",
};

const FIELD = "w-full min-w-0 rounded-md border border-hairline/40 bg-raised/60 px-2 py-1 text-[12.5px] text-ink outline-none focus:border-accent";
const BUTTON = "rounded-md border border-hairline/40 px-2 py-0.5 text-[12px] text-ink hover:bg-raised disabled:opacity-40";

/** The thread record fields of a room's task as the server sent them
 * (GroupTask carries RoomThreadWireFields); null while task threads are off,
 * which is when the task carries no kind. */
export function roomThreadFields(task: GroupTask | null | undefined): RoomThreadWireFields | null {
  if (!task?.kind) return null;
  return {
    kind: task.kind,
    status: task.status ?? "open",
    hasCard: task.hasCard ?? false,
    cardVersion: task.cardVersion ?? 0,
    ...(task.discussion ? { discussion: task.discussion } : {}),
  };
}

/** The thread's discussion: its round, and the owner's grant. The new
 * budget reaches the card through the room's wire state. */
function DiscussionLine({ groupId, threadId, discussion, disabled }: { groupId: string; threadId: string; discussion: RoomDiscussionState; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const grant = async () => {
    setBusy(true);
    setError("");
    try {
      await request(routingRoutes.grantDiscussionRounds, { params: { groupId, threadId } });
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-discussion={discussion.discussionId} className="mt-1 flex flex-wrap items-center gap-2 text-[12px] text-ink-secondary">
      <span data-discussion-round="">{t("room.threads.discussion.round", { used: String(discussion.roundsUsed), budget: String(discussion.budget) })}</span>
      {discussion.status === "waiting_owner" && <span>{t("room.threads.discussion.waiting")}</span>}
      <span className="flex-1" />
      <button type="button" className={BUTTON} disabled={disabled || busy} onClick={() => void grant()}>
        {t("room.threads.discussion.grant", { count: String(DISCUSSION_ROUNDS.grant) })}
      </button>
      {error && <p role="alert" className="w-full text-[12px] text-danger">{error}</p>}
    </div>
  );
}

export function ThreadKindChip({ kind }: { kind: RoomThreadKind }) {
  if (kind === "overview") return null;
  return (
    <span data-thread-kind={kind} className="shrink-0 rounded-full border border-hairline/50 px-1.5 text-[10.5px] font-medium text-ink-secondary">
      {t(KIND_KEYS[kind])}
    </span>
  );
}

const linesOf = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

/** The card fields as a form edits them. */
function CardFields({ draft, onChange, disabled }: { draft: TaskCard; onChange: (next: TaskCard) => void; disabled: boolean }) {
  return (
    <div className="space-y-2">
      <label className="block text-[12px] text-ink-secondary">
        {t("room.threads.card.brief")}
        <textarea value={draft.brief} disabled={disabled} maxLength={TASK_CARD_LIMITS.brief} rows={3} className={cn(FIELD, "mt-1")}
          onChange={(event) => onChange({ ...draft, brief: event.target.value })} />
      </label>
      <label className="block text-[12px] text-ink-secondary">
        {t("room.threads.card.doneCheck")}
        <textarea value={draft.doneCheck} disabled={disabled} maxLength={TASK_CARD_LIMITS.doneCheck} rows={2} className={cn(FIELD, "mt-1")}
          onChange={(event) => onChange({ ...draft, doneCheck: event.target.value })} />
      </label>
      <label className="block text-[12px] text-ink-secondary">
        {t("room.threads.card.openQuestionsHint")}
        <textarea value={draft.openQuestions.join("\n")} disabled={disabled} rows={2} className={cn(FIELD, "mt-1")}
          onChange={(event) => onChange({ ...draft, openQuestions: event.target.value.split("\n") })} />
      </label>
    </div>
  );
}

const cleanCard = (draft: TaskCard): TaskCard => ({ brief: draft.brief.trim(), doneCheck: draft.doneCheck.trim(), openQuestions: linesOf(draft.openQuestions.join("\n")) });

/** The active thread's card, above the messages. Shown for a thread whose
 * kind is not `overview`, or that is closed. Mark done appears while the
 * thread is open and its done check is met (`doneMet`, UI-31: the newest
 * run that reported to the thread finished the work); it closes the thread. */
export function TaskCardPanel({ groupId, threadId, fields, doneMet = false }: { groupId: string; threadId: string; fields: RoomThreadWireFields; doneMet?: boolean }) {
  const [view, setView] = useState<RoomThreadView | null>(null);
  const [editing, setEditing] = useState<TaskCard | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const params = { groupId, threadId };

  // Read again whenever the card or the status changes on the wire.
  useEffect(() => {
    let live = true;
    setError("");
    request(routingRoutes.roomThreads, { params: { groupId } })
      .then((reply) => live && setView(reply.threads.find((thread) => thread.threadId === threadId) ?? null))
      .catch((cause: unknown) => live && setError(errorText(cause)));
    return () => {
      live = false;
    };
  }, [groupId, threadId, fields.cardVersion, fields.status]);

  const send = async (change: () => Promise<{ thread: RoomThreadView }>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      setView((await change()).thread);
      setEditing(null);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const card = view?.card ?? null;
  const closed = fields.status === "closed";
  return (
    <div className="w-full px-5">
      <div data-task-card={threadId} className="mb-2 rounded-lg border border-hairline/40 bg-raised/40 px-3 py-2">
        <div className="flex items-center gap-2">
          <ClipboardList size={13} className="shrink-0 text-ink-secondary" aria-hidden="true" />
          <ThreadKindChip kind={fields.kind} />
          {closed && <span className="text-[11.5px] text-ink-secondary">{t("room.threads.closedBadge")}</span>}
          <span className="flex-1" />
          {!closed && card && !editing && (
            <button type="button" className={BUTTON} disabled={busy} onClick={() => setEditing({ ...card })}>{t("room.threads.card.edit")}</button>
          )}
          {!closed && doneMet && !editing && (
            <button type="button" data-mark-done="" title={t("room.threads.markDoneHint")} disabled={busy}
              className="rounded-md bg-accent px-2 py-0.5 text-[12px] font-semibold text-white hover:brightness-110 disabled:opacity-40"
              onClick={() => void send(() => request(routingRoutes.closeRoomThread, { params, body: {} }))}>{t("room.threads.markDone")}</button>
          )}
          {closed ? (
            <button type="button" className={BUTTON} disabled={busy} onClick={() => void send(() => request(routingRoutes.reopenRoomThread, { params }))}>{t("room.threads.reopen")}</button>
          ) : (
            <button type="button" className={BUTTON} disabled={busy} onClick={() => void send(() => request(routingRoutes.closeRoomThread, { params, body: {} }))}>{t("room.threads.close")}</button>
          )}
        </div>
        {error && <p role="alert" className="mt-1 text-[12px] text-danger">{error}</p>}
        {!closed && fields.discussion && <DiscussionLine groupId={groupId} threadId={threadId} discussion={fields.discussion} disabled={busy} />}
        {editing ? (
          <div className="mt-2">
            <CardFields draft={editing} onChange={setEditing} disabled={busy} />
            <div className="mt-2 flex justify-end gap-2">
              <button type="button" className={BUTTON} disabled={busy} onClick={() => setEditing(null)}>{t("room.threads.cancel")}</button>
              <button type="button" className={BUTTON} disabled={busy}
                onClick={() => void send(() => request(routingRoutes.editRoomThreadCard, { params, body: { card: cleanCard(editing) } }))}>{t("room.threads.save")}</button>
            </div>
          </div>
        ) : card ? (
          <dl className="mt-1 space-y-1 text-[12.5px]">
            <div><dt className="inline font-medium text-ink-secondary">{t("room.threads.card.brief")}: </dt><dd dir="auto" className="inline whitespace-pre-wrap text-ink">{card.brief}</dd></div>
            {card.doneCheck && <div><dt className="inline font-medium text-ink-secondary">{t("room.threads.card.doneCheck")}: </dt><dd dir="auto" className="inline whitespace-pre-wrap text-ink">{card.doneCheck}</dd></div>}
            {card.openQuestions.length > 0 && (
              <div>
                <dt className="font-medium text-ink-secondary">{t("room.threads.card.openQuestions")}</dt>
                <dd><ul className="list-disc pl-5 text-ink">{card.openQuestions.map((question, index) => <li key={index} dir="auto">{question}</li>)}</ul></dd>
              </div>
            )}
          </dl>
        ) : view && <p className="mt-1 text-[12px] text-ink-secondary">{t("room.threads.card.none")}</p>}
      </div>
    </div>
  );
}

/** The closed threads, collapsed until the owner opens the list. */
export function ClosedThreadList({ tasks, activeThreadId, onSwitch }: {
  tasks: ReadonlyArray<{ threadId: string; title: string; kind?: RoomThreadKind }>;
  activeThreadId: string;
  onSwitch: (threadId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!tasks.length) return null;
  return (
    <div data-closed-threads="" className="border-t border-hairline/30">
      <button type="button" aria-expanded={open} onClick={() => setOpen((value) => !value)}
        className="flex w-full items-center gap-1.5 px-3 py-1.5 text-left text-[11.5px] font-medium text-ink-secondary hover:bg-raised/40">
        {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        {t("room.threads.closedList", { count: tasks.length })}
      </button>
      {open && tasks.map((task) => (
        <button key={task.threadId} type="button" data-closed-thread={task.threadId} onClick={() => onSwitch(task.threadId)}
          className={cn("flex w-full items-center gap-2 px-6 py-1.5 text-left text-[12.5px] text-ink-secondary hover:bg-raised/40", task.threadId === activeThreadId && "bg-raised/60")}>
          <span dir="auto" className="min-w-0 flex-1 truncate">{task.title}</span>
          {task.kind && <ThreadKindChip kind={task.kind} />}
        </button>
      ))}
    </div>
  );
}

const CREATABLE: RoomThreadKind[] = ["task", "decision", "question"];

/** QW-9: the owner's new thread with a kind and a card, in a side sheet.
 * Create and open makes it and hands its id to `onCreated`, which opens it;
 * a plain thread, without a card, stays one step away. */
export function NewTaskSheet({ groupId, onClose, onCreated, onPlainThread }: {
  groupId: string;
  onClose: () => void;
  onCreated: (threadId: string) => void;
  onPlainThread: () => void;
}) {
  const [kind, setKind] = useState<RoomThreadKind>("task");
  const [title, setTitle] = useState("");
  const [draft, setDraft] = useState<TaskCard>({ brief: "", doneCheck: "", openQuestions: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const create = async () => {
    setBusy(true);
    setError("");
    try {
      const { thread } = await request(routingRoutes.createRoomThread, { params: { groupId }, body: { kind, title: title.trim(), card: cleanCard(draft) } });
      onCreated(thread.threadId);
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  };
  const label = "block text-[12.5px] font-medium text-ink";
  const footer = (
    <div className="flex items-center gap-2">
      <button type="button" className="mr-auto text-[12.5px] text-ink-secondary hover:text-ink hover:underline disabled:opacity-40" disabled={busy} onClick={onPlainThread}>
        {t("room.threads.new.plain")}
      </button>
      <button type="button" className={BUTTON} disabled={busy} onClick={onClose}>{t("room.threads.cancel")}</button>
      <button type="submit" form="new-task-form" disabled={busy || !title.trim()}
        className="rounded-md bg-accent px-3 py-1 text-[12.5px] font-semibold text-white hover:brightness-110 disabled:opacity-40">
        {t("room.threads.new.createOpen")}
      </button>
    </div>
  );
  return (
    <SideSheet title={t("room.threads.new.sheetTitle")} onClose={onClose} footer={footer} testId="new-task-sheet">
      <form id="new-task-form" data-new-room-thread="" className="space-y-3" onSubmit={(event) => {
        event.preventDefault();
        if (!busy && title.trim()) void create();
      }}>
        <label className={label}>
          {t("room.threads.new.name")}
          <input value={title} disabled={busy} maxLength={80} className={cn(FIELD, "mt-1 py-1.5")} onChange={(event) => setTitle(event.target.value)} />
        </label>
        <label className={label}>
          {t("room.threads.new.brief")}
          <textarea value={draft.brief} disabled={busy} maxLength={TASK_CARD_LIMITS.brief} rows={4} className={cn(FIELD, "mt-1")}
            onChange={(event) => setDraft({ ...draft, brief: event.target.value })} />
        </label>
        <label className={label}>
          {t("room.threads.new.doneWhen")}
          <textarea value={draft.doneCheck} disabled={busy} maxLength={TASK_CARD_LIMITS.doneCheck} rows={2} className={cn(FIELD, "mt-1")}
            onChange={(event) => setDraft({ ...draft, doneCheck: event.target.value })} />
        </label>
        <label className={label}>
          {t("room.threads.new.questions")}
          <textarea value={draft.openQuestions.join("\n")} disabled={busy} rows={2} className={cn(FIELD, "mt-1")}
            onChange={(event) => setDraft({ ...draft, openQuestions: event.target.value.split("\n") })} />
        </label>
        <label className={label}>
          {t("room.threads.new.kind")}
          <select value={kind} disabled={busy} className={cn(FIELD, "mt-1")}
            onChange={(event) => setKind(event.target.value as RoomThreadKind)}>
            {CREATABLE.map((option) => <option key={option} value={option}>{t(KIND_KEYS[option])}</option>)}
          </select>
        </label>
        {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      </form>
    </SideSheet>
  );
}
