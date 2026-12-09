import { ArrowDown } from "lucide-react";
import { type Bot } from "@/state/store";
import { CallOverlay } from "./CallView";
import { t } from "@/lib/i18n";
import { GlassBar, GlassScrollFrame } from "./GlassScrollFrame";
import { TranscriptAnnouncer } from "./TranscriptAnnouncer";
import { useChatViewController } from "./chat-view/useChatViewController";
import { renderChatViewHeader, renderChatViewBanners } from "./chat-view/ChatViewHeader";
import { renderChatViewTranscript } from "./chat-view/ChatViewTranscript";
import { renderChatViewDock } from "./chat-view/ChatViewDock";

export { NewConversationInstead } from "./chat-view/ChatStrips";
export { ErrorRow, claudeUpdateTarget, FailedTurnRow } from "./chat-view/FailedRows";
export { ReplyAction, CopyButton, MessageBoundary } from "./chat-view/MessageParts";

export function ChatView({ bot: profile }: { bot: Bot }) {
  const s = useChatViewController(profile);
  const { bot, composerDock, announcement, transcriptKey, following, jumpToLatest } = s;

  return (
    <main data-chat-main className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
      {/* A take-turns call covers the thread while the bot is on the line */}
      <CallOverlay bot={bot} />
      {/* The transcript scrolls on under the header (and the banners that
          hang from it), which is liquid glass tinted with the chat's own
          background, and under the composer, which already floats. */}
      <GlassScrollFrame className="flex-1 [--glass-tint:var(--color-app)]">
      {/* Above anything raised inside the transcript (the room set-up card
          is z-20 so its menus clear the composer), below the CallOverlay (z-30). */}
      <GlassBar edge="top" className="z-[25]">
      {/* Header */}
      {renderChatViewHeader(s)}

      {renderChatViewBanners(s)}


      </GlassBar>

      {/* Messages + composer share one pane so bubbles scroll into the pill
          instead of dying on a rectangular clip above a black dock. */}
      {renderChatViewTranscript(s)}

      <TranscriptAnnouncer threadKey={transcriptKey} snapshot={announcement} />

      {/* Reading scrollback — one tap back to the end, streaming or not */}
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

      {/* Keyed by task: each conversation keeps its own draft and a failed
          request can restore the old task without spilling into the newly
          selected one. ArrowUp-to-edit stays gated on busy because editing
          rewinds the thread, which a live turn forbids (the server 409s it). */}
      {renderChatViewDock(s)}
      </GlassScrollFrame>

    </main>
  );
}
