// The sidebar's foot under You (UI-20, UI-55): "Plan 38% used this week",
// the plan nearest its weekly limit. It opens the one Usage page. Nothing
// shows when no plan reports a weekly figure, and never on a remote
// client, which has no Usage page.
import { Gauge } from "lucide-react";
import { useStoreDispatch } from "@/state/app-store";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { usePlanUsageReport } from "../usePlanUsageReport";
import { weeklyPlanUsed } from "../planUsageReport";

export function SidebarPlanLine() {
  const remote = typeof window !== "undefined" && window.ogb?.remoteClient?.active === true;
  const { report } = usePlanUsageReport({ enabled: !remote });
  const dispatch = useStoreDispatch();
  const plan = remote ? null : weeklyPlanUsed(report);
  if (!plan) return null;
  const label = t("sidebar.plan.used", { percent: plan.percent });
  return (
    <button type="button" data-sidebar-plan="" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "usage" })}
      title={t("sidebar.plan.hint", { provider: plan.provider })}
      className="mt-0.5 flex w-full items-center gap-2 rounded-lg px-2.5 py-1 text-left text-[11.5px] text-ink-secondary hover:bg-raised/50 hover:text-ink">
      <Gauge size={13} aria-hidden="true" className={cn("shrink-0", plan.percent >= 90 ? "text-danger" : plan.percent >= 75 ? "text-warning" : "text-ink-secondary")} />
      <span className="truncate">{label}</span>
    </button>
  );
}
