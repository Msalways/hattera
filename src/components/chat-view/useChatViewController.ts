import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useAdvancedMode } from "@/lib/interface-mode";
import { useShowThreads } from "@/lib/thread-preferences";
import { localSystemVoiceActive } from "@/lib/local-voice";
import { computerStartLine } from "@/lib/computer-start";
import { useCaptionChrome } from "@/components/DesktopCapabilities";
import { currentTaskBot, useStore, visibleMessages, type Bot } from "@/state/store";
import { useGrowToEnd } from "../LiveTurn";
import { resolveThoughtAnchor, visibleLiveTurn } from "@/lib/live-turn";
import { showToolCallsEnabled, skillAuthoringEnabled } from "@/lib/feature-flags";
import { peerLine } from "@/lib/peer-message";
import { sendAwaitingTurn, showWorkingDots } from "@/lib/turn-tail";
import { runSteps, runSummary } from "@/lib/verify-steps";
import { useShowRunCard } from "@/lib/run-card-preferences";
import { effectivePlace } from "@/lib/place";
import { activeLocale } from "@/lib/i18n";
import { useFocusAcrossRegroup } from "../useFocusAcrossRegroup";
import { splitTranscriptAttachments } from "@/lib/composer-attachments";
import { useComposerDockPad } from "@/lib/composer-dock";
import { useTranscriptViewport } from "@/hooks/use-transcript-viewport";
import { useUnreadDivider } from "@/hooks/use-unread-divider";
import { useReplyDraft } from "@/lib/drafts";
import { transcriptLookups } from "@/lib/transcript-derivations";
import { splitTranscriptCitations } from "@/lib/citations";
import { useCanWriteIn } from "@/lib/cloud-guest";
import { latestFailure, latestReply, type TranscriptSnapshot } from "@/lib/transcript-announcer";
import { pendingApprovals } from "../PendingApproval";
import { type ChatRows, useDrawnBots } from "./rows";

/** The chat's state, effects, handlers and derived values, in the order the
 * chat has always called its hooks. The render helpers read from it. */
export function useChatViewController(profile: Bot) {
  const bot = useMemo(() => currentTaskBot(profile), [profile]);
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  const remoteClient = window.ogb?.remoteClient?.active === true;
  // Simple mode reaches other threads from the sidebar; the header picker is Advanced only.
  // Without a native title bar (macOS inset lights, frameless Windows) this
  // header is the window drag region. On Windows the icon row also shifts
  // below the 26px-tall corner the renderer-drawn caption buttons occupy.
  const { dragProps: headerDragProps, noDragStyle: headerNoDragStyle, controlsShiftStyle } = useCaptionChrome();
  const composerDockRef = useRef<HTMLDivElement>(null);
  const composerDock = useComposerDockPad(composerDockRef);
  const advanced = useAdvancedMode();
  // A guest on an OMB Cloud home writes only in conversations it opened.
  const canWrite = useCanWriteIn(bot.threadId);

  const computerStarting = computerStartLine(state.computerStarts[bot.id], bot.name);
  const mascotMotion = state.mascotMotion?.botId === bot.id ? state.mascotMotion : null;
  const [findOpen, setFindOpen] = useState(false);
  // More, Rename: opens the header's conversation title editor (SB5).
  const [titleRename, setTitleRename] = useState(0);
  // The request route strip ("Next request: ..."), opened from More (UI-12).
  const { replyTo, selectReply, clearReply, consumeReply, restoreReply } = useReplyDraft(
    bot.threadId,
    `bot:${bot.id}:${bot.threadId}`,
    bot.messages,
  );
  useEffect(() => setFindOpen(false), [bot.threadId]);
  useEffect(() => {
    const onFind = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        setFindOpen(true);
      }
    };
    window.addEventListener("keydown", onFind);
    return () => window.removeEventListener("keydown", onFind);
  }, []);

  // only the active branch is rendered; forks stay reachable via ‹ › nav.
  // Keyed on the transcript alone: a bot frame that leaves it untouched
  // keeps this array, and the rows memoized on it.
  const { messages: allMessages, activeLeafId } = bot;
  const messages = useMemo(() => visibleMessages({ messages: allMessages, activeLeafId }), [allMessages, activeLeafId]);
  // edit versions, reply targets, the Retry row: once per list, not per row
  const lookups = useMemo(() => transcriptLookups(allMessages, messages), [allMessages, messages]);
  // The bot's run in the current ask — every command it ran, the control-CLI
  // ones verified — for the run card. Saving mirrors the /learn gate: the
  // flag, an engine with the agents tools, and a bot that can take a message
  // now — plus a run with something to keep.
  const recordedRun = useMemo(() => runSteps(messages), [messages]);
  const recordedRunCounts = runSummary(recordedRun);
  const engineSupportsAgents = Boolean(
    state.instances.find((instance) => instance.instanceId === bot.modelSelection.instanceId)?.capabilities?.agentsMcp,
  );
  const canSaveRun =
    skillAuthoringEnabled(state.config) && engineSupportsAgents && recordedRunCounts.passed > 0 && recordedRunCounts.running === 0 && !bot.busy;
  // A dismissal is pinned to the run's last step, per thread: the card comes
  // back when the bot runs another command, not merely when a step settles,
  // and stays away across a switch to another thread and back.
  const [runDismissed, setRunDismissed] = useState<ReadonlyMap<string, string>>(() => new Map());
  const lastRunStep = recordedRun.at(-1);
  const showRunCard = useShowRunCard();

  // one message at a time may be in edit mode
  const [editingId, setEditingId] = useState<string | null>(null);
  // Only a tail of the thread mounts; everything derived below (lastBotTextId,
  // lastUserMessage, working dots) stays computed from the FULL list.
  const {
    scrollRef,
    transcriptRef,
    topSentinelRef,
    transcriptKey,
    following,
    windowedMessages,
    hiddenCount,
    laterCount,
    olderPending,
    showLater,
    jumpToLatest,
    scrollHandlers,
  } = useTranscriptViewport({
    ownerId: bot.id,
    threadId: bot.threadId,
    messages,
    pinOn: [bot.busy, composerDock.pad],
    hasMore: bot.hasMore,
    holdStill: editingId !== null,
  });

  const lastBotTextId = useMemo(
    () => [...messages].reverse().find((m) => m.role === "bot" && m.kind === "text")?.id,
    [messages],
  );
  const unreadDivider = useUnreadDivider({ threadId: bot.threadId, messages, following });
  // What the engine is streaming right now. Display only: the stored message
  // replaces it, and it never enters `messages` (so the memoised list does
  // not re-render per delta).
  const live = visibleLiveTurn(state.liveTurns[bot.threadId ?? ""]);
  const thoughtRecords = state.thoughts[bot.threadId ?? ""];
  const liveThought = live?.reasoning ? { anchorId: live.anchorId, startedAt: live.thoughtStartedAt } : undefined;
  const liveSegments = live?.thoughts ?? [];
  // Earlier segments only change when one closes, never per delta.
  const liveSegmentsKey = liveSegments.map((s) => `${s.anchorId ?? ""}@${s.startedAt ?? ""}`).join("|");
  const messageIds = useMemo(() => new Set(messages.map((m) => m.id)), [messages]);
  const resolveThoughtAnchorFor = useCallback(
    (anchorId: string | undefined, startedAt: number | undefined) => resolveThoughtAnchor(messages, messageIds, anchorId, startedAt),
    [messages, messageIds],
  );
  const thoughtAnchors = useMemo(() => {
    const anchors = new Set<string>();
    for (const thought of thoughtRecords ?? []) {
      const id = resolveThoughtAnchorFor(thought.anchorId, thought.startedAt);
      if (id) anchors.add(id);
    }
    const liveId = liveThought && resolveThoughtAnchorFor(liveThought.anchorId, liveThought.startedAt);
    if (liveId) anchors.add(liveId);
    for (const segment of liveSegments) {
      const id = resolveThoughtAnchorFor(segment.anchorId, segment.startedAt);
      if (id) anchors.add(id);
    }
    return anchors;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thoughtRecords, liveThought?.anchorId, liveThought?.startedAt, liveSegmentsKey, resolveThoughtAnchorFor]);
  const growToEnd = useGrowToEnd(following, scrollRef);
  const liveReplyShown = useRef(false);
  if (live?.reply) liveReplyShown.current = true;
  else if (!bot.busy) liveReplyShown.current = false;

  // What the rows read besides their own message (see ChatRows).
  const bots = useDrawnBots(state.bots);
  const mentionPeers = useMemo(() => bots.filter((peer) => peer.id !== bot.id), [bots, bot.id]);
  const focus = state.focusMessage?.threadId === bot.threadId ? state.focusMessage : null;
  const showToolCalls = showToolCallsEnabled(state.config);
  const tts = state.config?.tts;
  const localVoice = localSystemVoiceActive();
  const locale = activeLocale();
  const busy = Boolean(bot.busy);
  // The header face moves only while the bot works or plays a motion beat,
  // as in the sidebar: a resting face left open would redraw at display rate.
  const headerAnimated = busy || (mascotMotion?.kind ?? "none") !== "none";
  // read when a citation is clicked, so the rows need not change per message
  const branch = useRef(messages);
  branch.current = messages;
  const onBranch = useCallback((messageId: string) => branch.current.some((m) => m.id === messageId), []);
  const rows = useMemo<ChatRows>(
    () => ({ botId: bot.id, threadId: bot.threadId, botName: bot.name, voiceId: bot.voice, tts, localVoice, busy, bots, mentionPeers, focus, showToolCalls, locale, dispatch, onBranch }),
    [bot.id, bot.threadId, bot.name, bot.voice, tts, localVoice, busy, bots, mentionPeers, focus, showToolCalls, locale, dispatch, onBranch],
  );
  // Where this conversation works, for the place icon on screen and page tools.
  const place = effectivePlace(bot, bot.tasks?.find((task) => task.threadId === bot.threadId));

  useEffect(() => setEditingId(null), [bot.id, bot.threadId]);
  // stable handler identities — MessagesList is memo'd on them
  const startEdit = useCallback((id: string) => setEditingId(id), []);
  const cancelEdit = useCallback(() => setEditingId(null), []);
  const submitEdit = useCallback(
    (messageId: string, text: string) => {
      setEditingId(null); // closes the editor first — a double Enter can't fork twice
      dispatch({ type: "editMessage", botId: bot.id, threadId: bot.threadId, messageId, text });
    },
    [bot.id, bot.threadId, dispatch],
  );
  const lastUserMessage = useMemo(
    () => [...messages].reverse().find((m) => m.role === "user" && m.kind === "text" && !peerLine(m)),
    [messages],
  );
  const lastUserMessageHasAttachments = useMemo(() => {
    if (!lastUserMessage?.text) return false;
    const cited = splitTranscriptCitations(lastUserMessage.text);
    const attached = splitTranscriptAttachments(cited.display);
    return cited.citations.length > 0 || attached.images.length > 0 || attached.files.length > 0;
  }, [lastUserMessage]);

  // Mascot while the turn works. Streaming stays invisible — when the reply
  // is finished, the whole bubble pops in above the mascot.
  const lastMessage = messages.at(-1);
  const toolInFlight = lastMessage?.kind === "activity" && lastMessage.tool?.ok === undefined;
  // A message on its way starts a turn: the working row shows from the send,
  // not from the server's busy frame (C4).
  const working = Boolean(bot.busy) || sendAwaitingTurn(messages);
  const waiting = Boolean(
    working &&
      bot.activity !== "waiting-on-you" &&
      showWorkingDots(working, lastMessage),
  );
  const wasWaiting = useRef(false);
  const [popping, setPopping] = useState<string | null>(null);
  const poppingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (poppingTimer.current) clearTimeout(poppingTimer.current);
  }, []);
  const focusAcrossRegroup = useFocusAcrossRegroup(transcriptRef);
  useLayoutEffect(() => {
    if (poppingTimer.current) clearTimeout(poppingTimer.current);
    poppingTimer.current = null;
    wasWaiting.current = false;
    setPopping(null);
  }, [bot.id]);
  useEffect(() => {
    if (waiting) wasWaiting.current = true;
  }, [waiting]);
  useLayoutEffect(() => {
    if (lastMessage?.role !== "bot" || lastMessage.kind !== "text" || !wasWaiting.current) return;
    wasWaiting.current = false;
    // The reply was already on screen as it streamed: the stored message takes
    // its place as it is, with no pop-in to flash over it.
    if (liveReplyShown.current) {
      liveReplyShown.current = false;
      return;
    }
    const messageId = lastMessage.id;
    if (poppingTimer.current) clearTimeout(poppingTimer.current);
    setPopping(messageId);
    poppingTimer.current = setTimeout(() => {
      poppingTimer.current = null;
      setPopping((current) => current === messageId ? null : current);
    }, 520);
  }, [lastMessage?.id, lastMessage?.role, lastMessage?.kind]);
  const presenceVisible = waiting || popping !== null;
  const announcement = useMemo((): TranscriptSnapshot => {
    const approval = pendingApprovals(messages)[0];
    return {
      busy: Boolean(bot.busy),
      reply: latestReply(messages, () => bot.name),
      failure: latestFailure(messages, () => bot.name),
      approval: approval ? { id: approval.requestId, name: bot.name } : undefined,
    };
  }, [messages, bot.busy, bot.name]);
  // Wall-clock anchor for the working row's elapsed readout — the server
  // stamps the turn's real start (turnStartedAt), so switching threads keeps
  // the count truthful; Date.now() only covers servers without the stamp.
  const [busySince, setBusySince] = useState<number | null>(null);
  useEffect(() => {
    setBusySince(bot.busy ? bot.turnStartedAt ?? Date.now() : null);
  }, [bot.busy, bot.id, bot.threadId, bot.turnStartedAt]);

  // regenerate = fork the last user message with the same text — reuses the
  // existing branch machinery, so the old answer stays reachable via ‹ ›
  const regenerate = useCallback(() => {
    if (lastUserMessage?.text && !bot.busy && !lastUserMessage.id.startsWith("optimistic-")) {
      dispatch({ type: "editMessage", botId: bot.id, threadId: bot.threadId, messageId: lastUserMessage.id, text: lastUserMessage.text });
    }
  }, [lastUserMessage, bot.busy, bot.id, bot.threadId, dispatch]);

  const routineExecution = state.routineRuns.find((run) => run.target === "bot" && run.botId === bot.id && run.threadId === bot.threadId);
  const resultsThreadId = routineExecution?.resultsThreadId ?? routineExecution?.sourceThreadId;
  const canOpenResults = resultsThreadId && [...state.bots, ...state.groups].some((owner) => owner.threadId === resultsThreadId || owner.tasks?.some((task) => task.threadId === resultsThreadId));
  return {
    bot, state, dispatch, showThreads, remoteClient, headerDragProps, headerNoDragStyle, controlsShiftStyle,
    composerDockRef, composerDock, advanced, canWrite, computerStarting, mascotMotion, findOpen, setFindOpen,
    titleRename, setTitleRename,
    replyTo, selectReply, clearReply, consumeReply, restoreReply, messages, lookups, recordedRun, canSaveRun,
    runDismissed, setRunDismissed, lastRunStep, showRunCard, lastBotTextId, unreadDivider, live,
    resolveThoughtAnchorFor, thoughtAnchors, growToEnd, mentionPeers, headerAnimated, rows, place, editingId,
    setEditingId, startEdit, cancelEdit, submitEdit, lastUserMessage, lastUserMessageHasAttachments,
    toolInFlight, popping, focusAcrossRegroup, presenceVisible, announcement, busySince, regenerate,
    routineExecution, resultsThreadId, canOpenResults, scrollRef, transcriptRef, topSentinelRef,
    transcriptKey, following, windowedMessages, hiddenCount, laterCount, olderPending, showLater,
    jumpToLatest, scrollHandlers, profile,
  };
}

export type ChatViewController = ReturnType<typeof useChatViewController>;
