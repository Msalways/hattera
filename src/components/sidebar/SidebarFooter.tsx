import { openThread } from "@/state/store";
import { cn } from "@/lib/cn";
import { TOOLS_SECTION_ID } from "@/lib/sidebar-layout";
import { phoneSettingsAction, SidebarPhoneButton } from "../SidebarPhoneButton";
import { SidebarAppsButton, SidebarFooterNav } from "../SidebarFooterNav";
import { GlassBar } from "../GlassScrollFrame";
import { SidebarProfileMenu } from "../SidebarProfileMenu";
import { SidebarPlanLine } from "./SidebarPlanLine";
import { UpdateIndicator } from "../UpdateIndicator";
import { LiveCallPill } from "../LiveCallPill";
import type { SidebarController } from "./useSidebarController";

export function renderSidebarFooter(s: SidebarController) {
  const { state, dispatch, showThreads, density, layoutInteractive, sectionCollapsed, toggleSection } = s;
  return (
    <GlassBar edge="bottom">
    {/* This window's Live call, while its chat is not on screen. Outside
        the scrolling sections, so it always shows. */}
    <LiveCallPill
      currentBotId={state.activeView === "chat" ? state.selectedId : null}
      onOpen={(botId, threadId) => openThread(dispatch, { botId, threadId }, state, showThreads)}
      iconOnly={density === "icons"}
    />

    {/* Footer */}
    <div className={cn("pb-3 pt-2", density === "icons" ? "flex flex-col items-center gap-1 px-2" : "px-3")}>
      <SidebarFooterNav
        density={density}
        collapsed={sectionCollapsed(TOOLS_SECTION_ID)}
        onToggleCollapsed={layoutInteractive ? () => toggleSection(TOOLS_SECTION_ID) : undefined}
      />
      {density === "icons" && (
        <SidebarPhoneButton
          density={density}
          onOpen={() => dispatch(phoneSettingsAction())}
        />
      )}
      {density === "icons" ? (
        // Collapsed to avatars, the avatar opens the same menu as the
        // profile row, anchored to it and kept inside the window.
        <div className="flex flex-col items-center justify-center gap-1">
          <UpdateIndicator />
          <SidebarProfileMenu iconOnly />
        </div>
      ) : (
        // The place rows and the profile row are two different kinds of
        // thing — places to go, versus who you are and what the app is —
        // so they get clear space between them (none when Simple mode has
        // no place rows and the profile row leads). A hairline lived here
        // briefly and made it worse: full-bleed, it ran within a few pixels
        // of the profile row's rounded hover pill, and the two hover states
        // read as one crowded block rather than two rows. Apps sits at the
        // end of the profile row.
        <div className="not-first:mt-3">
          <div className="flex items-center gap-1">
            <div className="min-w-0 flex-1">
              <SidebarProfileMenu />
            </div>
            <UpdateIndicator />
            <SidebarAppsButton />
          </div>
          {/* UI-55: You, and the plan's use this week */}
          <SidebarPlanLine />
        </div>
      )}
    </div>
    </GlassBar>
  );
}
