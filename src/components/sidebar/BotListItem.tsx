import { memo, useEffect, useState } from "react";
import { ChevronRight, Crown, FolderPlus, Loader2, MoreHorizontal, Phone, Pin, Plus } from "lucide-react";
import { api, formatTime, botOpensTo, openBot } from "@/state/store";
import { liveActivityLabel } from "@/lib/live-activity";
import { BotAvatar } from "../Avatar";
import { stateForBot } from "@/lib/mascot";
import { cn } from "@/lib/cn";
import { searchMatchesThreads, useSearchDisclosure } from "@/lib/search-disclosure";
import { t } from "@/lib/i18n";
import { WorkingDots } from "../WorkingIndicator";
import { RenameTitle } from "../RenameTitle";
import { BotProjectDialog } from "../BotProjects";
import { botListItemPointerIntent } from "@/lib/sidebar-selection";
import { useShowThreads } from "@/lib/thread-preferences";
import { botShowsUnread } from "@/lib/bot-unread";
import { SidebarBotActivity, sidebarBotActivityTasks } from "../SidebarBotActivity";
import { useLiveMedia } from "@/lib/live-call-media";
import { liveBadgeFor } from "../LiveCallPill";
import { BotThreadList } from "./BotThreadList";
import { RecentConversations } from "./RecentConversations";
import { draftPreview, useHasDraft } from "@/lib/drafts";
import { type BotRowProps, useVisibleMessages } from "./botRow";
import { lastTurnFailure, openBotContextMenu, preview } from "./shared";
import { nowDoing, presenceRing } from "@/lib/presence-line";
import { SIDEBAR_INLINE, useMediaQuery } from "@/lib/use-media-query";

export const BotListItem = memo(function BotListItem(props: BotRowProps) {
  const { bot, selected, deleting, mascotMotion, reveal, pendingQueued, instances, liveCall, density, quiet, query, dispatch, onMenu, presence } = props;
  const showThreads = useShowThreads();
  const draftId = `bot:${bot.id}:${bot.threadId}`;
  const draft = useHasDraft(draftId);
  const liveMedia = useLiveMedia();
  const remoteClient = typeof window !== "undefined" && window.ogb?.remoteClient?.active === true;
  const [renaming, setRenaming] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  // a search opens this bot only when it has a matching thread or folder to
  // show, and clearing it puts the bot back as it was (MOCA-293)
  const [threadsOpen, setThreadsOpen] = useSearchDisclosure(`bot:${bot.id}`, showThreads ? query : "", searchMatchesThreads(query, bot.tasks, bot.projects));
  // a thread opened from a chip or #Title link: unfold this bot so the row
  // it lands on is on screen (BotThreadList scrolls it into view)
  useEffect(() => { if (reveal && showThreads) setThreadsOpen(true); }, [reveal, showThreads]);
  // one thread is the bot itself; the disclosure only earns its place once
  // there is a list (a second thread or a folder) to open
  const hasThreadList = (bot.tasks?.filter((task) => !task.routineRunId).length ?? 1) > 1 || (bot.projects?.length ?? 0) > 0 || Boolean(query);
  const iconOnly = density === "icons";
  // In the phone drawer a row keeps one button, its menu, which also holds
  // New thread and New folder: three icons on every row were clutter (G8).
  const rowShortcuts = useMediaQuery(SIDEBAR_INLINE, true);
  const expanded = showThreads && !iconOnly && threadsOpen && hasThreadList;
  useEffect(() => {
    if (iconOnly) setRenaming(false);
  }, [iconOnly]);
  // one medium portrait for every bot, the Chief of Staff included: the
  // name and the line under it carry the row, not the mascot's size
  const avatarSize = iconOnly ? 44 : density === "compact" ? (showThreads ? 26 : 36) : (showThreads ? 32 : 44);
  // the visible branch, so a version switch changes the row with the chat
  const visible = useVisibleMessages(bot);
  const last = visible.at(-1);
  // the role from Bot Settings → Title is not drawn in the row: a row is the
  // name and what was last said. The role and the Chief of Staff mark stay
  // in the avatar's tooltip and are read out with the name.
  const title = bot.title.trim();
  const details = [title, bot.chiefOfStaff ? t("sidebar.bot.chiefOfStaff") : ""].filter(Boolean);
  const rowClass = cn(
    "flex w-full items-center rounded-xl text-left outline-none transition-colors duration-150 focus-visible:ring-1 focus-visible:ring-accent/60",
    iconOnly
      ? "justify-center px-1 py-1.5"
      : density === "compact"
        ? cn(showThreads ? "gap-1.5 py-1" : "gap-2.5 py-1.5", showThreads && rowShortcuts ? "pl-6 pr-9 group-hover:pr-[5.75rem] group-focus-within:pr-[5.75rem] touch:pr-[5.75rem]" : showThreads ? "pl-6 pr-9" : "pl-2 pr-9")
        : cn(showThreads ? "gap-2 py-2" : "gap-3 py-2", showThreads && rowShortcuts ? "pl-6 pr-9 group-hover:pr-[5.75rem] group-focus-within:pr-[5.75rem] touch:pr-[5.75rem]" : showThreads ? "pl-6 pr-9" : "pl-2.5 pr-9"),
    // Chief of Staff is called out by the crown on its avatar, not by tinting
    // the whole row — an accent border + fill read as "selected" even when
    // another bot was active. The selected row is one soft raised surface.
    selected ? "bg-raised shadow-[0_1px_2px_rgb(0_0_0/0.10)]" : "hover:bg-raised/50",
  );
  const activityTasks = sidebarBotActivityTasks(bot, pendingQueued);
  const waiting = bot.activity === "waiting-on-you" || activityTasks.some((task) => task.activity === "waiting-on-you");
  // Real work in a sibling still outranks an idle coordination wait.
  const working = !waiting && (Boolean(bot.busy) || activityTasks.some((task) => task.busy || task.activity === "working"));
  const teammateWait = !waiting && !working && (Boolean(bot.waitingForTeammates) || activityTasks.some((task) => Boolean(task.waitingForTeammates)));
  const queued = activityTasks.some((task) => task.queued);
  const showDraft = draft && !selected && !waiting && !teammateWait && !queued;
  const unread = botShowsUnread(bot);
  // this window, a phone or another window is on a Live call with the bot
  const onLiveCall = liveBadgeFor(bot.id, liveMedia, liveCall);
  // quiet rows drop the last-message preview but keep a line that reports
  // something happening now; an idle bot is just its name
  const statusLine = deleting || working || waiting || teammateWait || queued;
  // the last turn failed: a small warning dot, never the error as the preview
  const failure = working || waiting || teammateWait || queued ? null : lastTurnFailure(bot, visible, instances);
  const ring = presenceRing({ working, waiting, failed: Boolean(failure) });
  // what the bot is doing right now, from its live presence (SV-03)
  const now = nowDoing(ring, presence);
  const body = (
    <>
      {/* flex, not inline: an inline wrapper adds a baseline gap under the
          avatar and makes the row taller than before the presence dot */}
      <span className="relative flex shrink-0" title={iconOnly ? undefined : [bot.name, ...details].join(" · ")}>
        <BotAvatar
          bot={bot}
          state={stateForBot({ ...bot, messages: visible })}
          size={avatarSize}
          motion={mascotMotion?.kind ?? "none"}
          motionKey={mascotMotion?.nonce ?? 0}
          // Motion means something is happening. A resting bot holds a resting
          // pose — N idle rows bobbing at display rate was most of the app's
          // visible-idle CPU (states are keyword-derived, so "working" can be
          // decorative; working/unread/motion are the real signals).
          animated={working || unread || (mascotMotion?.kind ?? "none") !== "none"}
        />
        {ring && (
          // UI-20 presence ring: green working, amber needs you, red failed,
          // none idle. The same ring the room header and team map show. It
          // sits just outside the portrait, so it reads on a photo and on a
          // mascot alike, and it is the activity signal in icons-only
          // density, where the line is hidden. No motion: the line moves.
          <span
            data-testid="presence-ring"
            data-ring={ring}
            {...(ring === "working" ? { "aria-hidden": true } : ring === "needs_you"
              ? { role: "status", "aria-label": t("sidebar.preview.waiting"), title: t("sidebar.preview.waiting") }
              : { role: "img", "aria-label": failure ?? undefined, title: failure ?? undefined })}
            className={cn(
              "pointer-events-none absolute -inset-[3px] rounded-full border-2",
              ring === "working" ? "border-success" : ring === "needs_you" ? "border-warning" : "border-danger",
            )}
          />
        )}
        {teammateWait && <span data-testid="teammate-wait-dot" role="status" aria-label={t("sidebar.preview.waitingOnTeammate")} title={t("sidebar.preview.waitingOnTeammate")}
          className={cn("absolute -right-0.5 -bottom-0.5 rounded-full border-2 border-panel bg-accent", iconOnly ? "size-3" : "size-2.5")} />}
        {!teammateWait && !waiting && !working && queued && <span data-testid="queued-dot" role="status" aria-label={t("task.queued")} title={t("task.queued")}
          className={cn("absolute -right-0.5 -bottom-0.5 rounded-full border-2 border-panel bg-ink-secondary", iconOnly ? "size-3" : "size-2.5")} />}
        {bot.chiefOfStaff && iconOnly && (
          // icons-only rows have no name line: the crown sits on the
          // portrait's top corner, opposite the presence dot
          <span className="absolute -left-1 -top-1 flex rounded-full bg-raised p-[3px]">
            <Crown size={11} strokeWidth={2.25} className="shrink-0 text-accent" role="img" aria-label={t("sidebar.bot.chiefOfStaff")} data-testid="chief-crown">
              <title>{t("sidebar.bot.chiefOfStaff")}</title>
            </Crown>
          </span>
        )}
        {onLiveCall && iconOnly && (
          // icons-only rows have no name line: the badge sits on the avatar,
          // opposite the presence dot
          <span className="absolute -right-1 -top-1 flex rounded-full bg-panel p-0.5">
            <Phone className="size-3 shrink-0 text-success" role="img" aria-label={t("call.live.badge")} data-testid="live-call-badge">
              <title>{t("call.live.badge")}</title>
            </Phone>
          </span>
        )}
      </span>
      <div className={cn("min-w-0 flex-1", iconOnly && "hidden")}>
        <div className="flex items-baseline justify-between gap-2">
          <span className="flex min-w-0 grow items-center gap-1.5 truncate text-[15px] font-semibold leading-5 text-ink">
            {bot.pinned && <Pin size={12} className="shrink-0 text-ink-secondary" />}
            <RenameTitle
              key={iconOnly ? "icons" : "expanded"}
              value={bot.name}
              onCommit={(name) => {
                if (remoteClient) {
                  void api(`/api/bots/${bot.id}/profile`, { method: "PATCH", body: JSON.stringify({ name }) })
                    .then(({ bot: updated }) => dispatch({ type: "botPatched", bot: updated }))
                    .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
                } else {
                  dispatch({ type: "updateBot", botId: bot.id, patch: { name } });
                }
              }}
              onEditingChange={setRenaming}
              className="truncate"
              inputClassName="w-full rounded bg-inset px-1 py-0.5 text-[15px] font-semibold"
            />
            {bot.chiefOfStaff && !renaming && (
              // one small crown after the name marks the Chief of Staff in
              // every density; the words live in the tooltip and are read out
              <Crown size={13} strokeWidth={2.25} className="shrink-0 text-accent" role="img" aria-label={t("sidebar.bot.chiefOfStaff")} data-testid="chief-crown">
                <title>{t("sidebar.bot.chiefOfStaff")}</title>
              </Crown>
            )}
            {/* the role is read out with the name, not drawn */}
            {title && !renaming && <span className="sr-only">{`, ${title}`}</span>}
            {onLiveCall && !iconOnly && !renaming && (
              <Phone className="size-3 shrink-0 text-success" role="img" aria-label={t("call.live.badge")} data-testid="live-call-badge">
                <title>{t("call.live.badge")}</title>
              </Phone>
            )}
          </span>
          {selected && last && !renaming && !expanded && (
            <span className="shrink-0 text-[12px] tabular-nums text-ink-secondary transition-opacity group-hover:opacity-0 group-focus-within:opacity-0 touch:opacity-0">
              {formatTime(last.at)}
            </span>
          )}
          {(expanded || (quiet && !statusLine)) && unread && <span className="size-1.5 shrink-0 rounded-full bg-accent" aria-label={t("task.unreadMany")} />}
        </div>
        {(!expanded || deleting) && (!quiet || statusLine) && <div className="flex items-center justify-between gap-2">
          {deleting ? (
            <span role="status" className="flex min-w-0 items-center gap-1.5 truncate text-[13px] leading-[18px] text-ink-secondary">
              <Loader2 size={12} className="shrink-0 animate-spin" />
              {t("sidebar.bot.deletingRow")}
            </span>
          ) : (
            <span className="flex min-w-0 items-center gap-1.5 truncate text-[13px] leading-[18px] text-ink-secondary">
              {now ? (
                <span dir="auto" data-testid="now-doing" role="status" className="truncate">{now}</span>
              ) : working ? (
                // the same typing dots as the chat header; sized to the text's
                // line box so the row does not jump when work starts or ends
                <span className="flex h-[1.5em] items-center" role="status">
                  <WorkingDots size={3.5} />
                  <span className="sr-only">{t("sidebar.preview.working")}</span>
                </span>
              ) : (
                <span dir="auto" className="truncate">
                  {/* Unsent words wait in this chat (C8); not while it is on screen. */}
                  {showDraft && <span data-sidebar-draft="" className="font-medium text-accent-text">{t("sidebar.preview.draft")} </span>}
                  {waiting ? t("sidebar.preview.waiting") : teammateWait ? t("sidebar.preview.waitingOnTeammate") : queued ? t("task.queued")
                    // the unsent words stand in for the last message, as chat apps do
                    : showDraft ? draftPreview(draftId) || preview(bot, visible, instances) : preview(bot, visible, instances)}
                </span>
              )}
            </span>
          )}
          {unread && (
            <span className="size-2 shrink-0 rounded-full bg-accent" aria-label={t("task.unreadMany")} />
          )}
        </div>}
      </div>
    </>
  );
  const onContextMenu = (event: React.MouseEvent) => {
    openBotContextMenu(onMenu, bot.id, event);
  };
  const onSelect = (event: React.MouseEvent) => {
    if (renaming) return;
    const insideRenameInput = event.target instanceof HTMLInputElement;
    if (botListItemPointerIntent(event.type, insideRenameInput) === "select") {
      openBot(dispatch, bot, showThreads);
    }
  };

  return (
    <>
    <div className="group relative" title={iconOnly ? [bot.name, bot.title?.trim()].filter(Boolean).join(" · ") : undefined}>
      {/* Keep this wrapper mounted while RenameTitle swaps its label for an
          input. Replacing the wrapper tree remounts RenameTitle, loses its
          editing state, and leaves the row stuck in rename mode. Omitting
          role=button also keeps the input visible to assistive technology. */}
      <div
        role={renaming ? undefined : "button"}
        tabIndex={renaming ? undefined : 0}
        aria-label={
          !renaming && iconOnly
            ? deleting
              ? t("sidebar.bot.deletingAria", { name: bot.name })
              : `${bot.name}${bot.title?.trim() ? ` · ${bot.title.trim()}` : ""}${bot.chiefOfStaff ? ` · ${t("sidebar.bot.chiefOfStaff")}` : ""}${onLiveCall ? ` · ${t("call.live.badge")}` : ""}${waiting ? ` · ${t("sidebar.preview.waiting")}` : working ? ` · ${t("chat.activity.working")}` : teammateWait ? ` · ${t("sidebar.preview.waitingOnTeammate")}` : queued ? ` · ${t("task.queued")}` : ""}${unread ? ` · ${t("task.unread")}` : ""}`
            : undefined
        }
        aria-busy={deleting || undefined}
        // with no thread list open, the row is the conversation being looked at
        aria-current={selected && !expanded && !renaming ? "page" : undefined}
        data-sidebar-bot-row={bot.id}
        onClick={onSelect}
        onKeyDown={(event) => {
          if (renaming) return;
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            openBot(dispatch, bot, showThreads);
          }
        }}
        onContextMenu={onContextMenu}
        className={rowClass}
      >
        {body}
      </div>
      {showThreads && !iconOnly && hasThreadList && <button
        type="button"
        aria-label={t(threadsOpen ? "task.collapseNamed" : "task.expandNamed", { name: bot.name })}
        aria-expanded={threadsOpen}
        onClick={() => setThreadsOpen((open) => !open)}
        className="absolute left-0.5 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-ink-secondary outline-none hover:text-ink focus-visible:ring-1 focus-visible:ring-accent/60"
      ><ChevronRight aria-hidden="true" size={13} className={cn("transition-transform", threadsOpen && "rotate-90")} /></button>}
      {!renaming && iconOnly && unread && (
        <span className="pointer-events-none absolute bottom-1.5 right-1.5 size-2 rounded-full border border-panel bg-accent" />
      )}
      {!renaming && !deleting && !iconOnly && <>
        {showThreads && rowShortcuts && <button type="button" aria-label={t("task.newShort")} title={t("task.newShort")} onClick={() => { setThreadsOpen(true); dispatch({ type: "newTask", botId: bot.id }); }}
          className="pointer-events-none absolute right-[3.75rem] top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-ink-secondary opacity-0 hover:bg-raised hover:text-ink group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 touch:pointer-events-auto touch:opacity-70"><Plus size={14} /></button>}
        {showThreads && rowShortcuts && <button type="button" aria-label={t("folder.newNamed", { name: bot.name })} title={t("folder.new")} onClick={() => { setThreadsOpen(true); setCreatingProject(true); }}
          className="pointer-events-none absolute right-8 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-ink-secondary opacity-0 hover:bg-raised hover:text-ink group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 touch:pointer-events-auto touch:opacity-70"><FolderPlus size={14} /></button>}
        <button type="button" aria-label={t("sidebar.bot.actions", { name: bot.name })} title={t("sidebar.bot.actions", { name: bot.name })} aria-haspopup="menu" onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); onMenu({ botId: bot.id, x: rect.left, y: rect.bottom }); }}
          className="pointer-events-none absolute right-1 top-1/2 flex size-7 -translate-y-1/2 items-center justify-center rounded text-ink-secondary opacity-0 hover:bg-raised hover:text-ink group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100 max-md:pointer-events-auto max-md:opacity-70 touch:pointer-events-auto touch:opacity-70"><MoreHorizontal size={15} /></button>
      </>}
      {deleting && iconOnly && (
        <span className="pointer-events-none absolute bottom-1 right-1 rounded-full bg-card p-1 text-ink-secondary">
          <Loader2 size={12} className="animate-spin" />
        </span>
      )}
    </div>
    {/* Keep folder expansion state mounted while the preference is off. The
        hidden list omits its children, including any thread-menu portals. */}
    {!iconOnly && threadsOpen && hasThreadList && <BotThreadList {...props} hidden={!showThreads}
      // the same live verb the chat pane derives from the visible tail
      // ("Reading a file"), for the open thread's row while it works
      activityLabel={liveActivityLabel(last)}
      query={bot.name.toLowerCase().includes(query.toLowerCase()) || bot.title.toLowerCase().includes(query.toLowerCase()) ? "" : query} />}
    {!showThreads && selected && !iconOnly && !renaming && <RecentConversations bot={bot} dispatch={dispatch} />}
    {!expanded && <SidebarBotActivity bot={bot} rowThreadId={selected ? bot.threadId : botOpensTo(bot, showThreads)} density={density} pendingQueued={pendingQueued} dispatch={dispatch} />}
    {showThreads && creatingProject && <BotProjectDialog bot={bot} onClose={() => setCreatingProject(false)} />}
    </>
  );
});
