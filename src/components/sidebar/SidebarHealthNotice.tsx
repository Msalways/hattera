// The app-level health notice at the top of the sidebar (UI-20): shown only
// while something the whole app relies on is down. Today that is the model
// routing spine failing to start at boot (P2-01, features.routingSpineFailed).
// One calm line and one button to the place that says why and what to do.
import { AlertTriangle } from "lucide-react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { routingSpineStartFailed } from "@/lib/feature-flags";
import type { SidebarDensity } from "@/lib/sidebar-preferences";
import { useConfig } from "@/state/resources";
import { useStoreDispatch } from "@/state/app-store";

export function SidebarHealthNotice({ density }: { density: SidebarDensity }) {
  const config = useConfig();
  const dispatch = useStoreDispatch();
  if (!routingSpineStartFailed(config)) return null;
  const open = () => dispatch({ type: "toggleAppSettings", open: true, section: "routing" });
  if (density === "icons") {
    return (
      <button
        type="button"
        data-testid="sidebar-health-notice"
        onClick={open}
        aria-label={`${t("sidebar.health.routingTitle")}. ${t("sidebar.health.open")}`}
        title={t("sidebar.health.routingTitle")}
        className="mx-auto mb-2 flex size-[46px] shrink-0 items-center justify-center rounded-xl text-warning hover:bg-raised/50"
      >
        <AlertTriangle size={18} aria-hidden="true" />
      </button>
    );
  }
  return (
    <section
      data-testid="sidebar-health-notice"
      role="status"
      aria-label={t("sidebar.health.routingTitle")}
      className={cn("mx-2 mb-2 flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-2.5 py-2", density === "compact" && "mb-1.5 py-1.5")}
    >
      <AlertTriangle size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-warning" />
      <div className="min-w-0 flex-1">
        <p className="text-[12.5px] font-medium leading-[18px] text-ink">{t("sidebar.health.routingTitle")}</p>
        <p className="text-[11.5px] leading-4 text-ink-secondary">{t("sidebar.health.routingBody")}</p>
      </div>
      <button
        type="button"
        onClick={open}
        className="shrink-0 rounded-md px-2 py-0.5 text-[12px] font-medium text-accent-text hover:bg-raised focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-accent/60"
      >
        {t("sidebar.health.open")}
      </button>
    </section>
  );
}
