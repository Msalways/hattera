import { track } from "@/lib/analytics";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type SetStateAction } from "react";
import { ArrowUp, BookOpen, Clock, FileText, Mic, Paperclip, Sparkles, Square, Target, Users, X, Zap } from "lucide-react";
import { useStore, visibleMessages, currentTaskBot, type Bot, type Group, type Message } from "@/state/store";
import { sendAwaitingTurn } from "@/lib/turn-tail";
import { request } from "@/lib/api";
import { botRoutes } from "../../shared/api/bots";
import { cn } from "@/lib/cn";
import { useMenuMotion } from "./MenuMotion";
import { activeLocale, t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { imeComposing, sendKeyLabel, sendsMessage, useSendKey } from "@/lib/send-key";
import {
  draftRevision,
  appendDraftAttachments,
  changeDraftAttachmentPending,
  forgetFailedComposerSend,
  markDraftEdited,
  prependComposerDraft,
  recoverFailedComposerSend,
  rememberFailedComposerSend,
  replaceDraftAttachment,
  restoredSendId,
  restoredRequestText,
  useComposerDraft,
  useComposerChannelMode,
  useDraftAttachmentPending,
  useFailedComposerSends,
  type ComposerSendSnapshot,
  type FailedComposerSend,
} from "@/lib/drafts";
import { BotAvatar } from "./Avatar";
import { ComposerMenuRow } from "./ComposerMenuRow";
import { MentionTextarea } from "./MentionTextarea";
import { MESSAGE_BOX_ATTRIBUTE } from "@/lib/message-box-focus";
import { ComposerAttachments, pathForFile } from "./ComposerAttachments";
import { splitTranscriptCitations, type CitationAttachment } from "@/lib/citations";
import { PlaceChip } from "./PlaceChip";
import { ThreadModeControl } from "./ThreadModeControl";
import { RoomApprovalControl } from "./group-view/RoomApproval";
import { ApprovalLevelNotice } from "./ApprovalLevelNotice";
import { ModelPicker } from "./ModelPicker";
import { ChatUsageEntry } from "./ChatUsageDetails";
import { approvalModeFor } from "../../shared/approval-mode";
import {
  appendPastedText,
  handoffAttachmentImagePreview,
  clipboardHasImages,
  clipboardImageFiles,
  composeMessage,
  codeViewFor,
  dataContextFor,
  composerShouldRefocus,
  fileAttachment,
  composerTakesFocusOnOpen,
  imageAttachmentFromFile,
  replyTargetTakesFocus,
  intakeFiles,
  isLongPaste,
  optimisticImageAttachment,
  pasteAttachment,
  releaseAttachmentImagePreview,
  type Attachment,
  type PasteAttachment,
} from "@/lib/composer-attachments";
import { normalizeState } from "@/lib/mascot";
import { goalCoordinatorForComposer, groupComposerHint, jevRoomRoutingOn, openTaskWorking, roomRespondersForComposer } from "@/lib/group-routing";
import { openTurnEdits } from "@/lib/turn-edits";
import { approvalDecision, isDurableApproval, PendingApprovalActions, PendingApprovalPanel, pendingApprovals, pendingIsDestructive } from "./PendingApproval";
import { CallButton } from "./CallView";
import { useDesktopCapabilities } from "./DesktopCapabilities";
import { ComposerReplyStrip } from "./ReplyQuote";
import { escapeCancelsReply } from "@/lib/replies";
import { useThreadRefs } from "./ThreadRefs";
import {
  QueuedComposerMessages,
  composerCanSteerQueuedMessages,
  doubleEnterSteerWindowExpiresAt,
  doubleEnterSteersQueue,
} from "./ComposerQueuedMessages";
import { skillAuthoringEnabled } from "@/lib/feature-flags";
import { mentionChoicesForQuery, mentionRowDescription } from "@/lib/mentions";
import { serializeThreadRefs, threadTokenFromPaste, threadTokenSpacing } from "@/lib/thread-refs";
import {
  composerSlashTrigger,
  goalTextFromComposer,
  replaceComposerSlashTrigger,
  skillSlashCommands,
  slashCommandMatches,
  type ComposerSlashActionId,
  type ComposerSlashCommand,
} from "@/lib/composer-commands";
import { useSlashSkills } from "@/lib/use-slash-skills";
import { fileQueryOf, useWorkingFiles } from "@/lib/use-working-files";
import { WORKING_FILES_QUERY_MAX, type WorkingFileEntry } from "../../shared/api/working-files";
import { nextPromptSuggestion } from "@/lib/next-prompt";
import { lastNonReceipt } from "@/lib/receipts";
import { takeSuggestion } from "@/lib/empty-chat";

/** The active @mention query at the caret: the text between an `@` that
 * starts a word and the caret. null = no mention being typed. */
function mentionQueryAt(text: string, caret: number): { start: number; query: string } | null {
  const upto = text.slice(0, caret);
  const at = upto.lastIndexOf("@");
  if (at === -1) return null;
  if (at > 0 && !/\s/.test(upto[at - 1])) return null; // user@host, not a tag
  const query = upto.slice(at + 1);
  if (query.includes("@") || query.includes("\n")) return null;
  // A bot's name may hold spaces and stays short; a file path (C14) holds
  // no spaces and may run longer.
  if (query.length > (/\s/.test(query) ? 24 : WORKING_FILES_QUERY_MAX)) return null;
  return { start: at, query };
}

/** One row of the "@" list: a bot (or @everyone) to tag, or a file from the
 * working folder to attach (C14). */
type BotChoice = { kind: "bot"; id: string; name: string; bot?: Bot };
type FileChoice = { kind: "file"; id: string; name: string; file: WorkingFileEntry };
type MentionChoice = BotChoice | FileChoice;

const mentionGroupHeading = "px-3 pb-1 pt-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-secondary";

/** "src/lib/api.ts" -> "src/lib": the second line of a file row. */
function fileFolder(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "" : path.slice(0, slash);
}

interface ComposerDraftSnapshot extends ComposerSendSnapshot {
  reply: Message | null;
}

/** Renders the editable message composer and its pending attachments. */
export function Composer({
  bot: profile,
  group,
  members,
  onEditLast,
  replyTo,
  onClearReply,
  onConsumeReply,
  onRestoreReply,
  locked: setupLocked = false,
}: {
  bot?: Bot;
  group?: Group;
  members?: Bot[];
  onEditLast?: () => void;
  replyTo?: Message | null;
  onClearReply?: () => void;
  onConsumeReply?: () => void;
  onRestoreReply?: (message: Message, threadId: string) => void;
  /** New rooms keep the composer inert until their setup is saved or skipped. */
  locked?: boolean;
}) {
  const bot = profile ? currentTaskBot(profile) : undefined;
  const locked = setupLocked || Boolean(bot?.awaitingThreadSnapshot);
  const { state, dispatch } = useStore();
  const { threads, currentBotId } = useThreadRefs();
  const { capabilities } = useDesktopCapabilities();
  // Simple leaves where a conversation works to its bot's Works on (Auto by
  // default); pinning a place per conversation is an Advanced control.
  const advanced = useAdvancedMode();
  // Enter, Shift+Enter or Ctrl/⌘+Enter, from Settings → Appearance; the hints name it.
  const sendKey = useSendKey();
  const sendLabel = sendKeyLabel(sendKey);
  const remoteClient = window.ogb?.remoteClient?.active === true;
  // Unified target: a 1:1 bot thread or a room. In a room the @ picker
  // offers members plus @everyone; explicit mentions override the room's
  // configured default responder.
  const threadId = group?.threadId ?? bot?.threadId ?? "";
  const currentGroupTask = group?.tasks?.find((task) => task.threadId === threadId);
  const groupBusyBotId = currentGroupTask?.busyBotId ?? (currentGroupTask?.working ? group?.busyBotId : (group?.threadId === threadId ? group?.busyBotId : null));
  const groupWorking = group ? openTaskWorking(group) : false;
  const busy = group ? Boolean(groupWorking || groupBusyBotId) : Boolean(bot?.busy);
  // A message just sent is a turn on its way: Stop shows now, not when the
  // server's busy frame lands (C4).
  const starting = !group && !busy && Boolean(bot) && sendAwaitingTurn(visibleMessages(bot!));
  // Stop is the chat's one Stop (QW-7): it also ends hand-offs a bot is
  // still waiting on, as the header's Stop did.
  const stoppable = busy || starting || Boolean(!group && bot?.waitingForTeammates);
  // an engine with a live session takes a message INTO the running turn;
  // for those the composer never locks — the server steers instead of 409.
  // A room steers through its busy speaker's engine, mirroring how the
  // server's queue-steer route resolves the running turn.
  const steerInstanceId = group
    ? members?.find((member) => member.id === groupBusyBotId)?.modelSelection.instanceId
    : bot?.modelSelection.instanceId;
  const canSteer =
    state.instances.find((i) => i.instanceId === steerInstanceId)?.capabilities?.queueing === true;
  // The conversation's own place, when pinned; the chip reads it next to the bot default.
  const composerTask = profile?.tasks?.find((task) => task.threadId === threadId);
  // the VISIBLE branch only — an approval left on a branch you edited away
  // from must not keep blocking the composer
  const approvalSource = group ? group.messages : bot ? visibleMessages(bot) : [];
  const approvals = pendingApprovals(approvalSource);
  const approval = approvals[0];
  // Two or more open edits of the approval's turn: the dock offers Apply all
  // in this turn and Skip all too (UI-14, SV-06).
  const approvalTurnEdits = approval ? openTurnEdits(approvalSource).get(approval.message.id) : undefined;
  const approvalBot = group
    ? members?.find((member) => member.id === approval?.message.from?.botId) ??
      members?.find((member) => member.id === groupBusyBotId)
    : bot;
  // An approval that arrives while nothing has focus takes it, so Enter and
  // Esc answer without reaching for the mouse (F3): on Allow once, or on
  // Deny for a command that cannot be undone or an ask with no Allow once,
  // so a stray Enter never runs one or grants anything lasting. Focus the reader put somewhere (the message box included) stays.
  const approvalRef = useRef<HTMLDivElement>(null);
  const approvalRequestId = approval?.requestId;
  const approvalDestructive = approval ? pendingIsDestructive(approval) : false;
  const approvalFocusDeny = approvalDestructive || approval?.allowOnce === false;
  useEffect(() => {
    if (!approvalRequestId) return;
    const active = document.activeElement;
    if (active && active !== document.body) return;
    approvalRef.current?.querySelector<HTMLButtonElement>(approvalFocusDeny ? "[data-approval-deny]" : "[data-approval-primary]:not(:disabled)")?.focus();
  }, [approvalRequestId, approvalFocusDeny]);
  // While a live tool ask waits, the message box stays live (F4): what you
  // type is a note, and sending it denies the ask with your words, so you
  // can tell the bot what to do instead. A lasting proposal (a routine, a
  // skill, a profile, a team setup) has no one to read a note: it keeps
  // the box locked until it is answered above.
  const noteApproval = approval && !isDurableApproval(approval) ? approval : undefined;
  const denyWithNote = () => {
    const note = text.trim();
    if (!noteApproval || !note) return;
    dispatch(approvalDecision(noteApproval, threadId, approvalBot, "deny", { note }));
    setText("");
  };
  const busyName = group
    ? (members?.find((b) => b.id === groupBusyBotId)?.name ??
      (groupWorking ? t("composer.busy.team") : t("composer.busy.aBot")))
    : (bot?.name ?? t("composer.busy.theBot"));
  // Per-thread draft: switching bots unmounts this component, so both the
  // text and its attachment chips have to outlive it (see lib/drafts).
  const draftId = group
    ? `group:${group.id}:${group.threadId}`
    : `bot:${bot?.id ?? ""}:${bot?.threadId ?? ""}`;
  const [text, setText, attachments, setAttachments] = useComposerDraft(
    draftId,
    !group && bot ? `bot:${bot.id}` : undefined,
  );
  const attachmentPending = useDraftAttachmentPending(draftId);
  const failedSends = useFailedComposerSends(draftId);
  // Goal mode is opt-in and one-shot so the next ordinary channel message
  // cannot accidentally start another multi-turn team run.
  const [channelMode, setChannelMode] = useComposerChannelMode(draftId);
  const editText = useCallback(
    (next: string) => {
      markDraftEdited(draftId);
      setText(next);
    },
    [draftId, setText],
  );
  const editAttachments = useCallback(
    (next: SetStateAction<Attachment[]>) => {
      markDraftEdited(draftId);
      setAttachments(next);
    },
    [draftId, setAttachments],
  );
  const restoreDraft = useCallback(
    (sent: ComposerDraftSnapshot) => {
      // Shared recovery reaches a newly mounted view after navigation and
      // falls back to a separate retry item when a newer draft already exists.
      if (recoverFailedComposerSend(sent) === "restored") {
        if (sent.reply) onRestoreReply?.(sent.reply, sent.threadId);
      }
    },
    [onRestoreReply],
  );
  const addAttachments = useCallback(
    (next: Attachment[]) => appendDraftAttachments(draftId, next),
    [draftId],
  );
  const removeAttachment = useCallback(
    (id: string) => {
      const removed = attachments.find((attachment) => attachment.id === id);
      if (removed?.kind === "image") releaseAttachmentImagePreview(removed);
      editAttachments((prev) => prev.filter((attachment) => attachment.id !== id));
    },
    [attachments, editAttachments],
  );
  const displayPasteInChatBox = useCallback(
    /** Moves one pasted attachment into the editable draft and restores focus. */
    function displayPasteInChatBox(attachment: PasteAttachment) {
      const nextText = appendPastedText(text, attachment.text);
      editText(nextText);
      editAttachments((prev) => prev.filter((a) => a.id !== attachment.id));
      setCaret(nextText.length);
      setDismissedAt(null);
      requestAnimationFrame(() => {
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(nextText.length, nextText.length);
      });
    },
    [text, editText, editAttachments],
  );
  const [recording, setRecording] = useState(false);
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [caret, setCaret] = useState(0);
  const [highlight, setHighlight] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null); // Esc'd this @
  const [dismissedSlashAt, setDismissedSlashAt] = useState<number | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const draftIdRef = useRef(draftId);
  draftIdRef.current = draftId;
  // the latest caret, readable from callbacks without re-creating them
  const caretRef = useRef(0);
  caretRef.current = caret;
  /** Returns keyboard focus to the draft, keeping the caret where it was. */
  const refocusInput = useCallback(() => {
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input || input.disabled || !composerShouldRefocus(document.activeElement, input)) return;
      const at = Math.min(caretRef.current, input.value.length);
      input.focus();
      input.setSelectionRange(at, at);
    });
  }, []);
  // The composer is keyed by thread, so mounting means a thread was just
  // opened: put the caret at the end of its draft so the person can type
  // without clicking the box first. Touch screens are skipped — focusing
  // there pops the on-screen keyboard over the conversation.
  useEffect(() => {
    if (window.matchMedia?.("(hover: none) and (pointer: coarse)").matches) return;
    const frame = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input || input.disabled || !composerTakesFocusOnOpen(document.activeElement, input)) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, []);
  // Choosing a message to reply to means typing the reply comes next, so the
  // caret follows the new target the same way it does when a thread opens.
  // A reply restored with the thread is the open effect's; the ref starts on
  // it so the two never both run.
  const replyToId = replyTo?.id ?? null;
  const focusedReplyRef = useRef(replyToId);
  useEffect(() => {
    const previous = focusedReplyRef.current;
    focusedReplyRef.current = replyToId;
    if (!replyTargetTakesFocus(previous, replyToId)) return;
    if (window.matchMedia?.("(hover: none) and (pointer: coarse)").matches) return;
    const frame = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input || input.disabled || !composerTakesFocusOnOpen(document.activeElement, input)) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [replyToId]);
  const mentionListRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const commandListRef = useRef<HTMLDivElement>(null);
  // what was typed before the mic went on — partials append after it
  const baseText = useRef("");

  // image paste is offered only when every bot that will actually answer
  // can open one. sendGroup routes to mentions, else the room default —
  // `members.some` would let a mixed room send <attached-image> to Grok.
  const botSupportsImages = (candidate?: Bot) =>
    Boolean(
      candidate &&
        state.instances.find((i) => i.instanceId === candidate.modelSelection.instanceId)?.capabilities?.images,
    );
  const imageTargetsSupport = (message: string, mode: "chat" | "goal") => {
    if (!group) return botSupportsImages(bot);
    if (mode === "goal") {
      return botSupportsImages(goalCoordinatorForComposer(message, members ?? [], group) ?? undefined);
    }
    const responders = roomRespondersForComposer(message, members ?? [], group);
    return responders.length > 0 && responders.every(botSupportsImages);
  };
  const typedGoalText = group && !group.dm ? goalTextFromComposer(text) : null;
  const effectiveText = typedGoalText ?? text;
  const effectiveChannelMode = typedGoalText !== null ? "goal" : channelMode;
  const engineSupportsImages = imageTargetsSupport(effectiveText, effectiveChannelMode);

  // ── Slash commands and @mentions ─────────────────────────────────────
  const slash = composerSlashTrigger(text, caret);
  const locale = activeLocale();
  // A 1:1 chat also lists the bot's enabled skills; a room's members each
  // have their own, so a room keeps to the built-in commands for now.
  const slashSkills = useSlashSkills(group ? undefined : bot?.id, Boolean(slash) && slash?.start !== dismissedSlashAt);
  const commandCandidates = useMemo(() => {
    if (!slash || slash.start === dismissedSlashAt) return [];
    const supportsAgents = (candidate?: Bot) =>
      Boolean(
        candidate &&
          state.instances.find(
            (instance) => instance.instanceId === candidate.modelSelection.instanceId,
          )?.capabilities?.agentsMcp,
      );
    const available: ComposerSlashCommand[] = [];
    if (group && !group.dm) available.push({
      kind: "command",
      id: "goal",
      label: "/goal",
      description: t("composer.command.goalDesc"),
    });
    if (
      skillAuthoringEnabled(state.config) &&
      (group ? (members ?? []).some(supportsAgents) : supportsAgents(bot))
    ) {
      available.push({
        kind: "command",
        id: "learn",
        label: "/learn",
        description: t("composer.command.learnDesc"),
      });
    }
    // Setup mode needs the agents tools (propose_profile and friends) and a
    // single bot: a room cannot set itself up.
    if (!group && supportsAgents(bot)) available.push({
      kind: "command",
      id: "setup",
      label: "/setup",
      description: t("composer.command.setupDesc"),
    });
    // Actions that run at once, for a 1:1 chat (C13)
    if (!group && bot) {
      available.push({ kind: "action", id: "new", label: "/new", aliases: ["clear"], description: t("composer.command.newDesc") });
      if (!busy) available.push({ kind: "action", id: "compact", label: "/compact", description: t("composer.command.compactDesc") });
      if (!remoteClient) available.push({ kind: "action", id: "model", label: "/model", description: t("composer.command.modelDesc") });
      if (stoppable && !locked) available.push({ kind: "action", id: "stop", label: "/stop", description: t("composer.command.stopDesc") });
    }
    available.push(...skillSlashCommands(slashSkills));
    return available.filter((command) => slashCommandMatches(command, slash.query));
  }, [slash, dismissedSlashAt, group, members, bot, state.config, state.instances, locale, slashSkills, busy, stoppable, locked, remoteClient]);
  const commandPickerOpen = commandCandidates.length > 0;

  // Tag another bot; the agent reaches it via ask_bot.
  const mention = mentionQueryAt(text, caret);
  const mentionQuery = mention && mention.start !== dismissedAt ? mention.query : null;
  const botChoices = useMemo<BotChoice[]>(() => {
    if (mentionQuery === null) return [];
    const pool: BotChoice[] = group
      ? [
          ...(!group.dm ? [{ kind: "bot" as const, id: "__everyone__", name: "everyone" }] : []),
          ...(members ?? []).map((member) => ({ kind: "bot" as const, id: member.id, name: member.name, bot: member })),
        ]
      : state.bots
          .filter((member) => member.id !== bot?.id && !member.hidden)
          .map((member) => ({ kind: "bot" as const, id: member.id, name: member.name, bot: member }));
    return mentionChoicesForQuery(pool, mentionQuery);
  }, [mentionQuery, state.bots, bot?.id, group, members]);
  // Files from the working folder (C14), grouped after the bots: picking
  // one attaches it, as the paperclip and a drop do.
  const workingFiles = useWorkingFiles(threadId, mentionQuery !== null && !locked ? fileQueryOf(mentionQuery) : null);
  const fileChoices = useMemo<FileChoice[]>(() => workingFiles.map((file) => ({
    kind: "file",
    id: `file:${file.path}`,
    name: file.path.slice(file.path.lastIndexOf("/") + 1),
    file,
  })), [workingFiles]);
  const candidates = useMemo<MentionChoice[]>(() => [...botChoices, ...fileChoices], [botChoices, fileChoices]);
  // @everyone reaches the room's visible bots. Hidden members stay out of
  // the count so the line matches who the server will actually answer.
  const mentionEveryoneCount = (members ?? []).filter((member) => !member.hidden).length;
  const mentionPickerOpen = candidates.length > 0;
  const commandMotion = useMenuMotion(commandPickerOpen);
  const mentionMotion = useMenuMotion(mentionPickerOpen);

  useEffect(
    () => setHighlight(0),
    [mention?.start, mention?.query, slash?.start, slash?.query],
  );

  // skills load after the menu opens, so the list can shrink under the
  // highlighted row
  useEffect(() => {
    if (!commandPickerOpen) return;
    setHighlight((current) => Math.min(current, commandCandidates.length - 1));
  }, [commandCandidates.length, commandPickerOpen]);

  useEffect(() => {
    if (!commandPickerOpen) return;
    commandListRef.current
      ?.querySelector<HTMLElement>(`[data-command-index="${highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [highlight, commandPickerOpen]);

  // files arrive after the list opens, and a later answer can be shorter
  useEffect(() => {
    if (!mentionPickerOpen) return;
    setHighlight((current) => Math.min(current, candidates.length - 1));
  }, [candidates.length, mentionPickerOpen]);

  useEffect(() => {
    if (!mentionPickerOpen) return;
    mentionListRef.current
      ?.querySelector<HTMLElement>(`[data-mention-index="${highlight}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [highlight, mentionPickerOpen]);

  const pickMention = (peer: MentionChoice | undefined) => {
    if (!mention || !peer) return;
    const after = text.slice(caret);
    if (peer.kind === "file") {
      // The typed "@query" was only the way to the file: it goes, and the
      // file becomes an attachment chip, the same one a drop makes.
      const next = `${text.slice(0, mention.start)}${after}`;
      editText(next);
      setCaret(mention.start);
      const { absolutePath, size } = peer.file;
      if (!attachments.some((attachment) => attachment.kind === "file" && attachment.path === absolutePath)) {
        addAttachments([fileAttachment(peer.name, absolutePath, size)]);
      }
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.setSelectionRange(mention.start, mention.start);
      });
      return;
    }
    const next = `${text.slice(0, mention.start)}@${peer.name} ${after}`;
    editText(next);
    const newCaret = mention.start + peer.name.length + 2;
    setCaret(newCaret);
    // picking completes this tag — close the popup so the next Enter sends
    setDismissedAt(mention.start);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(newCaret, newCaret);
    });
  };

  const pickCommand = (command: ComposerSlashCommand | undefined) => {
    if (!slash || !command) return;
    if (command.kind === "action") {
      // the typed "/…" was only the way to the action: it goes, the rest stays
      const rest = replaceComposerSlashTrigger(text, slash, "");
      editText(rest.text.trimStart());
      setCaret(0);
      setDismissedSlashAt(slash.start);
      runSlashAction(command.id);
      return;
    }
    const replacement = command.kind === "skill" ? `${command.label} `
      : command.id === "learn" ? "/learn " : command.id === "setup" ? "/setup " : "";
    const next = replaceComposerSlashTrigger(text, slash, replacement);
    editText(next.text);
    setCaret(next.caret);
    setDismissedSlashAt(slash.start);
    setChannelMode(command.kind === "command" && command.id === "goal" ? "goal" : "chat");
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(next.caret, next.caret);
    });
  };

  const runSlashAction = (id: ComposerSlashActionId) => {
    if (!bot) return;
    if (id === "new") dispatch({ type: "newTask", botId: bot.id });
    else if (id === "stop") interruptTurn();
    else if (id === "model") dispatch({ type: "togglePanel", open: true, tab: "details" });
    else {
      void request(botRoutes.compact, { params: { botId: bot.id }, body: { threadId } })
        .catch((cause) => dispatch({ type: "error", message: cause instanceof Error ? cause.message : String(cause) }));
    }
  };

  // Busy sends are owned by the harness immediately for both channels and
  // 1:1 chats. Keeping a channel follow-up in this component used to lose its
  // auto-send intent whenever navigation unmounted the composer.
  const pendingCount = (state.pendingQueued[threadId] ?? []).length;
  const queuedMessages = state.pendingQueued[threadId] ?? [];
  const canSteerQueued = composerCanSteerQueuedMessages(
    busy,
    locked,
    pendingCount,
    Boolean(approval),
  );
  const [steering, setSteering] = useState(false);
  // A Stop pressed while the turn is still starting has nothing to stop yet;
  // it is kept and sent the moment the turn runs (C4).
  const [stopWhenStarted, setStopWhenStarted] = useState(false);
  const interruptTurn = () => {
    if (starting) {
      setStopWhenStarted(true);
      return;
    }
    if (group) dispatch({ type: "interruptGroup", groupId: group.id, threadId });
    else if (bot) dispatch({ type: "interrupt", botId: bot.id, threadId });
  };
  useEffect(() => {
    if (!stopWhenStarted) return;
    if (busy && bot) {
      setStopWhenStarted(false);
      dispatch({ type: "interrupt", botId: bot.id, threadId });
    } else if (!starting) setStopWhenStarted(false);
  }, [stopWhenStarted, busy, starting, bot, dispatch, threadId]);
  const queueHeadId = queuedMessages[0]?.queueId;
  const steerQueued = () => {
    if (!queueHeadId) return;
    setSteering(true);
    const settle = () => setSteering(false);
    if (group && canSteer) {
      // A steer-capable room folds the queued head into the running turn
      // through the server; it never interrupts the turn to do it.
      dispatch({ type: "steerGroupQueued", groupId: group.id, threadId, queueId: queueHeadId, onError: settle, onSettled: settle });
    } else if (group) {
      // A room whose running engine cannot steer keeps the old behavior:
      // Steer ends the running turn so the next queued message starts.
      dispatch({ type: "interruptGroup", groupId: group.id, threadId, onError: settle });
    } else if (bot && canSteer) {
      // A steer-capable engine folds the queued words into the running turn
      // through the server; it never interrupts the turn to do it.
      dispatch({ type: "steerQueued", botId: bot.id, threadId, queueId: queueHeadId, onError: settle, onSettled: settle });
    } else if (bot) {
    // Unlike the general Stop control, Steer belongs to this exact queue.
    // Scoping prevents a 1:1 queue from interrupting the same bot in a room
    // (or a routine) whose work is unrelated to the words shown here.
      dispatch({ type: "interrupt", botId: bot.id, threadId, onError: settle });
    }
  };
  useEffect(() => setSteering(false), [threadId, queueHeadId]);
  // Edit pulls a queued message back into the composer. The server removes it
  // from the queue first; only a confirmed removal hands the words back, so a
  // message that already drained into a turn can never also be resent.
  const editQueued = (queueId: string) => {
    const queued = queuedMessages.find((item) => item.queueId === queueId);
    if (!queued) return;
    const targetDraftId = draftId;
    const onCancelled = () => {
      const cited = splitTranscriptCitations(queued.text);
      if (cited.display) prependComposerDraft(targetDraftId, cited.display);
      appendDraftAttachments(targetDraftId, cited.citations);
      if (targetDraftId !== draftIdRef.current) return;
      requestAnimationFrame(() => {
        const input = inputRef.current;
        if (!input) return;
        input.focus();
        input.setSelectionRange(cited.display.length, cited.display.length);
      });
    };
    if (group) dispatch({ type: "cancelGroupQueued", groupId: group.id, threadId, queueId, onCancelled });
    else if (bot) dispatch({ type: "cancelQueued", botId: bot.id, threadId, queueId, onCancelled });
  };
  // Double-Enter gesture: when a send lands as a queued chip on a busy
  // steer-capable thread (live steer lost its race, an attachment, an
  // older CLI), a second Enter within a short window pulls that queue into
  // the running turn. Plain sends never consult the window, so they keep
  // their normal latency.
  const steerAgainUntilRef = useRef(0);
  const prevPendingCountRef = useRef(pendingCount);
  useEffect(() => {
    const expiresAt = doubleEnterSteerWindowExpiresAt(
      prevPendingCountRef.current,
      pendingCount,
      busy,
      canSteer,
    );
    if (expiresAt !== null) steerAgainUntilRef.current = expiresAt;
    prevPendingCountRef.current = pendingCount;
  }, [pendingCount, busy, canSteer]);
  // Most engines acknowledge interruption quickly, but a lost response must
  // not leave a control claiming to steer forever. Queue drain or turn end
  // clears it immediately; twenty seconds is the final recovery floor.
  useEffect(() => {
    if (!busy || pendingCount === 0) {
      setSteering(false);
      return;
    }
    if (!steering) return;
    const timeout = window.setTimeout(() => setSteering(false), 20_000);
    return () => window.clearTimeout(timeout);
  }, [busy, pendingCount, steering]);
  const fileInput = useRef<HTMLInputElement>(null);
  const [attachmentNotice, setAttachmentNotice] = useState<string | null>(null);
  // Approval mode belongs to one bot; a room has several, each with its own.
  const modeBot = group ? undefined : bot;
  const approvalEngine = modeBot
    ? state.instances.find((instance) => instance.instanceId === modeBot.modelSelection.instanceId)
    : undefined;
  const uploadImage = useCallback(async (file: File): Promise<Attachment | null> => {
    const optimistic = optimisticImageAttachment(file);
    if (!optimistic) return null;
    appendDraftAttachments(draftId, [optimistic]);
    try {
      const completed = await imageAttachmentFromFile(file, optimistic);
      if (!completed) {
        replaceDraftAttachment(draftId, optimistic.id, null);
        releaseAttachmentImagePreview(optimistic);
        return null;
      }
      handoffAttachmentImagePreview(completed.path, completed.previewUrl);
      if (!replaceDraftAttachment(draftId, optimistic.id, completed)) {
        // The user removed the chip while its upload was completing.
        releaseAttachmentImagePreview(completed);
      }
      // The keyed draft already owns the completed attachment; returning it
      // would make intakeFiles append a duplicate chip.
      return null;
    } catch (error) {
      replaceDraftAttachment(draftId, optimistic.id, null);
      releaseAttachmentImagePreview(optimistic);
      throw error;
    }
  }, [draftId]);
  const pickFiles = async (picked: FileList | null) => {
    if (!picked?.length) return;
    changeDraftAttachmentPending(draftId, true);
    try {
      const { attachments: added, notice } = await intakeFiles(Array.from(picked), {
        allowImages: engineSupportsImages,
        getPath: pathForFile,
        uploadImage,
      });
      if (added.length) addAttachments(added);
      if (notice) setAttachmentNotice(notice);
    } finally {
      changeDraftAttachmentPending(draftId, false);
    }
    // the file dialog leaves focus on the paperclip button; typing should
    // continue in the draft without another click
    refocusInput();
  };
  const hasContent = Boolean(effectiveText.trim()) || attachments.length > 0;
  // K2: after a reply that ends on an offer, the offer as a request is a
  // ghost in the empty box (the placeholder): Tab or Right arrow puts it in
  // the box, typing anything hides it, nothing sends it. Worked out from the
  // reply on screen (lib/next-prompt.ts), so it costs no model call. 1:1
  // chats only: in a room the words would go to whoever answers next.
  // The reply, past the turn's receipts (its work digest, a compaction),
  // which are the last rows of an idle chat.
  const newestMessage = !group && bot ? lastNonReceipt(visibleMessages(bot)) : undefined;
  const nextPrompt = useMemo(() => nextPromptSuggestion(newestMessage), [newestMessage]);
  const ghost = nextPrompt && !text && attachments.length === 0 && !busy && !starting && !approval && !locked
    && !recording && !replyTo && !attachmentPending ? nextPrompt : null;
  const ghostHintId = useId();
  // In the send slot Stop is the accent button Send is; beside Send it is quiet.
  const stopButton = (slot: boolean) => (
    <button
      type="button"
      onClick={interruptTurn}
      aria-label={t("chat.stopTurn")}
      title={t("chat.stopHint")}
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-full",
        slot ? "bg-accent text-white hover:brightness-110" : "text-ink-secondary hover:bg-raised hover:text-ink",
      )}
    >
      <Square size={slot ? 12 : 14} className="fill-current" />
    </button>
  );
  const retryFailedSend = (failed: FailedComposerSend) => {
    const failedMode = failed.channelMode ?? "chat";
    if (failed.requestText.includes("<attached-image ") && !imageTargetsSupport(failed.requestText, failedMode)) {
      dispatch({ type: "error", message: t("composer.error.noImages") });
      return;
    }
    forgetFailedComposerSend(draftId, failed.id);
    const retry = {
      sendId: failed.sendId,
      text: failed.requestText,
      replyToId: failed.replyToId,
      threadId: failed.threadId,
      onError: () => {
        rememberFailedComposerSend(draftId, {
          sendId: failed.sendId,
          text: failed.text,
          requestText: failed.requestText,
          replyToId: failed.replyToId,
          threadId: failed.threadId,
          channelMode: failed.channelMode,
        });
      },
    };
    if (group) {
      dispatch({ type: "sendGroup", groupId: group.id, mode: failedMode, ...retry });
    } else if (bot) {
      dispatch({ type: "send", botId: bot.id, ...retry });
    }
  };
  const send = () => {
    if (locked || attachmentPending) return;
    if (
      attachments.some((attachment) => attachment.kind === "image") &&
      !imageTargetsSupport(effectiveText, effectiveChannelMode)
    ) {
      dispatch({ type: "error", message: t("composer.error.noImages") });
      return;
    }
    // named `body`, not `t` — that name belongs to the catalog lookup now
    // resolvable "#Title" runs leave as canonical links, so the thread id
    // stays machine-readable in the stored send and the model's context
    const composed = composeMessage(serializeThreadRefs(effectiveText, threads, currentBotId), attachments);
    if (!composed) return;
    const body = restoredRequestText(draftId) ?? composed;
    // The viewed Data result travels as its own field of the send, never in
    // the words: only for this bot's own thread, and never ahead of an
    // opening command the server parses first.
    const recipient = !group && bot ? { botId: bot.id, threadId } : undefined;
    // The Data result on screen, else the file open in Changes (UI-42): a
    // reference sent beside the words, never pasted into them.
    const dataContext = dataContextFor(body, state.computerOpen && state.panelTab === "computer" ? state.dataView : null, recipient)
      ?? codeViewFor(body, state.computerOpen && state.panelTab === "changes" ? state.codeView : null, recipient);
    const sentDraft: ComposerDraftSnapshot = {
      draftId,
      revision: draftRevision(draftId),
      sendId: restoredSendId(draftId) ?? crypto.randomUUID(),
      text,
      requestText: body,
      attachments: [...attachments],
      reply: replyTo ?? null,
      replyToId: replyTo?.id,
      threadId,
      channelMode: group ? effectiveChannelMode : undefined,
    };
    if (group) {
      dispatch({
        type: "sendGroup",
        groupId: group.id,
        text: body,
        sendId: sentDraft.sendId,
        replyToId: replyTo?.id,
        threadId,
        mode: effectiveChannelMode,
        onError: () => restoreDraft(sentDraft),
      });
      track("message_sent", { room: true, mode: effectiveChannelMode, queued: busy });
    } else if (bot) {
      dispatch({
        type: "send",
        botId: bot.id,
        text: body,
        sendId: sentDraft.sendId,
        replyToId: replyTo?.id,
        threadId,
        dataContext,
        onError: () => restoreDraft(sentDraft),
      });
      track("message_sent", { driver: bot.modelSelection?.instanceId, queued: busy && !canSteer });
    }
    setText("");
    setAttachments([]);
    onConsumeReply?.();
    if (group) setChannelMode("chat");
  };

  /**
   * Handles clipboard paste events in the composer textarea: converts pasted clipboard
   * images into uploaded attachments (if supported by the responder) and converts oversized
   * text into draft attachment chips.
   *
   * @param e - Clipboard event from the composer textarea.
   */
  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    // an image from the clipboard becomes an uploaded attachment —
    // but only for engines that can open one; a grok bot politely
    // refuses instead of receiving a path it cannot read
    const imageFiles = clipboardImageFiles(e.clipboardData);
    if (imageFiles.length > 0 || clipboardHasImages(e.clipboardData)) {
      e.preventDefault();
      if (!engineSupportsImages) {
        dispatch({
          type: "error",
          message: t("composer.error.noImages"),
        });
        return;
      }
      if (!imageFiles.length) {
        dispatch({ type: "error", message: t("composer.error.clipboardImage") });
        return;
      }
      if (imageFiles.length > 0) {
        changeDraftAttachmentPending(draftId, true);
        void (async () => {
          try {
            const results = await Promise.allSettled(imageFiles.map(uploadImage));
            for (const result of results) {
              if (result.status === "rejected") {
                dispatch({
                  type: "error",
                  message: result.reason instanceof Error ? result.reason.message : "image upload failed",
                });
              }
            }
          } finally {
            changeDraftAttachmentPending(draftId, false);
          }
        })();
        return;
      }
    }
    const pasted = e.clipboardData.getData("text/plain");
    // a pasted thread reference — canonical link, its markdown shape, or a
    // raw UUID — becomes the token the composer holds when it names a
    // thread the person can see; anything else stays ordinary text
    const reference = threadTokenFromPaste(pasted, threads, currentBotId);
    if (reference) {
      e.preventDefault();
      const start = e.currentTarget.selectionStart ?? text.length;
      const end = e.currentTarget.selectionEnd ?? start;
      // "#Title" only links at a word boundary, so keep the token clear of
      // the words it may land between
      const { lead, trail } = threadTokenSpacing(text, start, end);
      const token = lead + reference.token + trail;
      editText(text.slice(0, start) + token + text.slice(end));
      const at = start + token.length;
      setCaret(at);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.setSelectionRange(at, at);
      });
      return;
    }
    // a wall of text becomes a chip instead of burying the input
    if (!isLongPaste(pasted)) return;
    e.preventDefault();
    // Preserve native paste replacement semantics: if text was
    // selected, the attachment replaces that selection.
    const start = e.currentTarget.selectionStart;
    const end = e.currentTarget.selectionEnd;
    if (start !== end) {
      editText(`${text.slice(0, start)}${text.slice(end)}`);
      setCaret(start);
    }
    editAttachments((prev) => [...prev, pasteAttachment(pasted)]);
  };

  // native dictation: partials stream into the input while the Swift
  // helper runs; the final transcript stays in the box, ready to edit/send
  useEffect(() => {
    if (!recording) return;
    const bridge = window.ogb;
    if (!bridge) {
      setRecording(false);
      return;
    }
    setSpeechError(null);
    const offTranscript = bridge.onSpeechTranscript((line) => {
      if (typeof line.text === "string") {
        const base = baseText.current;
        editText(base ? `${base} ${line.text}` : line.text);
      }
    });
    const offEnd = bridge.onSpeechEnd(({ code, reason }) => {
      setRecording(false);
      if (code === 2) {
        setSpeechError(t("composer.dictation.macOnly"));
      } else if (code === 1) {
        setSpeechError(t(
          reason === "dictation-disabled"
            ? "composer.dictation.disabled"
            : reason === "speech-not-authorized"
              ? "composer.dictation.permission"
              : "composer.dictation.failed",
        ));
      }
    });
    void bridge.speechStart();
    return () => {
      offTranscript();
      offEnd();
      void bridge.speechStop();
    };
  }, [recording, editText]);

  const toggleMic = () => {
    if (!capabilities.dictation.available || !window.ogb) {
      setSpeechError(t("composer.dictation.unavailable"));
      return;
    }
    baseText.current = text.trim();
    if (recording) {
      setRecording(false);
      return;
    }
    // UI-53: the microphone is asked for here, the first time it is needed,
    // not during onboarding. macOS asks once; a choice already made answers
    // at once, and a refusal ends the helper with its own message.
    const bridge = window.ogb;
    void (async () => {
      const status = await bridge.permStatus?.().catch(() => null);
      if (status?.mic === "not-determined") await bridge.permRequestMic?.().catch(() => false);
      setRecording(true);
    })();
  };

  return (
    <div className="pointer-events-none relative px-5 pb-3">
      {/* No fill or hairline on this wrapper — those were the black frame
          in the pill's top corners. The dock overlays the transcript. */}
      {speechError && (
        <div className="pointer-events-auto mb-2 w-full rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12px] text-warning">
          {speechError}
        </div>
      )}
      <div className="pointer-events-auto relative w-full">
        {failedSends.map((failed) => (
          <div
            key={failed.id}
            className="mb-2 flex items-center gap-2 rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-[12.5px] text-danger"
          >
            <span className="min-w-0 flex-1 truncate">
              {t("composer.failed.notSent", {
                text: failed.text.trim() || t("composer.failed.attachment"),
              })}
            </span>
            <button
              type="button"
              onClick={() => retryFailedSend(failed)}
              className="shrink-0 rounded px-2 py-1 font-medium hover:bg-danger/10"
            >
              {t("chat.retry")}
            </button>
            <button
              type="button"
              onClick={() => forgetFailedComposerSend(draftId, failed.id)}
              aria-label={t("composer.failed.dismissAria")}
              title={t("composer.failed.dismiss")}
              className="flex size-5 shrink-0 items-center justify-center rounded hover:bg-danger/10"
            >
              <X size={13} strokeWidth={2.5} />
            </button>
          </div>
        ))}
        {commandMotion.shown && (
          <div
            ref={commandListRef}
            role="listbox"
            aria-label={t("composer.commands.aria")}
            className={cn("absolute bottom-full left-2 z-20 mb-2 max-h-80 w-80 max-w-[calc(100%-1rem)] overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-hairline/40 bg-raised shadow-lg", commandMotion.className)} {...commandMotion.exitProps}
          >
            <div className="border-b border-hairline/20 px-3 py-2 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-secondary">
              {t("composer.commands.title")}
            </div>
            {commandCandidates.map((command, index) => (
              <button
                key={`${command.kind}:${command.id}`}
                data-command-index={index}
                type="button"
                role="option"
                aria-selected={index === highlight}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pickCommand(command)}
                onMouseEnter={() => setHighlight(index)}
                className={cn(
                  "flex w-full items-center gap-3 px-3 py-2.5 text-left",
                  index === highlight ? "bg-raised-hover" : "",
                )}
              >
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent/10 text-accent">
                  {command.kind === "skill" ? (
                    <Sparkles size={15} aria-hidden="true" />
                  ) : command.kind === "action" ? (
                    <Zap size={15} aria-hidden="true" />
                  ) : command.id === "goal" ? (
                    <Target size={15} aria-hidden="true" />
                  ) : (
                    <BookOpen size={15} aria-hidden="true" />
                  )}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-[14px] font-medium text-accent">{command.label}</span>
                    {command.kind === "skill" && (
                      <span className="shrink-0 rounded-full bg-accent/10 px-1.5 text-[11px] font-medium leading-4 text-accent">{t("composer.command.skillTag")}</span>
                    )}
                  </span>
                  <span className="block truncate text-xs text-ink-secondary">
                    {command.description}
                  </span>
                </span>
              </button>
            ))}
          </div>
        )}
        {mentionMotion.shown && (
          <div
            ref={mentionListRef}
            role="listbox"
            aria-label={t("composer.mention.aria")}
            className={cn("absolute bottom-full start-2 z-20 mb-2 max-h-72 w-72 overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl border border-hairline/40 bg-raised shadow-lg", mentionMotion.className)} {...mentionMotion.exitProps}
          >
            {botChoices.length > 0 && (
              <div role="group" aria-labelledby={`${listId}-bots`}>
                <div id={`${listId}-bots`} className={mentionGroupHeading}>{t("composer.mention.bots")}</div>
                {botChoices.map((peer, i) => {
                  const description = mentionRowDescription(peer.bot
                    ? { kind: "bot", title: peer.bot.title }
                    : { kind: "everyone", count: mentionEveryoneCount });
                  return (
                    <ComposerMenuRow
                      key={peer.id}
                      id={`composer-mention-${peer.id}`}
                      data-mention-index={i}
                      role="option"
                      aria-selected={i === highlight}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => pickMention(peer)}
                      onMouseEnter={() => setHighlight(i)}
                      selected={i === highlight}
                      icon={peer.bot ? (
                        <BotAvatar
                          bot={peer.bot}
                          state={normalizeState(peer.bot.mascotExpression) ?? "happy"}
                          size={24}
                        />
                      ) : (
                        <span className="flex size-6 items-center justify-center rounded-full bg-raised text-ink-secondary">
                          <Users size={14} aria-hidden="true" />
                        </span>
                      )}
                      name={peer.name}
                      description={description || undefined}
                      kind={peer.bot ? t("composer.mention.agent") : t("composer.mention.channel")}
                    />
                  );
                })}
              </div>
            )}
            {fileChoices.length > 0 && (
              <div role="group" aria-labelledby={`${listId}-files`} className={cn(botChoices.length > 0 && "border-t border-hairline/20")}>
                <div id={`${listId}-files`} className={mentionGroupHeading}>{t("composer.mention.files")}</div>
                {fileChoices.map((choice, fileIndex) => {
                  const i = botChoices.length + fileIndex;
                  const folder = fileFolder(choice.file.path);
                  return (
                    <ComposerMenuRow
                      key={choice.id}
                      data-mention-index={i}
                      role="option"
                      aria-selected={i === highlight}
                      title={choice.file.path}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => pickMention(choice)}
                      onMouseEnter={() => setHighlight(i)}
                      selected={i === highlight}
                      icon={(
                        <span className="flex size-6 items-center justify-center rounded-md bg-raised text-ink-secondary">
                          <FileText size={14} aria-hidden="true" />
                        </span>
                      )}
                      name={choice.name}
                      description={folder || undefined}
                      kind={t("composer.mention.file")}
                    />
                  );
                })}
              </div>
            )}
          </div>
        )}
        {/* An approval takes over the composer: you answer it before you
            can type again, so a waiting bot is impossible to miss. */}
        {approval && (
          <div
            ref={approvalRef}
            className={cn("mb-2 overflow-hidden rounded-2xl border bg-card", approvalDestructive ? "border-warning/60" : "border-accent/40")}
            onKeyDown={(event) => {
              // Esc anywhere in the approval denies it (Cancel for a proposal)
              if (event.key !== "Escape" || event.defaultPrevented) return;
              event.preventDefault();
              dispatch(approvalDecision(approval, threadId, approvalBot, "deny"));
            }}
          >
            {/* locale: the panel is memoized and its other props do not
                change with the language — see MessagesList in ChatView */}
            <PendingApprovalPanel
              pending={approval}
              count={approvals.length}
              index={0}
              locale={activeLocale()}
            />
            <PendingApprovalActions
              pending={approval}
              threadId={threadId}
              bot={approvalBot}
              onCancelTurn={interruptTurn}
              turnEdits={approvalTurnEdits}
            />
          </div>
        )}
        <QueuedComposerMessages
          items={queuedMessages}
          onSteer={canSteerQueued ? steerQueued : undefined}
          steerInterrupts={!canSteer}
          steerMode={group ? "next" : "all"}
          steering={steering}
          onCancel={(queueId) => {
            if (group) dispatch({ type: "cancelGroupQueued", groupId: group.id, threadId, queueId });
            else if (bot) dispatch({ type: "cancelQueued", botId: bot.id, threadId, queueId });
          }}
          onEdit={locked ? undefined : editQueued}
        />
        <div className="relative">
          {/* App-ground from the pill midline down, full-bleed. Bubbles may
              tuck into the top half of the radius; they must not show below
              center. End at the dock's pb-3 padding: a viewport-height
              backdrop extends the document and lets focus scroll the header
              away. Only the decoration is bounded; upward menus stay free. */}
          <div
            aria-hidden
            data-composer-backdrop
            className="pointer-events-none absolute -left-5 -right-5 -bottom-3 top-1/2 bg-app"
          />
        {/* The editor has a full row of its own, above a footer with the
            chips and the actions, at every width. Sharing one row with the
            chips squeezed the text into whatever the chips left over: a
            narrow column on a wide window, one letter per line in a narrow
            one. */}
        <div data-tour="composer" className="relative z-[1] rounded-3xl bg-composer px-2 py-1.5 ring-1 ring-composer-ring">
        {replyTo && <ComposerReplyStrip message={replyTo} fallbackName={bot?.name} onClear={onClearReply} />}
        {modeBot && approvalEngine && !remoteClient && (
          <ApprovalLevelNotice threadId={modeBot.threadId} busy={Boolean(modeBot.busy)} savedMode={approvalModeFor(modeBot)} />
        )}
          <ComposerAttachments
            items={attachments}
            onAdd={addAttachments}
            onRemove={removeAttachment}
            onChangeCitation={(citation: CitationAttachment) => editAttachments((current) => current.map((attachment) => attachment.id === citation.id ? citation : attachment))}
            onDisplayInChatBox={displayPasteInChatBox}
            allowImages={engineSupportsImages}
            notice={attachmentNotice}
            onNotice={setAttachmentNotice}
            onPendingChange={(pending) => changeDraftAttachmentPending(draftId, pending)}
            uploadImage={uploadImage}
          />
        <div data-composer-row className="relative flex flex-col gap-1">
          {/* The ghost's key, at the end of its line; the full hint is the
              box's description for screen readers. */}
          {ghost && (
            <>
              <kbd aria-hidden="true" className="pointer-events-none absolute end-1 top-1.5 rounded-md border border-hairline/40 px-1.5 font-sans text-[11px] leading-5 text-ink-secondary">
                {t("composer.suggestion.key")}
              </kbd>
              <span id={ghostHintId} className="sr-only">{t("composer.suggestion.hint")}</span>
            </>
          )}
          <input
            ref={fileInput}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => {
              void pickFiles(e.target.files);
              // same file twice in a row still fires onChange
              e.target.value = "";
            }}
          />
          <MentionTextarea
          wrapperClassName="w-full"
          {...{ [MESSAGE_BOX_ATTRIBUTE]: "" }}
          inputRef={inputRef}
          peers={group ? members ?? [] : state.bots.filter((member) => member.id !== bot?.id)}
          everyone={Boolean(group && !group.dm)}
          // the message is composed in the writer's language, not the UI's
          dir="auto"
          rows={1}
          value={text}
          onChange={(e) => {
            editText(e.target.value);
            setCaret(e.target.selectionStart ?? e.target.value.length);
            setDismissedAt(null);
            setDismissedSlashAt(null);
          }}
          onPaste={handlePaste}
          onKeyUp={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onClick={(e) => setCaret((e.target as HTMLTextAreaElement).selectionStart ?? 0)}
          onKeyDown={(e) => {
            // an input method's keys pick its own candidates: its confirming
            // Enter must not pick a mention or command, nor its arrows move them
            if (imeComposing(e.nativeEvent)) return;
            if (commandPickerOpen) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const delta = e.key === "ArrowDown" ? 1 : -1;
                setHighlight((current) =>
                  (current + delta + commandCandidates.length) % commandCandidates.length,
                );
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                pickCommand(commandCandidates[highlight]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissedSlashAt(slash?.start ?? null);
                return;
              }
            }
            if (mentionPickerOpen) {
              if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const delta = e.key === "ArrowDown" ? 1 : -1;
                setHighlight((h) => (h + delta + candidates.length) % candidates.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                pickMention(candidates[highlight]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                setDismissedAt(mention?.start ?? null);
                return;
              }
            }
            // Escape drops the reply target, the strip's x from the keyboard
            if (onClearReply && escapeCancelsReply(e.nativeEvent, { replying: Boolean(replyTo), recording })) {
              e.preventDefault();
              onClearReply();
              return;
            }
            // Tab or Right arrow takes the suggested next prompt (K2) into
            // the box; only while it shows, so Tab moves focus otherwise
            if (ghost && (e.key === "Tab" || e.key === "ArrowRight") && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
              e.preventDefault();
              takeSuggestion(draftId, ghost);
              setCaret(ghost.text.length);
              return;
            }
            // an empty composer + ArrowUp = edit your last message (like a chat app)
            if (e.key === "ArrowUp" && !hasContent && onEditLast) {
              e.preventDefault();
              onEditLast();
              return;
            }
            // the chosen send key sends; any other Enter is a new line
            if (sendsMessage(e.nativeEvent, sendKey) && noteApproval) {
              // with an ask waiting, the words deny it as the reason (F4);
              // an empty box sends nothing, never an answer
              e.preventDefault();
              denyWithNote();
              return;
            }
            if (e.key === "Escape" && noteApproval && !recording && !e.defaultPrevented) {
              // Esc answers the waiting ask before it would stop the turn
              e.preventDefault();
              dispatch(approvalDecision(noteApproval, threadId, approvalBot, "deny"));
              return;
            }
            if (sendsMessage(e.nativeEvent, sendKey)) {
              e.preventDefault();
              // The second Enter of the gesture: the chip above is waiting,
              // the composer is empty, and the window is open — steer the
              // queue into the running turn instead of waiting it out.
              if (
                canSteer &&
                doubleEnterSteersQueue(steerAgainUntilRef.current, Date.now(), pendingCount, hasContent)
              ) {
                steerAgainUntilRef.current = 0;
                steerQueued();
                return;
              }
              send();
            }
            if (e.key === "Escape" && recording) {
              setRecording(false);
              return;
            }
            // Esc stops a running turn, once the box's own uses of Esc above
            // (pickers, reply target, dictation) have had their turn. The
            // draft stays. Claimed, so a window-level Esc does not also act.
            if (e.key === "Escape" && stoppable && !locked && !e.defaultPrevented) {
              e.preventDefault();
              interruptTurn();
            }
          }}
          // an upload in flight must not disable the box: a disabled element
          // drops keyboard focus and never gets it back, so the writer had to
          // click the input again after every pasted image (#1014). send()
          // already refuses while an attachment is pending.
          disabled={(Boolean(approval) && !noteApproval) || locked}
          aria-busy={bot?.awaitingThreadSnapshot || undefined}
          aria-describedby={ghost ? ghostHintId : undefined}
          placeholder={
            ghost
              ? ghost.label
              : setupLocked
              ? t("composer.placeholder.locked")
              : noteApproval
              ? t("composer.placeholder.approvalNote")
              : approval
              ? t("composer.placeholder.approval")
              : attachmentPending
              ? t("composer.placeholder.attaching")
              : recording
              ? t("composer.placeholder.listening")
              : replyTo && !busy
              ? t("composer.placeholder.reply")
              : busy && canSteer
                ? pendingCount > 0
                  ? t("composer.placeholder.steerQueued", { name: busyName, key: sendLabel })
                  : t("composer.placeholder.steer", { name: busyName, key: sendLabel })
              : busy
                ? group
                  ? t("composer.placeholder.queueGroup", { name: busyName, key: sendLabel })
                  : t("composer.placeholder.queue", { name: busyName })
                : group
                  ? channelMode === "goal"
                    ? t("composer.placeholder.goal", { name: group.name })
                    : t("composer.placeholder.group", {
                        name: group.name,
                        hint: groupComposerHint(group, members ?? [], { jevOn: jevRoomRoutingOn(state.config) }),
                      })
                  : t("composer.placeholder.bot", { name: bot?.name ?? "" })
          }
          // the placeholder stays short; what Enter does now is the tooltip (C6)
          title={busy && !approval && !locked
            ? canSteer
              ? pendingCount > 0
                ? t("composer.busyHint.steerQueued", { name: busyName, key: sendLabel })
                : t("composer.busyHint.steer", { name: busyName, key: sendLabel })
              : group
                ? t("composer.busyHint.queueGroup", { name: busyName, key: sendLabel })
                : t("composer.busyHint.queue", { name: busyName })
            : undefined}
          aria-label={t("composer.placeholder.bot", { name: group ? group.name : (bot?.name ?? "") })}
            className={cn("block max-h-[max(9rem,40vh)] min-h-6 w-full resize-none overflow-y-auto bg-transparent px-1 py-1 text-[15px] leading-6 placeholder:text-ink-secondary focus:outline-none", ghost && "pe-12")}
          />
          <div data-composer-footer className="flex items-end gap-1">
          {!locked && (
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                aria-label={t("composer.attach")}
                title={t("composer.attach")}
                className="flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary hover:bg-control hover:text-ink"
              >
                <Paperclip size={17} />
              </button>
              {group && !group.dm && (
                <button
                  type="button"
                  aria-pressed={effectiveChannelMode === "goal"}
                  aria-label={t("composer.goal.aria")}
                  title={t("composer.goal.title")}
                  onClick={() => {
                    markDraftEdited(draftId);
                    if (typedGoalText !== null) {
                      const nextCaret = Math.max(0, caret - (text.length - typedGoalText.length));
                      editText(typedGoalText);
                      setCaret(nextCaret);
                      setChannelMode("chat");
                      requestAnimationFrame(() => {
                        inputRef.current?.focus();
                        inputRef.current?.setSelectionRange(nextCaret, nextCaret);
                      });
                      return;
                    }
                    setChannelMode((current) => current === "goal" ? "chat" : "goal");
                  }}
                  className={cn(
                    "flex h-8 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-[13px] transition-colors",
                    effectiveChannelMode === "goal"
                      ? "border-accent/35 bg-accent/10 text-accent"
                      : "border-hairline/20 bg-transparent text-ink-secondary hover:bg-raised hover:text-ink",
                  )}
                >
                  <Target size={14} aria-hidden="true" />
                  {effectiveChannelMode === "goal" ? "/goal" : t("composer.goal.chip")}
                </button>
              )}
              {/* Model and context sit with the mode, by the message box
                  (UI-12). A room's members each run their own model. The
                  pair is one stop of the guided tour (UI-53). */}
              {modeBot && (
                <span data-tour="mode-model" className="inline-flex items-center gap-1 rounded-full">
                  <ThreadModeControl bot={modeBot} />
                  {!remoteClient && <ModelPicker key={modeBot.threadId} bot={modeBot} threadId={modeBot.threadId} menuDirection="up" />}
                </span>
              )}
              {modeBot && <ChatUsageEntry bot={modeBot} instances={state.instances} compact onOpenDetails={() => dispatch({ type: "togglePanel", open: true, tab: "details" })} />}
              {/* A room's own level (SV-08): one chip for every member. */}
              {group && !group.dm && <RoomApprovalControl group={group} />}
              {modeBot && !remoteClient && advanced && (
                <PlaceChip
                  bot={modeBot}
                  task={composerTask}
                  live={Boolean(modeBot.busy)}
                  disabled={Boolean(modeBot.busy)}
                  onPin={(surface) => dispatch({ type: "updateTask", botId: modeBot.id, threadId: modeBot.threadId, patch: { surface } })}
                />
              )}
            </div>
          )}
          <div data-composer-actions className="ms-auto flex items-center gap-1">
          {/* Stop stays a stop. Stop-then-steer is named beside the queued
              message above, where its effect is visible before activation.
              With text in the box Send keeps the slot and Stop sits just
              before it, quiet; otherwise Stop is the slot (below). */}
          {stoppable && !locked && hasContent && stopButton(false)}
        {!locked && !busy && !starting && !hasContent && capabilities.dictation.available && (
          <button
            onClick={toggleMic}
            aria-label={recording ? t("composer.dictation.stop") : t("composer.dictation.start")}
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full",
              recording
                ? "animate-pulse bg-danger/20 text-danger"
                : "text-ink-secondary hover:bg-raised hover:text-ink",
            )}
            title={recording ? t("composer.dictation.stopHint") : t("composer.dictation.hint")}
          >
            <Mic size={18} />
          </button>
        )}
        {/* Calling the bot lives here, beside dictation, rather than in the
            chat header: it is another way to talk to it. Rooms keep their
            group call button in the room header. Like dictation it makes way
            for Send once there is something to send. */}
        {bot && !group && !hasContent && <CallButton bot={bot} placement="composer" />}
        {hasContent && !locked && (
          <button
            onClick={noteApproval ? denyWithNote : send}
            disabled={attachmentPending}
            aria-label={
              noteApproval
                ? t("composer.send.denyWithNote")
                : busy && canSteer
                  ? t("composer.send.steer")
                  : busy
                    ? t("composer.send.queue")
                    : t("composer.send.message")
            }
            title={
              noteApproval
                ? t("composer.send.denyWithNote")
                : busy && canSteer
                  ? t("composer.send.steer")
                  : busy
                    ? t("composer.send.queueHint")
                    : `${t("chat.send")} (${sendLabel})`
            }
            className={cn(
              "flex size-8 shrink-0 items-center justify-center rounded-full text-white",
              busy && !canSteer
                  ? "bg-raised text-ink-secondary hover:bg-raised-hover"
                  : "bg-accent hover:brightness-110",
            )}
          >
            {busy && !canSteer ? <Clock size={15} /> : <ArrowUp size={17} />}
          </button>
          )}
          {stoppable && !locked && !hasContent && stopButton(true)}
          </div>
          </div>
        </div>
        </div>
        </div>
      </div>
      <div className="pointer-events-auto">
      </div>
    </div>
  );
}
