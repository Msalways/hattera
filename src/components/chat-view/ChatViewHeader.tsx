import { PanelRight } from "lucide-react";
import { api, openNotificationTarget, openThread } from "@/state/store";
import { BotAvatar } from "../Avatar";
import { stateForBot } from "@/lib/mascot";
import { ChatErrorBanner, ChatNotice } from "../ChatErrorBanner";
import { ChatFindBar } from "../ChatFindBar";
import { RenameTitle } from "../RenameTitle";
import { BotActivityPicker } from "../TaskPicker";
import { LiveCallChip } from "../LiveCallPill";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { CHATHEAD_PILL, ChatHeaderMenu, PinnedBanner, chiefOfStaffBadge } from "./ChatHeaderParts";
import { ChatFullAccessBanner } from "./FullAccessBanner";
import { archiveOpenConversation, openConversationTitle } from "@/lib/conversations";
import type { ChatViewController } from "./useChatViewController";

export function renderChatViewHeader(s: ChatViewController) {
  const {
    bot, state, dispatch, showThreads, remoteClient, headerDragProps, headerNoDragStyle, controlsShiftStyle,
    advanced, mascotMotion, findOpen, setFindOpen, messages, headerAnimated, titleRename, setTitleRename,
  } = s;
  const conversationTitle = openConversationTitle(bot);
  const canEditConversation = conversationTitle !== null && !remoteClient;
  return (
    <div
      {...headerDragProps}
      data-hattera-chat-header
      className={cn(
        // @container so the chips on the right can fold to icon bubbles
        // when the column is narrow (side panel open, small window). A
        // container query never matches the container itself, so the row
        // that has to wrap is the child below, not this element.
        "@container/chathead px-5 py-3",
        // Room for the drawer button, which overlays this corner below md.
        "pl-11 md:pl-5",
      )}
    >
      {/* The chip group does not shrink, so in a narrow column (a phone,
          or a panel beside the chat) the name truncated to nothing and the
          rename pencil landed under the export button. Below 30rem the
          header wraps: name line on top, chips underneath on the right.
          From 30rem the bot sits in the middle of the header: three
          columns, the left one empty, so the name is centred on the chat
          itself. The controls' column never goes below their own width;
          when room is short it takes it from the empty side, which slides
          the name left rather than under the controls. */}
      <div data-chathead-row className="flex items-center justify-between @max-[30rem]/chathead:flex-wrap @max-[30rem]/chathead:gap-y-1 @min-[30rem]/chathead:grid @min-[30rem]/chathead:grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(max-content,1fr)]">
      <div data-chathead-identity className="flex min-w-0 items-center gap-2 @max-[30rem]/chathead:basis-full @min-[30rem]/chathead:col-start-2 @min-[30rem]/chathead:justify-self-center" style={headerNoDragStyle}>
        {/* The bot as one pill, the same shape as the model chip across the
            header: avatar and name together, opening the bot's settings.
            Simple mode makes the whole pill that one button; Advanced keeps
            the rename pencil inside it, so the avatar and the name stay
            their own buttons (a button cannot hold another). */}
        {advanced ? (
          <div data-chathead-pill className={cn(CHATHEAD_PILL, "pr-1")}>
            <button
              type="button"
              onClick={() => dispatch({ type: "toggleSettings", open: true })}
              className="flex shrink-0 items-center justify-center rounded-full"
              title={t("chat.openProfile")}
              aria-label={t("chat.openProfileAria", { name: bot.name })}
            >
              <BotAvatar
                bot={bot}
                state={stateForBot({ ...bot, messages })}
                size={24}
                motion={mascotMotion?.kind ?? "none"}
                motionKey={mascotMotion?.nonce ?? 0}
                animated={headerAnimated}
              />
            </button>
            <RenameTitle
              value={bot.name}
              onCommit={(name) => {
                if (window.ogb?.remoteClient?.active) {
                  void api(`/api/bots/${bot.id}/profile`, { method: "PATCH", body: JSON.stringify({ name }) })
                    .then(({ bot: updated }) => dispatch({ type: "botPatched", bot: updated }))
                    .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
                } else {
                  dispatch({ type: "updateBot", botId: bot.id, patch: { name } });
                }
              }}
              onActivate={() => dispatch({ type: "toggleSettings", open: true })}
              showEditButton
              className="truncate text-[14px] font-semibold text-ink"
              editButtonClassName="size-6 rounded-full"
              inputClassName="max-w-[220px] rounded-full bg-inset px-2 py-0.5 text-[14px] font-semibold"
            />
            {chiefOfStaffBadge(bot)}
          </div>
        ) : (
          <button
            type="button"
            data-chathead-pill
            onClick={() => dispatch({ type: "toggleSettings", open: true })}
            title={t("chat.openProfile")}
            aria-label={t("chat.openProfileAria", { name: bot.name })}
            className={cn(CHATHEAD_PILL, "pr-3.5 hover:bg-raised-hover")}
          >
            <BotAvatar
              bot={bot}
              state={stateForBot({ ...bot, messages })}
              size={24}
              motion={mascotMotion?.kind ?? "none"}
              motionKey={mascotMotion?.nonce ?? 0}
              animated={headerAnimated}
            />
            <span className="min-w-0 truncate text-[14px] font-semibold text-ink">{bot.name}</span>
            {chiefOfStaffBadge(bot)}
          </button>
        )}
        {/* The open conversation's title (SB1): which of the bot's threads
            this is, renamed in place with its pencil or More, Rename (SB5). */}
        {conversationTitle !== null && (
          <span data-chathead-conversation className="flex min-w-0 items-center gap-1 text-[13px] text-ink-secondary">
            <span aria-hidden="true">/</span>
            {canEditConversation ? (
              <RenameTitle
                value={conversationTitle || t("task.newShort")}
                onCommit={(title) => dispatch({ type: "renameTask", botId: bot.id, threadId: bot.threadId, title })}
                editRequest={titleRename}
                ariaLabel={t("task.renameAria")}
                showEditButton
                className="truncate text-[13px] text-ink-secondary"
                editButtonClassName="size-6 rounded-full"
                inputClassName="max-w-[220px] rounded-full bg-inset px-2 py-0.5 text-[13px]"
              />
            ) : (
              <span className="truncate">{conversationTitle || t("task.newShort")}</span>
            )}
          </span>
        )}
        {/* The pill draws no activity of its own: the sidebar avatar's
            presence dot and the composer (its placeholder and its Stop)
            already say a turn is running, at every width. The
            pill keeps one width either way, and a screen reader still
            hears when the bot starts working. */}
        <span role="status" className="sr-only" data-chathead-status>{bot.busy ? t("sidebar.preview.working") : ""}</span>
        {!bot.busy && bot.waitingForTeammates && <span className="truncate text-[12px] text-ink-secondary" role="status">Teammates working</span>}
      </div>
      <div
        data-chathead-controls
        className="flex shrink-0 items-center gap-2 @max-[30rem]/chathead:ml-auto @max-[30rem]/chathead:flex-wrap @max-[30rem]/chathead:justify-end @min-[30rem]/chathead:col-start-3 @min-[30rem]/chathead:justify-self-end"
        // The caption buttons sit over the header's right end; drop this
        // icon row 16px (visual only — the header keeps its height) so the
        // buttons clear the 26px overlay while the rest of the layout stays.
        style={controlsShiftStyle}
      >
        {/* Stop lives once, in the composer beside the message box (QW-7).
            Model, permission mode and context sit by the message box too
            (UI-12): the header keeps the bot's face, name and badge, the
            panel button and More. A Live call shows here only while one runs. */}
        <LiveCallChip currentBotId={bot.id} onOpen={(botId, threadId) => openThread(dispatch, { botId, threadId }, state, showThreads)} />
        {/* The right panel: Details, Library, Computer (UI-11), on the tab
            it last showed. */}
        <button
          type="button"
          data-tour="computer"
          data-chathead-panel
          onClick={() => dispatch({ type: "togglePanel" })}
          aria-pressed={state.computerOpen}
          className={cn(
            "rounded-md p-1.5 hover:bg-raised",
            state.computerOpen ? "text-accent-text" : "text-ink-secondary hover:text-ink",
          )}
          title={t("panel.toggle")}
          aria-label={t("panel.toggle")}
        >
          <PanelRight size={18} />
        </button>
        {/* Keep threads reachable even when the sidebar is collapsed.
            Less frequent actions share one menu. */}
        <ChatHeaderMenu
          key={`menu:${bot.threadId}`}
          bot={bot}
          messages={messages}
          findOpen={findOpen}
          onFind={() => setFindOpen((open) => !open)}
          onRoute={advanced && !remoteClient ? () => dispatch({ type: "togglePanel", open: true, tab: "details" }) : undefined}
          conversation={canEditConversation ? {
            onRename: () => setTitleRename((count) => count + 1),
            onNew: () => dispatch({ type: "newTask", botId: bot.id }),
            onArchive: () => archiveOpenConversation(dispatch, bot),
          } : undefined}
        />
      </div>
      </div>
    </div>
  );
}

export function renderChatViewBanners(s: ChatViewController) {
  const {
    bot, state, dispatch, showThreads, remoteClient, findOpen, setFindOpen, messages,
    routineExecution, resultsThreadId, canOpenResults,
  } = s;
  return (
    <>
      <BotActivityPicker bot={bot} />
      {/* Full access says so, with one way back (UI-12). */}
      <ChatFullAccessBanner bot={bot} />
      {routineExecution && <div className="mx-5 mb-2 flex flex-wrap items-center gap-2 rounded-lg border border-hairline/40 bg-inset px-3 py-2 text-[11.5px] text-ink-secondary">
        <span className="min-w-0 flex-1 truncate">{t("routines.executionDetails", { name: routineExecution.routineName })}</span>
        {canOpenResults && resultsThreadId && <button type="button" onClick={() => openNotificationTarget(dispatch, { botId: bot.id, threadId: resultsThreadId }, state, showThreads)} className="rounded px-2 py-1 text-accent hover:bg-raised">{t("routines.results.back")}</button>}
        <button type="button" onClick={() => dispatch({ type: "showRoutines", section: "logs", routineId: routineExecution.routineId, botId: bot.id })} className="rounded px-2 py-1 hover:bg-raised hover:text-ink">{t("routines.logs")}</button>
      </div>}
      {findOpen && <ChatFindBar threadId={bot.threadId} onClose={() => setFindOpen(false)} />}

      <ChatErrorBanner message={state.error} onDismiss={() => dispatch({ type: "error", message: null })} />
      <ChatNotice notice={state.notice} />

      {/* Pinned message banner */}
      <PinnedBanner
        bot={bot}
        pinnedId={bot.pinnedMessageId}
        messages={messages}
        onJump={(messageId) =>
          dispatch({ type: "focusMessage", threadId: bot.threadId, messageId })
        }
        onUnpin={remoteClient ? undefined : () =>
          dispatch({ type: "updateTask", botId: bot.id, threadId: bot.threadId, patch: { pinnedMessageId: "" } })
        }
      />
    </>
  );
}
