// A room: several bots + you in one shared thread. The sidebar and call view
// carry the personality; avatars inside the room stay still so a busy group
// does not become a wall of competing motion. Plain messages go to the room's
// default responder; @mentions override that routing.
import { t } from "@/lib/i18n";
import { ArrowDown } from "lucide-react";
import { type Group } from "@/state/store";
import { GroupCallOverlay } from "./GroupCallView";
import { ManageMembersPanel } from "./ManageMembersPanel";
import { GlassBar, GlassScrollFrame } from "./GlassScrollFrame";
import { TranscriptAnnouncer } from "./TranscriptAnnouncer";
import { useGroupViewController } from "./group-view/useGroupViewController";
import { renderGroupViewHeader, renderGroupViewBanners } from "./group-view/GroupViewHeader";
import { renderGroupViewTranscript, renderGroupViewDock } from "./group-view/GroupViewTranscript";

export { DecisionChip, RoutedByLine, DefaultResponderSelect } from "./group-view/RoomLines";
export { RoomToolChip } from "./group-view/RoomToolChip";
export { Transcript } from "./group-view/Transcript";

export function GroupView({ group }: { group: Group }) {
  const s = useGroupViewController(group);
  const {
    remoteClient, composerDock, membersOpen, membersTriggerRef, closeMembers, members, announcement,
    transcriptKey, following, jumpToLatest,
  } = s;

  return (
    <main className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      <GroupCallOverlay group={group} members={members} />
      {membersOpen && !remoteClient && !group.dm && (
        <ManageMembersPanel group={group} onClose={closeMembers} triggerRef={membersTriggerRef} />
      )}
      {/* As in ChatView: the transcript scrolls on under the header and its
          banners, which are liquid glass tinted with the room's background. */}
      <GlassScrollFrame className="flex-1 [--glass-tint:var(--color-app)]">
      {/* Above anything raised inside the transcript (the room set-up card
          is z-20 so its menus clear the composer), below the GroupCallOverlay (z-30). */}
      <GlassBar edge="top" className="z-[25]">
      {/* Header: static member avatars; a ring + dot marks the working bot. */}
      {renderGroupViewHeader(s)}

      {renderGroupViewBanners(s)}
      </GlassBar>

      {renderGroupViewTranscript(s)}

      <TranscriptAnnouncer threadKey={transcriptKey} snapshot={announcement} />

      {!following && (
        <button
          onClick={jumpToLatest}
          aria-label={t("chat.jumpToLatestAria")}
          className="animate-pop-in absolute left-1/2 z-10 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-hairline/40 bg-raised px-3 py-1.5 text-[12.5px] text-ink shadow-lg hover:bg-raised-hover"
          style={{ bottom: composerDock.height }}
        >
          <ArrowDown size={13} /> {t("chat.jumpToLatest")}
        </button>
      )}

      {renderGroupViewDock(s)}
      </GlassScrollFrame>
    </main>
  );
}
