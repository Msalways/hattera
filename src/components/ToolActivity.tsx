import { Ban, Check, ChevronRight, CircleHelp, Loader2, X } from "lucide-react";
import { useState } from "react";
import type { Message } from "@/state/store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { placeLabelKey, type Place } from "@/lib/place";
import { shownDurationMs, toolDiff, toolEditDiff, toolKind, toolStatus, toolTarget, type ToolRowStatus, type ToolTurnState } from "@/lib/tool-rows";
import { formatElapsed } from "@/lib/working-time";
import { nameIsCommand } from "@/lib/verify-steps";
import { PlaceIcon } from "./PlaceIcon";
import { EventLine } from "./EventLine";
import { useToolEvent } from "./ToolEvents";

const STATUS_KEY = {
  running: "toolRow.running",
  done: "toolRow.done",
  failed: "toolRow.failed",
  cancelled: "toolRow.cancelled",
  incomplete: "toolRow.incomplete",
  unknown: "toolRow.unknown",
} as const satisfies Record<ToolRowStatus, string>;

/** The status as a glyph. Always paired with the status word, so neither
 * colour nor motion carries the meaning alone. Icons, never typed characters. */
function StatusGlyph({ status }: { status: ToolRowStatus }) {
  if (status === "running") return <Loader2 size={13} className="animate-spin motion-reduce:animate-none" aria-hidden="true" />;
  if (status === "failed") return <X size={13} aria-hidden="true" />;
  if (status === "cancelled") return <Ban size={13} aria-hidden="true" />;
  if (status === "incomplete" || status === "unknown") return <CircleHelp size={13} aria-hidden="true" />;
  return <Check size={13} className="text-success" aria-hidden="true" />;
}

export function DiffPreview({ lines }: { lines: string[] }) {
  return (
    <pre dir="ltr" data-testid="tool-diff" tabIndex={0} aria-label={t("toolRow.diff")} className="max-h-56 overflow-auto rounded-lg bg-inset p-2.5 font-mono text-xs text-ink">
      {lines.map((line, i) => (
        <span key={i} className={cn("block whitespace-pre", line.startsWith("+") && !line.startsWith("+++") && "text-success", line.startsWith("-") && !line.startsWith("---") && "text-danger", line.startsWith("@@") && "text-ink-secondary")}>{line || " "}</span>
      ))}
    </pre>
  );
}

/** One tool call, inline in the turn at the position it started. A call
 * with a typed event (SV-02) is a quiet event line (UI-13); any other keeps
 * this row: a native disclosure with status word, verb, target and (only
 * when measured) duration; real Input and Result, and a diff for an edit,
 * when opened. The same row updates in place as the call's status changes. */
export function ToolActivity({ turnId, ...props }: Parameters<typeof ToolCallRow>[0] & {
  /** The provider turn the row belongs to, to match its typed event. */
  turnId?: string;
}) {
  const event = useToolEvent(props.tool.itemId, turnId);
  return event ? <EventLine event={event} /> : <ToolCallRow {...props} />;
}

function ToolCallRow({
  tool,
  place = null,
  turnActive = true,
  turnState,
}: {
  tool: NonNullable<Message["tool"]>;
  /** where a screen or page tool ran, so the transcript shows the place of every step */
  place?: Place | null;
  /** the turn this call belongs to is still going; false leaves an unfinished call Incomplete, never Cancelled */
  turnActive?: boolean;
  /** what is known about the owning turn; overrides `turnActive` (Cancelled needs a confirmed stop) */
  turnState?: ToolTurnState;
}) {
  const [expanded, setExpanded] = useState(false);
  const status = toolStatus(tool, turnState ?? turnActive);
  const statusText = t(STATUS_KEY[status]);
  const kind = toolKind(tool.name);
  const target = nameIsCommand(tool.name) ? "" : toolTarget(tool);
  const edit = kind === "edit" ? toolEditDiff(tool) : null;
  const diff = edit?.lines ?? null;
  // the result already is the diff: show it once, as the diff, not again as raw text
  const outputIsDiff = diff !== null && !!tool.output && toolDiff({ name: tool.name, output: tool.output }) !== null;
  const inputIsDiff = diff !== null && !outputIsDiff && toolDiff(tool) === null;
  const measured = status === "running" ? null : shownDurationMs(tool.durationMs);
  const duration = measured === null ? null : formatElapsed(measured);
  return (
    <details onToggle={(event) => setExpanded(event.currentTarget.open)} className="group/tool w-full max-w-full text-[13px]" data-testid="tool-activity" data-tool-row data-status={status}>
      <summary
        role="button"
        aria-expanded={expanded}
        aria-label={t("toolRow.label", { name: tool.name, status: statusText })}
        className={cn("flex min-h-8 cursor-pointer list-none items-center gap-2 rounded-md px-2 py-1 hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent [&::-webkit-details-marker]:hidden", status === "failed" ? "text-danger" : "text-ink-secondary")}
      >
        <ChevronRight size={13} className="shrink-0 group-open/tool:rotate-90 rtl:rotate-180" aria-hidden="true" />
        {place && <PlaceIcon place={place} size={13} className="shrink-0 opacity-70" role="img" aria-label={t(placeLabelKey(place))} data-testid="tool-place" />}
        {/* One line. The name never gives way to its target: both used to
            shrink and wrap anywhere, so a long command squeezed "Bash" to
            one letter per line. The target is cut with an ellipsis instead;
            the full text is its tooltip and the Input below. */}
        <span className="max-w-[16rem] shrink-0 truncate font-mono" title={tool.name} data-testid="tool-name">{tool.name}</span>
        {target && <span dir="ltr" className="min-w-0 truncate font-mono text-[12px] text-ink-tertiary" title={target} data-testid="tool-target">{target}</span>}
        {edit && (edit.added > 0 || edit.removed > 0) && (
          <span className="shrink-0 font-mono text-[12px]" data-testid="tool-diff-counts" aria-label={t("toolRow.diffCounts", { added: edit.added, removed: edit.removed })}>
            <span className="text-success">+{edit.added}</span> <span className="text-danger">-{edit.removed}</span>
          </span>
        )}
        {/* how it went sits with the step it belongs to, not at the far edge */}
        <span className="flex shrink-0 items-center gap-1.5 text-[12px]" data-testid="tool-status">
          <StatusGlyph status={status} />
          <span>{statusText}</span>
          {duration && <span className="text-ink-tertiary" data-testid="tool-duration">· {duration}</span>}
        </span>
      </summary>
      <div className="mb-1.5 ms-8 mt-1 space-y-3 text-ink-secondary">
        {/* an edit whose input is its before and after text reads as the diff
            of them; the raw input would only say the same thing as JSON */}
        {inputIsDiff ? <DiffPreview lines={diff!} /> : (
          <div>
            <div className="mb-1 text-[11px] font-medium">{t("toolDetail.input")}</div>
            <pre dir="ltr" className="max-h-52 overflow-auto rounded-lg bg-inset p-2.5 font-mono text-xs whitespace-pre-wrap break-words text-ink">{tool.input ?? tool.summary ?? tool.name}</pre>
          </div>
        )}
        <div>
          <div className="mb-1 text-[11px] font-medium">{t("toolDetail.output")}</div>
          {outputIsDiff && diff ? <DiffPreview lines={diff} /> : status === "unknown" ? <p className="text-xs">{t("toolRow.outcomeUnknown")}</p> : tool.output ? <pre dir="ltr" className="max-h-64 overflow-auto rounded-lg bg-inset p-2.5 font-mono text-xs whitespace-pre-wrap break-words text-ink">{tool.output}</pre> : <p className="text-xs">{status === "running" ? t("toolDetail.waiting") : status === "cancelled" ? t("toolRow.noResultCancelled") : status === "incomplete" ? t("toolRow.noResultIncomplete") : status === "failed" ? t("toolDetail.failedNoOutput") : t("toolDetail.noOutput")}</p>}
        </div>
        {kind === "edit" && !outputIsDiff && !inputIsDiff && (
          <div>
            {diff ? <DiffPreview lines={diff} /> : <p className="text-xs" data-testid="tool-diff-unavailable">{t("toolRow.diffUnavailable")}</p>}
          </div>
        )}
        <p className="text-[11px] text-ink-secondary">{t("toolDetail.previewHint")}</p>
      </div>
    </details>
  );
}
