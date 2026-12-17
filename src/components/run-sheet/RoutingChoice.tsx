// The top of the model sheet while model routing chooses this conversation's
// model (UI-17, ui-plan 3.1; A6: bots have no fixed model). "Let routing
// choose" comes first, with what routing picked for this thread and for
// which kind of task; a pick below it pins a model for this thread only, and
// choosing "Let routing choose" again drops the pin. "Why this model: see
// the run" opens the run sheet.
import { useState } from "react";
import { Check, ChevronRight, Sparkles } from "lucide-react";
import type { ThreadModelRouting } from "../../../shared/wire";
import { useWhyModel, letRoutingChoose } from "@/state/why-model";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

export function RoutingChoice({ botId, threadId, routing, modelName, onWhy, onReleased }: {
  botId: string;
  threadId: string;
  routing: ThreadModelRouting;
  /** The conversation's model as the chip names it. */
  modelName: string;
  onWhy: () => void;
  onReleased: () => void;
}) {
  // The task kind comes from the route decision; only the owner may read it.
  const { state } = useWhyModel(threadId, botId, routing === "router");
  const kind = state.status === "ready" ? state.why.decision?.roleId : undefined;
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const pinned = routing === "person";
  const release = async () => {
    if (!pinned || pending) return;
    setPending(true);
    setFailed(false);
    try {
      await letRoutingChoose(threadId, botId);
      onReleased();
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  };
  const detail = routing === "router"
    ? kind ? t("model.routing.pickedFor", { model: modelName, kind }) : t("model.routing.pickedForNoKind", { model: modelName })
    : routing === "pending" ? t("model.routing.pendingHint") : t("model.routing.pickAgain");
  return (
    <div className="shrink-0 border-b border-hairline/40 px-2 py-2" data-routing-choice={routing}>
      <button
        type="button"
        role="menuitemradio"
        aria-checked={!pinned}
        disabled={pending}
        onClick={() => void release()}
        data-let-routing-choose
        className={cn("flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-control/60 disabled:opacity-60", !pinned && "bg-control/40")}
      >
        <Sparkles size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-accent-text" />
        <span className="min-w-0 flex-1">
          <span className="block text-[13px] font-medium text-ink">{t("model.routing.letChoose")}</span>
          <span className="block text-[11.5px] text-ink-secondary" data-routing-detail>{detail}</span>
        </span>
        {!pinned && <Check size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-accent-text" />}
      </button>
      {failed && <p role="alert" className="px-2 pt-1 text-[11.5px] text-danger">{t("model.routing.releaseFailed")}</p>}
      {routing !== "pending" && (
        <button type="button" onClick={onWhy} data-why-this-model
          className="mt-1 flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-accent-text hover:bg-control/60">
          {t("model.routing.whyModel")}
          <ChevronRight size={12} aria-hidden="true" />
        </button>
      )}
      <div className="mt-1 px-2" data-model-routing-scope>
        <div className="text-[12px] font-medium text-ink">{pinned ? t("model.routing.pinnedFor", { model: modelName }) : t("model.routing.pinFor")}</div>
        <p className="text-[11px] text-ink-secondary">{t("model.routing.threadOnly")}</p>
      </div>
    </div>
  );
}
