// One tool step as a quiet line (UI-13): an icon, the step in plain words,
// how it ended when that is news, and how it was allowed. A click opens the
// detail under it: a command's failure lines, an edit's diff, the files read.
// Helpers are the same line with their status; a saved file is a small card.
import { useState } from "react";
import { Check, ChevronRight, FileText, FilePen, Loader2, Search, SquareTerminal, Users, X, type LucideIcon } from "lucide-react";
import type { ToolEvent, ToolEventType } from "../../shared/tool-events";
import { allowedLabel, eventLine } from "@/lib/event-lines";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { DiffPreview } from "./ToolActivity";
import { useOpenChangedFile, useOpenSavedFile } from "./ToolEvents";

const ICONS: Record<ToolEventType, LucideIcon> = {
  read: FileText,
  edit: FilePen,
  command: SquareTerminal,
  search: Search,
  helper: Users,
  file_saved: FileText,
};

const STATUS_WORD = {
  running: "eventLine.status.working",
  done: "eventLine.status.done",
  failed: "eventLine.status.failed",
  stopped: "eventLine.status.stopped",
} as const;

/** The quiet line's shape, shared with the plain system notes. */
export const QUIET_LINE = "flex w-fit max-w-full min-h-8 cursor-pointer list-none items-center gap-2 rounded-md px-2 py-1 text-ink-secondary hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden";

function Pre({ children, tone }: { children: string; tone?: "danger" }) {
  return (
    <pre dir="ltr" className={cn("max-h-56 overflow-auto rounded-md bg-inset p-2 font-mono text-xs whitespace-pre-wrap break-words", tone === "danger" ? "text-danger" : "text-ink")}>{children}</pre>
  );
}

function Label({ children }: { children: string }) {
  return <div className="mb-1 text-[11px] font-medium text-ink-secondary">{children}</div>;
}

function Details({ event, openChanged }: { event: ToolEvent; openChanged: ((path: string) => void) | null }) {
  switch (event.type) {
    case "command":
      return (
        <>
          <div><Label>{t("eventLine.command")}</Label><Pre>{event.command}</Pre></div>
          {event.failureLines?.length ? (
            <div><Label>{t("eventLine.failureLines")}</Label><Pre tone="danger">{event.failureLines.join("\n")}</Pre></div>
          ) : event.tail ? (
            <div><Label>{t("eventLine.output")}</Label><Pre>{event.tail}</Pre></div>
          ) : event.status === "failed" ? <p>{t("toolDetail.failedNoOutput")}</p> : event.status !== "running" ? <p>{t("eventLine.noOutput")}</p> : null}
          {typeof event.exitCode === "number" && <p>{t("eventLine.exitCode", { code: String(event.exitCode) })}</p>}
        </>
      );
    case "edit": {
      const diff = event.hunks.flatMap((hunk) => [
        ...(hunk.oldStart !== undefined && hunk.newStart !== undefined ? [`@@ -${hunk.oldStart} +${hunk.newStart} @@`] : []),
        ...hunk.lines,
      ]);
      return (
        <>
          {openChanged && event.status === "done" && (
            <button
              type="button"
              data-event-view
              onClick={() => openChanged(event.path)}
              aria-label={t("eventLine.viewInChangesAria", { path: event.path })}
              className="rounded-md px-2 py-1 text-[12px] font-medium text-accent-text hover:bg-raised focus-visible:outline-2 focus-visible:outline-accent"
            >
              {t("eventLine.view")}
            </button>
          )}
          {diff.length ? <DiffPreview lines={diff} /> : <p>{t("toolRow.diffUnavailable")}</p>}
          {event.hunksCut && <p>{t("eventLine.moreChanges")}</p>}
          {event.otherPaths?.length ? <Pre>{[event.path, ...event.otherPaths].join("\n")}</Pre> : null}
        </>
      );
    }
    case "read":
      return <div><Label>{t("eventLine.files")}</Label><Pre>{event.paths.join("\n")}</Pre></div>;
    case "search":
      return <>{<Pre>{event.query}</Pre>}{event.path && <p>{t("eventLine.searchIn", { path: event.path })}</p>}</>;
    case "helper":
      return <Pre>{event.task}</Pre>;
    case "file_saved":
      return <Pre>{event.path}</Pre>;
  }
}

/** A saved file: a small card with its name, folder and size. In a bot's
 * conversation it opens the file in the right panel's Library tab. */
function FileCard({ event }: { event: ToolEvent & { type: "file_saved" } }) {
  const openSaved = useOpenSavedFile();
  const parts = event.path.split(/[\\/]/);
  const name = parts.pop() || event.path;
  const folder = parts.join("/");
  const Card = openSaved ? "button" : "div";
  return (
    <Card
      data-file-card
      data-tool-row
      data-status={event.status}
      {...(openSaved ? { type: "button" as const, onClick: () => openSaved(event.path), "aria-label": t("eventLine.openInLibrary", { name }) } : {})}
      className={cn("flex w-fit max-w-full items-center gap-2.5 rounded-lg border border-hairline/40 bg-panel px-3 py-2 text-left text-[13px]", openSaved && "hover:bg-raised")}
    >
      <FileText size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
      <span className="flex min-w-0 flex-col">
        <span className="truncate font-medium text-ink" title={event.path}>{t("eventLine.saved", { name })}</span>
        <span className="truncate text-[12px] text-ink-secondary">
          {[folder, t(event.lines === 1 ? "eventLine.fileLinesOne" : "eventLine.fileLines", { count: String(event.lines) })].filter(Boolean).join(" · ")}
        </span>
      </span>
    </Card>
  );
}

export function EventLine({ event }: { event: ToolEvent }) {
  const [open, setOpen] = useState(false);
  // An edit's View opens the Changes tab on its file, in a bot's chat (SV-04).
  const openChanged = useOpenChangedFile();
  if (event.type === "file_saved" && event.status === "done") return <FileCard event={event} />;
  const line = eventLine(event);
  const allowed = allowedLabel(event);
  const helper = event.type === "helper";
  const Icon = ICONS[event.type];
  const running = event.status === "running";
  // A helper's status is part of its line ("Hazel: check the tests, Done").
  const outcome = helper ? t(STATUS_WORD[event.status]) : line.outcome;
  return (
    <details
      onToggle={(changed) => setOpen(changed.currentTarget.open)}
      className="group/event w-full max-w-full text-[13px]"
      data-event-line
      data-tool-row
      data-kind={event.type}
      data-status={event.status}
      {...(helper ? { "data-helper-row": "" } : {})}
    >
      <summary role="button" aria-expanded={open} className={cn(QUIET_LINE, line.tone === "danger" && "text-danger")}>
        {running ? (
          <Loader2 size={14} aria-hidden="true" className="shrink-0 animate-spin motion-reduce:animate-none" />
        ) : (
          <Icon size={14} aria-hidden="true" className="shrink-0 opacity-70" />
        )}
        {/* One run of text, so the commas sit against the words. */}
        <span className="min-w-0 truncate">
          <span dir="auto">{line.text}</span>
          {line.counts && (
            <span className="tabular-nums" data-edit-counts>
              {" "}<span className="text-success">+{line.counts.added}</span>{" "}<span className="text-danger">-{line.counts.removed}</span>
            </span>
          )}
          {outcome && <span>, {outcome}</span>}
          {allowed && <span className="text-ink-tertiary">, {allowed}</span>}
        </span>
        {helper && event.status === "done" && <Check size={13} aria-hidden="true" className="shrink-0 text-success" />}
        {helper && event.status === "failed" && <X size={13} aria-hidden="true" className="shrink-0" />}
        <ChevronRight size={12} aria-hidden="true" className="shrink-0 opacity-0 touch:opacity-50 group-hover/event:opacity-50 group-open/event:rotate-90 group-open/event:opacity-50 group-focus-within/event:opacity-50 rtl:rotate-180" />
      </summary>
      <div data-event-details className="mb-1.5 ms-8 mt-1 space-y-2 text-[12px] text-ink-secondary">
        <Details event={event} openChanged={openChanged} />
      </div>
    </details>
  );
}
