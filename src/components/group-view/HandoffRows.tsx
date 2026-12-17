// The lead's handoff in a room as helper rows (UI-32, ui-plan 3.5): one quiet
// line per bot it asked, "Quill: write 3 headlines, Done", the same shape a
// bot chat's helper lines have (UI-13). A finished row opens to what that
// bot reported. Inside a discussion the block says its round.
import { useState } from "react";
import { Loader2 } from "lucide-react";
import type { Bot } from "@/state/store";
import type { Handoff, HandoffHelper, HelperStatus } from "@/lib/room-handoffs";
import { normalizeState } from "@/lib/mascot";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { BotAvatar } from "../Avatar";
import { QUIET_LINE } from "../EventLine";

const STATUS_WORD: Record<HelperStatus, LocaleKey> = {
  working: "eventLine.status.working",
  done: "eventLine.status.done",
  failed: "eventLine.status.failed",
  stopped: "eventLine.status.stopped",
};

function HelperRow({ helper, task, bot }: { helper: HandoffHelper; task: string; bot?: Bot }) {
  const [open, setOpen] = useState(false);
  const report = helper.result?.tool?.output?.trim();
  const status = t(STATUS_WORD[helper.status]);
  const line = (
    <>
      {helper.status === "working" ? (
        <Loader2 size={14} aria-hidden="true" className="shrink-0 animate-spin motion-reduce:animate-none" />
      ) : (
        <BotAvatar bot={bot ?? { name: helper.name, color: "blue" }} state={normalizeState(bot?.mascotExpression) ?? "happy"} size={16} motion="none" motionKey={0} animated={false} />
      )}
      <span className="min-w-0 truncate">
        <span dir="auto">{t("room.handoff.row", { name: helper.name, task })}</span>
        <span className={cn(helper.status === "failed" && "text-danger")}>, {status}</span>
      </span>
    </>
  );
  return (
    <li data-helper-row={helper.botId} data-status={helper.status} className="text-[13px]">
      {report ? (
        <details onToggle={(event) => setOpen(event.currentTarget.open)}>
          <summary role="button" aria-expanded={open} className={QUIET_LINE}>{line}</summary>
          <pre dir="auto" className="mx-2 mb-1 max-h-56 overflow-auto rounded-md bg-inset p-2 text-xs whitespace-pre-wrap break-words text-ink">{report}</pre>
        </details>
      ) : (
        <div className={cn(QUIET_LINE, "cursor-default hover:bg-transparent")}>{line}</div>
      )}
    </li>
  );
}

export function HandoffRows({ handoff, members }: { handoff: Handoff; members: readonly Bot[] }) {
  return (
    <div className="flex w-full max-w-full flex-col" data-handoff={handoff.request.roomRequest?.id}>
      {handoff.round && (
        <div className="px-2 text-[11.5px] font-medium text-ink-secondary" data-handoff-round={handoff.round.n}>
          {handoff.round.budget !== undefined
            ? t("room.handoff.round", { n: String(handoff.round.n), budget: String(handoff.round.budget) })
            : t("room.handoff.roundOnly", { n: String(handoff.round.n) })}
        </div>
      )}
      <ul aria-label={t("room.handoff.aria")} className="flex flex-col">
        {handoff.helpers.map((helper) => (
          <HelperRow key={helper.botId} helper={helper} task={handoff.task} bot={members.find((member) => member.id === helper.botId)} />
        ))}
      </ul>
    </div>
  );
}
