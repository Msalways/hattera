// The places at the foot of the sidebar, as direct rows: Routines (the
// Automations page), Triggers and Team map. They used to hide behind a hover
// "Tools" menu; a row each is one click instead of a hover and a click.
// Simple mode shows the same places: it hides numbers and diagnostics, never
// a feature (ui-plan principle 2). Apps sits beside the profile
// (SidebarAppsButton), except on the avatars-only rail, where it stays a row
// just above the avatar.
import { CalendarDays, Network, Puzzle, Zap } from "lucide-react";
import type { ReactNode } from "react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { isRoutineProblemRun } from "@/lib/routines";
import type { SidebarDensity } from "@/lib/sidebar-preferences";
import { useStore } from "@/state/store";

import { SidebarSectionHeader } from "./SidebarSectionHeader";


function NavRow({
  id,
  label,
  icon,
  active = false,
  attention = false,
  note,
  iconsOnly,
  tourId,
  onClick,
}: {
  id: string;
  label: string;
  icon: (active: boolean) => ReactNode;
  active?: boolean;
  attention?: boolean;
  /** A few words after the label, such as "1 failed" (UI-20). */
  note?: string;
  iconsOnly: boolean;
  tourId?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      data-tour={tourId}
      data-sidebar-nav={id}
      onClick={onClick}
      aria-label={iconsOnly ? [label, note].filter(Boolean).join(", ") : undefined}
      title={iconsOnly ? [label, note].filter(Boolean).join(", ") : undefined}
      aria-current={active ? "page" : undefined}
      className={cn(
        "relative flex items-center rounded-xl transition-colors",
        iconsOnly ? "mx-auto size-[46px] shrink-0 justify-center" : "w-full min-h-9 gap-3 px-3 py-1.5 text-left",
        active ? "bg-raised text-ink" : "text-ink hover:bg-raised/50",
      )}
    >
      {icon(active)}
      {!iconsOnly && <span className="flex-1 truncate text-[14px] font-medium leading-5">{label}</span>}
      {!iconsOnly && note && <span data-testid="routines-note" className="shrink-0 text-[12px] text-ink-secondary">{note}</span>}
      {attention && (
        <span
          data-testid="routines-attention"
          className={cn("size-2 shrink-0 rounded-full bg-danger", iconsOnly && "absolute right-2 top-2")}
        />
      )}
    </button>
  );
}

/** "1 failed", "2 failed, 1 missed": the routine runs not looked at yet,
 * said on the Routines row so the dot is not the only sign (UI-20). */
export function routineProblemNote(runs: ReadonlyArray<{ status: string }>): string | undefined {
  const failed = runs.filter((run) => run.status === "failed").length;
  const missed = runs.filter((run) => run.status === "missed").length;
  const parts = [
    failed ? t("sidebar.nav.routinesFailed", { count: String(failed) }) : "",
    missed ? t("sidebar.nav.routinesMissed", { count: String(missed) }) : "",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") : undefined;
}

/** Apps, as a round icon button at the end of the profile row. */
export function SidebarAppsButton() {
  const { state, dispatch } = useStore();
  const label = t("sidebar.nav.apps");
  return (
    <button
      type="button"
      data-tour="nav-apps"
      data-sidebar-nav="apps"
      onClick={() => dispatch({ type: "togglePlugins", open: true })}
      aria-label={label}
      title={label}
      aria-pressed={state.pluginsOpen}
      className={cn(
        "flex size-[46px] shrink-0 items-center justify-center rounded-xl transition-colors",
        state.pluginsOpen ? "bg-raised text-accent" : "text-ink-secondary hover:bg-raised/50 hover:text-ink",
      )}
    >
      <Puzzle size={18} />
    </button>
  );
}

export function SidebarFooterNav({
  density,
  collapsed = false,
  onToggleCollapsed,
}: {
  density: SidebarDensity;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
}) {
  const { state, dispatch } = useStore();
  const iconsOnly = density === "icons";
  const iconSize = iconsOnly ? 20 : 18;
  const tone = (active: boolean) => (active ? "text-accent" : "text-ink-secondary");
  const unseenProblems = state.routineRuns.filter((run) => isRoutineProblemRun(run) && !run.seenAt);
  const routinesNeedYou = unseenProblems.length > 0;
  const routinesNote = routineProblemNote(unseenProblems);
  const rows = (
    <>
      <NavRow
        id="routines"
        label={t("sidebar.nav.routines")}
        tourId="nav-automations"
        iconsOnly={iconsOnly}
        active={state.activeView === "routines"}
        attention={routinesNeedYou}
        note={routinesNote}
        icon={(active) => <CalendarDays size={iconSize} className={tone(active)} />}
        onClick={() => dispatch({ type: "showRoutines" })}
      />
      <NavRow
        id="triggers"
        label={t("sidebar.nav.triggers")}
        iconsOnly={iconsOnly}
        active={state.triggersOpen}
        icon={(active) => <Zap size={iconSize} className={tone(active)} />}
        onClick={() => dispatch({ type: "toggleTriggers", open: true })}
      />
      {iconsOnly && <NavRow
        id="apps"
        label={t("sidebar.nav.apps")}
        tourId="nav-apps"
        iconsOnly={iconsOnly}
        active={state.pluginsOpen}
        icon={(active) => <Puzzle size={iconSize} className={tone(active)} />}
        onClick={() => dispatch({ type: "togglePlugins", open: true })}
      />}
      <NavRow
        id="team-map"
        label={t("sidebar.nav.teamMap")}
        tourId="team-tools"
        iconsOnly={iconsOnly}
        active={state.activeView === "team-map"}
        icon={(active) => <Network size={iconSize} className={tone(active)} />}
        onClick={() => dispatch({ type: "showTeamMap" })}
      />
    </>
  );

  // `tools` is the guided tour's anchor for "the places down here".
  if (iconsOnly) {
    return <nav data-tour="tools" aria-label={t("sidebar.tools")} className="flex flex-col items-center gap-1">{rows}</nav>;
  }
  // The label stays visible when the rows fold away, so the header says what is inside.
  return (
    <div data-tour="tools">
      <SidebarSectionHeader
        name={t("sidebar.tools")}
        collapsed={collapsed}
        alert={collapsed && routinesNeedYou}
        onToggle={onToggleCollapsed}
        reorderable={false}
        dragging={false}
      />
      {!collapsed && <nav aria-label={t("sidebar.tools")} className="flex flex-col gap-0.5">{rows}</nav>}
    </div>
  );
}
