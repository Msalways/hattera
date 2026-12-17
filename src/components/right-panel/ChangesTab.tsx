// The right panel's Changes tab (SV-04): what each turn changed in the
// thread's project folder, newest turn first, each file with +n -m, its diff
// a click away, and Undo for a file or a whole turn. Undo restores the file
// from the folder's pre-turn snapshot only while it is still what the turn
// left; otherwise the server refuses and nothing is touched. An undone file
// is marked and offers Redo (UI-15), under the same check. An edit line's
// View opens this tab on its file.
import { FileMinus, FilePen, FilePlus, LoaderCircle, Plus, RotateCcw, RotateCw } from "lucide-react";
import { appendComposerDraft } from "@/lib/drafts";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { changesRoutes, type ChangesResponse, type ChangesTurn, type FileDiffResponse } from "../../../shared/api/changes";
import type { TurnFileChange } from "../../../shared/wire";
import type { Bot } from "@/state/store";
import { useAppSelector, useStoreActions } from "@/state/app-store";
import { changedFileFor, restoreTurn, type ChangesState, type RestoreDirection } from "@/state/changes";
import { request } from "@/lib/api";
import { cn } from "@/lib/cn";
import { initialPageEnd, nextPageEnd } from "@/lib/diff-paging";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ConfirmDialog } from "../ConfirmDialog";
import { BranchView, useBranchView } from "../changes/BranchView";

const REASONS: Record<NonNullable<ChangesResponse["reason"]>, LocaleKey> = {
  no_project_folder: "changes.reason.noProjectFolder",
  protected_folder: "changes.reason.protectedFolder",
  room: "changes.reason.room",
};

const ACTION = "flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50";

const STATUS_ICON = { added: FilePlus, changed: FilePen, deleted: FileMinus } as const;
const STATUS_WORD: Record<TurnFileChange["status"], LocaleKey> = { added: "changes.status.added", changed: "changes.status.changed", deleted: "changes.status.deleted" };

/** A diff line with the file line it is at: the new file's for added and
 * context lines, the old file's for a removed one, from the hunk headers. */
export interface DiffLine { text: string; line?: number }

export function numberDiffLines(lines: readonly string[]): DiffLine[] {
  let oldLine = 0;
  let newLine = 0;
  return lines.map((text) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      return { text };
    }
    if (text.startsWith("-")) return { text, line: oldLine++ };
    if (text.startsWith("+")) return { text, line: newLine++ };
    oldLine++;
    return { text, line: newLine++ };
  });
}

/** What a line comment adds to the message box: where, the line, the words. */
export function lineCommentText(path: string, line: DiffLine, comment: string): string {
  const where = line.line === undefined ? path : t("changes.comment.where", { path, line: line.line });
  return `${where}\n> ${line.text}\n${comment.trim()}`;
}

/** Calm diff lines: a tinted band for added and removed lines, ink text.
 * With `onComment`, each line takes a comment (K5): the plus beside it opens
 * a note, and Add puts the line and the note in the message box. A long
 * diff is drawn a page at a time (S-UI-4, src/lib/diff-paging.ts), with
 * "Show more" for the rest. */
export function DiffLines({ diff, onComment, focusLine }: { diff: string; onComment?: (line: DiffLine, comment: string) => void; focusLine?: number }) {
  const lines = useMemo(
    () => numberDiffLines(diff.replace(/\n$/, "").split("\n").filter((line) => !/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode)/.test(line))),
    [diff],
  );
  // UI-42: a link to a line opens the diff with that line (the new file's)
  // drawn, scrolled to and marked.
  const focusIndex = focusLine === undefined ? -1 : lines.findIndex((line) => line.line === focusLine && !line.text.startsWith("-"));
  const [shown, setShown] = useState(() => initialPageEnd(lines, focusIndex >= 0 ? focusIndex : null));
  // Another diff, or another line, starts its page again.
  const [drawnFor, setDrawnFor] = useState({ lines, focusIndex });
  if (drawnFor.lines !== lines || drawnFor.focusIndex !== focusIndex) {
    setDrawnFor({ lines, focusIndex });
    setShown(initialPageEnd(lines, focusIndex >= 0 ? focusIndex : null));
  }
  const focused = useRef<HTMLSpanElement | null>(null);
  useEffect(() => { focused.current?.scrollIntoView?.({ block: "center" }); }, [focusIndex, lines]);
  const [commenting, setCommenting] = useState<number | null>(null);
  const [note, setNote] = useState("");
  const add = (line: DiffLine) => {
    if (!note.trim() || !onComment) return;
    onComment(line, note);
    setNote("");
    setCommenting(null);
  };
  const left = lines.length - shown;
  return (
    <>
    <pre dir="ltr" tabIndex={0} aria-label={t("changes.diffAria")} className="max-h-[50vh] overflow-auto rounded-lg bg-inset py-2 font-mono text-[11.5px] leading-[1.55] text-ink" data-changes-diff>
      {lines.slice(0, shown).map((line, index) => (
        <Fragment key={index}>
          <span
            ref={index === focusIndex ? focused : undefined}
            data-diff-focused={index === focusIndex ? "" : undefined}
            className={cn(
              "group/line relative block px-2.5 whitespace-pre",
              onComment && line.line !== undefined && "ps-7",
              line.text.startsWith("+") && "bg-success/10",
              line.text.startsWith("-") && "bg-danger/10",
              line.text.startsWith("@@") && "text-ink-secondary",
              index === focusIndex && "outline outline-1 -outline-offset-1 outline-accent/60",
            )}
          >
            {onComment && line.line !== undefined && (
              <button
                type="button"
                onClick={() => { setCommenting(commenting === index ? null : index); setNote(""); }}
                aria-label={t("changes.comment.add", { line: line.line })}
                title={t("changes.comment.add", { line: line.line })}
                data-line-comment
                className="absolute start-1 top-0 flex h-[1.55em] w-5 items-center justify-center rounded text-accent-text opacity-0 hover:bg-raised focus-visible:opacity-100 group-hover/line:opacity-100 touch:opacity-100"
              >
                <Plus size={11} aria-hidden="true" />
              </button>
            )}
            {line.text || " "}
          </span>
          {commenting === index && (
            <span className="block whitespace-normal px-2.5 py-1.5 font-sans" data-line-comment-box>
              <textarea
                autoFocus
                value={note}
                onChange={(event) => setNote(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    add(line);
                  } else if (event.key === "Escape") {
                    event.preventDefault();
                    setCommenting(null);
                  }
                }}
                rows={2}
                aria-label={t("changes.comment.aria", { line: line.line ?? 0 })}
                placeholder={t("changes.comment.placeholder")}
                className="w-full resize-y rounded-md border border-hairline/60 bg-panel px-2 py-1 text-[12.5px] text-ink focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/50"
              />
              <span className="mt-1 flex justify-end gap-1.5">
                <button type="button" onClick={() => setCommenting(null)} className="rounded-md px-2 py-1 text-[12px] text-ink-secondary hover:bg-raised">{t("changes.comment.cancel")}</button>
                <button type="button" onClick={() => add(line)} disabled={!note.trim()} className="rounded-md bg-accent px-2 py-1 text-[12px] font-medium text-white disabled:opacity-40">{t("changes.comment.toMessage")}</button>
              </span>
            </span>
          )}
        </Fragment>
      ))}
    </pre>
    {left > 0 && (
      <button type="button" onClick={() => setShown(nextPageEnd(lines, shown))} className={cn(ACTION, "mt-1")} data-diff-more>
        {t("changes.diffMore", { count: Math.min(left, nextPageEnd(lines, shown) - shown), left })}
      </button>
    )}
    </>
  );
}

export function FileDiff({ botId, threadId, turnId, file, focusLine }: { botId: string; threadId: string; turnId: string; file: TurnFileChange; focusLine?: number }) {
  const [state, setState] = useState<{ status: "loading" } | { status: "ready"; diff: FileDiffResponse } | { status: "failed" }>({ status: "loading" });
  useEffect(() => {
    const controller = new AbortController();
    setState({ status: "loading" });
    request(changesRoutes.diff, { params: { threadId, turnId }, query: { path: file.path }, signal: controller.signal })
      .then((diff) => setState({ status: "ready", diff }))
      .catch(() => { if (!controller.signal.aborted) setState({ status: "failed" }); });
    return () => controller.abort();
  }, [threadId, turnId, file.path]);
  if (state.status === "loading") return <div role="status" className="flex justify-center p-3 text-ink-secondary"><LoaderCircle size={14} className="animate-spin" /></div>;
  if (state.status === "failed") return <p role="alert" className="text-[12px] text-ink-secondary">{t("changes.diffFailed")}</p>;
  if (state.diff.binary) return <p className="text-[12px] text-ink-secondary">{t("changes.binary")}</p>;
  return (
    <>
      <DiffLines diff={state.diff.diff} focusLine={focusLine} onComment={(line, comment) => appendComposerDraft(`bot:${botId}:${threadId}`, lineCommentText(file.path, line, comment))} />
      {state.diff.truncated && <p className="mt-1 text-[11.5px] text-ink-secondary">{t("changes.diffCut")}</p>}
    </>
  );
}

type UndoAsk = { turn: ChangesTurn; path?: string };

export function ChangesTab({ bot, state, reload }: { bot: Bot; state: ChangesState; reload: () => void }) {
  const focus = useAppSelector((app) => app.changesFocus);
  const [open, setOpen] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [ask, setAsk] = useState<UndoAsk | null>(null);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<{ tone: "ok" | "problem"; text: string } | null>(null);
  const rows = useRef(new Map<string, HTMLLIElement>());
  const changes = state.status === "ready" ? state.changes : null;
  const { dispatch } = useStoreActions();
  // UI-42: the file open here goes with the next message as a reference.
  const [viewing, setViewing] = useState<{ path: string; line?: number } | null>(null);
  useEffect(() => {
    dispatch({ type: "codeView", view: viewing ? { botId: bot.id, threadId: bot.threadId, file: viewing } : null });
  }, [dispatch, viewing, bot.id, bot.threadId]);
  useEffect(() => () => dispatch({ type: "codeView", view: null }), [dispatch]);
  // UI-40: the branch view, read again with every reload of the turns.
  const branch = useBranchView(bot.threadId, changes?.tracked ? changes : null);

  // An edit line's View: open that file in the newest turn that changed it.
  const focusAt = focus?.threadId === bot.threadId ? focus.at : null;
  // Keyed by turn and path, so a reload of the list (after an undo, on a
  // new turn) does not open and mark the file again.
  const targetKey = useMemo(() => {
    const found = changes && focus && focus.threadId === bot.threadId ? changedFileFor(changes, focus.path) : null;
    return found ? `${found.turnId}:${found.path}` : null;
  }, [changes, focus, bot.threadId]);
  const focusLine = focus?.threadId === bot.threadId ? focus.line : undefined;
  useEffect(() => {
    if (focusAt === null || !targetKey) return;
    setOpen(targetKey);
    setViewing({ path: targetKey.slice(targetKey.indexOf(":") + 1), ...(focusLine !== undefined ? { line: focusLine } : {}) });
    setFlash(targetKey);
    rows.current.get(targetKey)?.scrollIntoView?.({ block: "nearest" });
    const timer = setTimeout(() => setFlash(null), 2_400);
    return () => clearTimeout(timer);
  }, [focusAt, targetKey, focusLine]);

  // Undo asks first; Redo puts back what the turn left, so it does not.
  const restore = async (turn: ChangesTurn, direction: RestoreDirection, path?: string) => {
    setPending(true);
    setNotice(await restoreTurn(bot.threadId, turn.turnId, direction, path));
    setPending(false);
    setAsk(null);
    reload();
  };

  if (state.status === "loading") return <div role="status" className="p-6 text-[12.5px] text-ink-secondary">{t("changes.loading")}</div>;
  if (state.status === "failed") {
    return (
      <div className="p-6 text-[12.5px] text-ink-secondary">
        {t("changes.loadFailed")}{" "}
        <button type="button" onClick={reload} className="font-medium text-accent-text hover:underline">{t("chat.retry")}</button>
      </div>
    );
  }
  const { changes: data } = state;
  if (!data.tracked) {
    return (
      <div className="px-5 pt-3" data-changes-tab="untracked">
        <div className="rounded-xl bg-card p-4">
          <div className="text-[13px] font-medium text-ink">{t("changes.title")}</div>
          <p className="mt-2 text-[12px] leading-5 text-ink-secondary">{t(REASONS[data.reason ?? "no_project_folder"], { name: bot.name })}</p>
        </div>
      </div>
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-5 pt-3 pb-5" data-changes-tab="tracked">
      <BranchView botId={bot.id} threadId={bot.threadId} state={branch} onView={(path) => setViewing(path ? { path } : null)} />
      <p className="mb-3 text-[12px] leading-5 text-ink-secondary">{t(branch.status === "ready" ? "changes.aboutWorkspace" : "changes.about")}</p>
      {notice && (
        <div role={notice.tone === "ok" ? "status" : "alert"} className={cn("mb-3 rounded-lg px-3 py-2 text-[12px]", notice.tone === "ok" ? "bg-success/10 text-ink" : "bg-warning/10 text-ink")}>
          {notice.text}
        </div>
      )}
      {data.turns.length === 0 ? (
        <div className="rounded-xl bg-card p-4 text-[12px] leading-5 text-ink-secondary">{t("changes.empty", { name: bot.name })}</div>
      ) : (
        <ol className="flex flex-col gap-3">
          {data.turns.map((turn) => {
            const undone = new Set(turn.undone);
            const allUndone = turn.files.every((file) => undone.has(file.path));
            return (
            <li key={turn.turnId} className="rounded-xl bg-card p-3" data-changes-turn={turn.turnId}>
              <div className="flex items-center gap-2 px-1">
                <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-ink">{t("changes.turnAt", { time: new Date(turn.at).toLocaleString() })}</span>
                {allUndone ? (
                  <button type="button" disabled={pending} onClick={() => void restore(turn, "redo")} className={ACTION}>
                    <RotateCw size={12} aria-hidden="true" />
                    {t("changes.redoTurn")}
                  </button>
                ) : (
                  <button type="button" onClick={() => setAsk({ turn })} className={ACTION}>
                    <RotateCcw size={12} aria-hidden="true" />
                    {t("changes.undoTurn")}
                  </button>
                )}
              </div>
              <ul className="mt-1 flex flex-col">
                {turn.files.map((file) => {
                  const key = `${turn.turnId}:${file.path}`;
                  const expanded = open === key;
                  const Icon = STATUS_ICON[file.status];
                  return (
                    <li
                      key={file.path}
                      ref={(node) => { if (node) rows.current.set(key, node); else rows.current.delete(key); }}
                      className={cn("rounded-lg", flash === key && "ring-2 ring-accent/60")}
                      data-changes-file={file.path}
                      data-changes-focused={flash === key ? "" : undefined}
                    >
                      <button
                        type="button"
                        aria-expanded={expanded}
                        onClick={() => { setOpen(expanded ? null : key); setViewing(expanded ? null : { path: file.path }); }}
                        className="flex w-full min-w-0 items-center gap-2 rounded-lg px-1.5 py-1.5 text-left hover:bg-raised/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/60"
                      >
                        <Icon size={14} aria-label={t(STATUS_WORD[file.status])} className="shrink-0 text-ink-secondary" />
                        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink" title={file.path}>{file.path}</span>
                        {undone.has(file.path) && <span className="shrink-0 text-[11px] text-ink-tertiary" data-changes-undone>{t("changes.undoneMark")}</span>}
                        {file.binary ? (
                          <span className="shrink-0 text-[11px] text-ink-tertiary">{t("changes.binaryShort")}</span>
                        ) : (
                          <span className="shrink-0 font-mono text-[11.5px] tabular-nums">
                            <span className="text-success">+{file.added}</span> <span className="text-danger">-{file.removed}</span>
                          </span>
                        )}
                      </button>
                      {expanded && (
                        <div className="px-1.5 pb-2">
                          <FileDiff botId={bot.id} threadId={bot.threadId} turnId={turn.turnId} file={file} focusLine={key === targetKey ? focusLine : undefined} />
                          {file.undoable && (
                            <div className="mt-2 flex justify-end">
                              {undone.has(file.path) ? (
                                <button type="button" disabled={pending} onClick={() => void restore(turn, "redo", file.path)} className={ACTION}>
                                  <RotateCw size={12} aria-hidden="true" />
                                  {t("changes.redoFile")}
                                </button>
                              ) : (
                                <button type="button" onClick={() => setAsk({ turn, path: file.path })} className={ACTION}>
                                  <RotateCcw size={12} aria-hidden="true" />
                                  {t("changes.undoFile")}
                                </button>
                              )}
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </li>
            );
          })}
        </ol>
      )}
      <ConfirmDialog
        open={ask !== null}
        title={ask?.path ? t("changes.confirm.fileTitle", { path: ask.path }) : t("changes.confirm.turnTitle", { count: String(ask ? ask.turn.files.length - ask.turn.undone.length : 0) })}
        body={t("changes.confirm.body")}
        confirmLabel={t("changes.confirm.action")}
        tone="neutral"
        pending={pending}
        onCancel={() => setAsk(null)}
        onConfirm={() => { if (ask) void restore(ask.turn, "undo", ask.path); }}
      />
    </div>
  );
}
