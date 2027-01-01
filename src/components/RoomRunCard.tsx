// The result card a delegated run posts in the room task thread the lead
// started it from (1b-07): its status, the worker's short summary, the model
// requested and the one that ran, and the blockers. Never the transcript:
// the header opens the run's own thread for that.
import { ChevronRight } from "lucide-react";
import { openThread, useStore, type Message } from "@/state/store";
import { useShowThreads } from "@/lib/thread-preferences";
import { t } from "@/lib/i18n";
import { useModelNamesOf } from "@/state/model-names";
import type { LocaleKey } from "@/locales";
import { checkStateDetails, checkStateLabel } from "@/lib/check-state";
import { cn } from "@/lib/cn";
import type { RoomRunCard as RoomRunCardData } from "../../shared/routing";
import { checkReportLine } from "@/lib/internal-message";
import { BotAvatar } from "./Avatar";
import { InternalMessage, InternalText } from "./InternalMessage";
import { routingSpineRunning } from "@/lib/feature-flags";
import { useRoutingRuns } from "@/state/routing-reads";
import { WorkLevel } from "./WorkLevel";

const STATUS_KEYS: Record<NonNullable<RoomRunCardData["outcome"]> | RoomRunCardData["runStatus"], LocaleKey> = {
  done: "room.runCard.status.done",
  partial: "room.runCard.status.partial",
  blocked: "room.runCard.status.blocked",
  too_big: "room.runCard.status.too_big",
  failed: "room.runCard.status.failed",
  unstructured: "room.runCard.status.unstructured",
  done_unverified: "room.runCard.status.done_unverified",
  succeeded: "room.runCard.status.succeeded",
  cancelled: "room.runCard.status.cancelled",
  interrupted: "room.runCard.status.interrupted",
};

/** The status line: what the worker reported, or how the run ended when it
 * never reported (with its failure class). */
export function runCardStatus(card: RoomRunCardData): string {
  if (card.outcome) return t(STATUS_KEYS[card.outcome]);
  if (card.runStatus === "failed" && card.failureClass) return t("room.runCard.failureClass", { failureClass: card.failureClass });
  return t(STATUS_KEYS[card.runStatus]);
}

/** How hard the run's work was said to be, from the one runs list every card
 * shares. Nothing for a run it does not hold, or a reader who may not see it. */
function CardWork({ runId }: { runId: string }) {
  const read = useRoutingRuns("");
  const run = read.data?.runs.find((item) => item.id === runId);
  if (!run?.work) return null;
  return (
    <div className="text-xs">
      <dt className="text-[11px] font-medium text-ink-secondary">{t("work.level.title")}</dt>
      <dd><WorkLevel run={run} onChanged={(next) => read.set({ runs: read.data!.runs.map((item) => (item.id === next.id ? next : item)) })} /></dd>
    </div>
  );
}

export function RoomRunCard({ message }: { message: Message }) {
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  const names = useModelNamesOf(state);
  const card = message.runCard;
  const ref = message.threadRef;
  if (!card) return null;
  const worker = state.bots.find((bot) => bot.id === (ref?.botId ?? message.from?.botId));
  const name = worker?.name ?? message.from?.name ?? "";
  const good = card.runStatus === "succeeded" && (card.outcome === "done" || card.outcome === "partial" || card.outcome === "unstructured" || card.outcome === "done_unverified");
  // A card posted at the end of a check says how the check went (1b-07, 0082).
  const check = checkReportLine(card.report, name);
  return (
    <section data-run-card={card.runId} aria-label={t("room.runCard.aria", { name })}
      className="max-w-[640px] overflow-hidden rounded-xl border border-hairline/40 bg-panel text-sm">
      <header className="flex items-center gap-2 px-3 py-2">
        {worker && <BotAvatar bot={worker} state="happy" size={16} animated={false} />}
        <span className="min-w-0 truncate text-ink">{ref ? t("room.runCard.title", { name, title: ref.title }) : name}</span>
        <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium", good ? "bg-inset text-ink-secondary" : "bg-inset text-danger")}>
          {runCardStatus(card)}
        </span>
        {ref && (
          <button type="button" onClick={() => openThread(dispatch, ref, state, showThreads)} title={t("room.runCard.openThread")}
            aria-label={t("room.runCard.openThread")} className="ml-auto flex shrink-0 items-center text-xs text-accent hover:underline">
            <ChevronRight size={13} aria-hidden="true" />
          </button>
        )}
      </header>
      {check && <div className="border-t border-hairline/40 px-1 py-1"><InternalMessage line={check}><InternalText>{card.report}</InternalText></InternalMessage></div>}
      <dl className="space-y-1.5 border-t border-hairline/40 px-3 py-2">
        {card.summary && (
          <div>
            <dt className="text-[11px] font-medium text-ink-secondary">{t("room.runCard.summary")}</dt>
            <dd className="whitespace-pre-wrap break-words text-ink">{card.summary}</dd>
            {card.truncated && <dd className="text-[11px] text-ink-tertiary">{t("room.runCard.truncated")}</dd>}
          </div>
        )}
        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
          <div className="flex gap-1">
            <dt className="text-ink-secondary">{t("room.runCard.requested")}</dt>
            <dd className="text-ink">{[names.words(card.requested), card.requested.effort ?? ""].filter(Boolean).join(" · ")}</dd>
          </div>
          <div className="flex gap-1">
            <dt className="text-ink-secondary">{t("room.runCard.actual")}</dt>
            <dd className="text-ink">{card.actualModel ? names.name({ instanceId: card.requested.instanceId, model: card.actualModel }).model : t("room.runCard.actualUnknown")}</dd>
          </div>
        </div>
        {routingSpineRunning(state.config) && <CardWork runId={card.runId} />}
        {card.checkState && (
          <div data-run-check={card.checkState.kind}>
            <dt className="text-[11px] font-medium text-ink-secondary">{t("room.runCard.checks")}</dt>
            <dd className={cn("break-words", card.checkState.kind === "failed" ? "text-danger" : (card.checkState.kind === "own_checks_changed" || card.checkState.kind === "start_checks_failed") && !card.checkState.reviewed ? "text-warning" : "text-ink")}>{checkStateLabel(card.checkState)}</dd>
            {checkStateDetails(card.checkState).map((line, index) => <dd key={index} className="break-words text-[11px] text-ink-secondary">{line}</dd>)}
          </div>
        )}
        {card.blockers.length > 0 && (
          <div>
            <dt className="text-[11px] font-medium text-ink-secondary">{t("room.runCard.blockers")}</dt>
            {card.blockers.map((blocker, index) => <dd key={index} className="break-words text-ink">{blocker}</dd>)}
          </div>
        )}
      </dl>
    </section>
  );
}
