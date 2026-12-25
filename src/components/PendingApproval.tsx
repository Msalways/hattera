// Pending approval, ported from the upstream pattern: an approval does
// not sit in the transcript waiting to be noticed — it takes over the
// composer. The prompt is disabled, a strip above it says exactly what
// is being asked, and the send row is replaced by the decisions.
//
// Faithful details worth keeping: one at a time with an "n of N" counter,
// the detail printed raw in a monospace block that is NEVER truncated
// (it scrolls instead), and the buttons ordered least-destructive-last so
// the primary action sits under your thumb.
import { memo } from "react";
import { type Action, type Bot, type Message } from "@/state/store";
import { cn } from "@/lib/cn";
import { t, tFromServer } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { SkillRequestPreview } from "@/components/SkillRequestPreview";
import { toolLabel } from "./ApprovalCard";
import { CopyButton, CopyableValue } from "./CopyableValue";
import { truncatePathMiddle } from "@/lib/display-format";
import { outboundSummary } from "@/lib/approval-summary";
import { THIS_ACTION, type LastingAllow } from "../../shared/lasting-allow";
import { coversText, lastsText } from "@/lib/reach";
import { reviewedSkillSha256 } from "../../shared/skill-request";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { useStoreActions } from "@/state/app-store";
import { leadReviewLine } from "@/lib/lead-review-line";
import { isDestructiveApproval, isShellTool } from "@/lib/approval-risk";
import { TriangleAlert } from "lucide-react";
import type { TurnEdits } from "@/lib/turn-edits";

interface ApprovalLabels {
  [tool: string]: LocaleKey;
}

export interface Pending {
  message: Message;
  requestId: string;
  tool: string;
  /** the narrow grant "always allow" writes, computed server-side */
  allowKey?: string;
  /** False when the engine offers no one-time yes: Allow once is not on offer. */
  allowOnce?: false;
  lastingHeldBy?: "agent" | "hattera";
  allowSession?: boolean;
  /** The lasting yeses the engine names, each its own choice. */
  lastingAllows?: LastingAllow[];
  commandAllowlist?: { command: string; cwd: string; providerInstanceId: string };
  /** The command is shown whole, but saving it would change nothing. */
  commandAlwaysAsks?: true;
  detail: string;
  held?: string;
  heldCode?: string;
}

/** The persisted payload is the authoritative marker. Tool names are
 * provider-authored display strings and can collide with ours. */
export function isRoutineApproval(pending: Pending): boolean {
  return Boolean(pending.message.card?.routineRequest);
}

export function isSkillApproval(pending: Pending): boolean {
  return Boolean(pending.message.card?.skillRequest);
}

export function isProfileApproval(pending: Pending): boolean {
  return Boolean(pending.message.card?.profileRequest);
}

/** Open approvals on a thread, oldest first — answered/dismissed drop out. */
export function pendingApprovals(messages: Message[]): Pending[] {
  return messages
    // An expired proposal is terminal: it must not take over the composer
    // or offer its decision buttons anywhere.
    .filter((m) => m.kind === "options" && m.card?.requestId && m.card.tool && !m.card.answered && !m.card.dismissed && !m.card.expired)
    .map((m) => ({
      message: m,
      requestId: m.card!.requestId!,
      tool: m.card!.tool!,
      allowKey: m.card!.allowKey,
      allowOnce: m.card!.allowOnce,
      lastingHeldBy: m.card!.lastingHeldBy,
      allowSession: m.card!.allowSession,
      lastingAllows: m.card!.lastingAllows,
      commandAllowlist: m.card!.commandAllowlist,
      commandAlwaysAsks: m.card!.commandAlwaysAsks,
      detail: m.card!.subtitle,
      held: m.card!.held,
      heldCode: m.card!.heldCode,
    }));
}

/** Whether the pending ask is a command that cannot be undone (F5). */
export function pendingIsDestructive(pending: Pending): boolean {
  return isDestructiveApproval(pending.tool, pending.commandAllowlist?.command ?? pending.detail);
}

/** Routine cards can carry every instruction the user asked for (up to
 * 20,000 characters). Calls should announce the concise, visible title and
 * let the user review those details on screen instead of reading them all. */
export function spokenApprovalPrompt(pending: Pending, requester: string): string {
  if (pending.message.card?.teamSetupRequest) return `${requester}: ${pending.message.card.title} Review the details and choose ${pending.message.card.options[0]} or ${pending.message.card.options[1] ?? "Cancel"}.`;
  const isRoutineRequest = isRoutineApproval(pending);
  const isSkillRequest = isSkillApproval(pending);
  const isProfileRequest = isProfileApproval(pending);
  if (isSkillRequest) {
    const updating = pending.message.card?.skillRequest?.action === "update";
    const title = pending.message.card?.title.trim() || t(
      updating ? "approval.voice.defaultUpdateSkill" : "approval.voice.defaultEnableSkill",
    );
    return t("approval.voice.skill", {
      requester,
      title: `${title}${/[.!?]$/.test(title) ? "" : "."}`,
      action: t(updating ? "approval.voice.actionUpdate" : "approval.voice.actionEnable"),
    });
  }
  if (isProfileRequest) {
    // pending.detail is the full subtitle — the whole diff for a soul
    // change. Speak the card's concise title instead, the same way the
    // routine/skill branches do, and let the user read the diff on screen.
    const title = pending.message.card?.title.trim() || t("approval.voice.defaultUpdateProfile");
    return t("approval.voice.profile", { requester, title });
  }
  if (!isRoutineRequest) {
    // pending.tool can be an ACP toolCall kind rather than a tool name —
    // speak the same verb phrase the card header shows, so voice never
    // reads "wants to other".
    if (pending.allowOnce === false) return t("approval.voice.notOnce", { requester, tool: toolLabel(pending.tool), detail: pending.detail });
    return t("approval.voice.command", { requester, tool: toolLabel(pending.tool), detail: pending.detail });
  }
  const title = pending.message.card?.title.trim() || t("approval.voice.defaultConfirmRoutine");
  return t("approval.voice.routine", {
    requester,
    title: `${title}${/[.!?]$/.test(title) ? "" : "."}`,
  });
}

function label(pending: Pending): string {
  if (pending.message.card?.teamSetupRequest) return pending.message.card.title;
  if (isSkillApproval(pending)) {
    return pending.message.card?.skillRequest?.action === "update"
      ? t("approval.label.updateSkill")
      : t("approval.label.enableSkill");
  }
  if (isProfileApproval(pending)) {
    return t("approval.label.confirmProfileChange");
  }
  if (isRoutineApproval(pending)) {
    return pending.message.card?.routineRequest?.operation.action === "create"
      ? t("approval.label.confirmRoutine")
      : t("approval.label.confirmRoutineChange");
  }
  const nice: ApprovalLabels = {
    Bash: "approval.label.commandRequested",
    shell: "approval.label.commandRequested",
    Read: "approval.label.fileReadRequested",
    Write: "approval.label.fileChangeRequested",
    Edit: "approval.label.fileChangeRequested",
    edit: "approval.label.fileChangeRequested",
  };
  const key = nice[pending.tool];
  return key ? t(key) : t("approval.label.requested");
}

export const PendingApprovalPanel = memo(function PendingApprovalPanel({
  pending,
  count,
  index,
}: {
  pending: Pending;
  count: number;
  index: number;
  /** The active locale. Not read here: it is the memo key, the same way the
   * transcript takes one. Every line in this panel comes from the catalog,
   * and nothing else about a pending approval changes with the language. */
  locale?: string;
}) {
  const heldNote = tFromServer(pending.heldCode, pending.held);
  const leadLine = leadReviewLine(pending.message.card?.leadReview);
  // A held outbound action names where it sends and what, not its slug.
  const outbound = pending.message.card ? outboundSummary(pending.message.card) : undefined;
  const destructive = pendingIsDestructive(pending);
  return (
    <div
      role="region"
      aria-label={
        isSkillApproval(pending)
          ? t("approval.aria.pendingSkill")
          : isRoutineApproval(pending)
            ? t("approval.aria.pendingRoutine")
            : isProfileApproval(pending)
              ? t("approval.aria.pendingProfile")
              : t("approval.aria.pending")
      }
      data-destructive={destructive || undefined}
      className={cn("rounded-t-2xl border-b px-4 py-3", destructive ? "border-warning/40 bg-warning/10" : "border-hairline/50 bg-control/40")}
    >
      <div className="flex flex-wrap items-center gap-2" aria-live="polite">
        <span className="text-[11px] uppercase tracking-[0.18em] text-ink-secondary">
          {t("approval.pending")}
        </span>
        {count > 1 && (
          <span className="rounded-full bg-control px-1.5 py-0.5 text-[11px] tabular-nums text-ink-secondary">
            {t("approval.position", { index: index + 1, count })}
          </span>
        )}
        <span className="text-[13px] text-ink">{outbound ? outbound.headline : label(pending)}</span>
        {outbound ? (
          outbound.summary && <span className="text-[13px] text-ink-secondary">{outbound.summary}</span>
        ) : !pending.message.card?.teamSetupRequest && <span className="font-mono text-[11px] text-ink-secondary">
          {isSkillApproval(pending)
            ? pending.message.card?.skillRequest?.action === "update" ? "update_skill" : "stage_skill"
            : isRoutineApproval(pending)
            ? pending.message.card?.routineRequest?.operation.action === "create"
              ? "schedule_routine"
              : "manage_routine"
            : isProfileApproval(pending)
              ? "update_profile"
              : pending.tool}
        </span>}
      </div>
      {/* never truncated — long commands wrap and scroll */}
      <pre
        tabIndex={0}
        aria-label={
          isSkillApproval(pending)
            ? t("approval.aria.reviewSkill")
            : isRoutineApproval(pending)
              ? t("approval.aria.reviewRoutine")
              : isProfileApproval(pending)
                ? t("approval.aria.reviewProfile")
                : t("approval.aria.reviewDetails")
        }
        className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words font-mono text-[12px] leading-relaxed text-ink"
      >
        {pending.commandAllowlist?.command ?? pending.detail}
      </pre>
      {/* The command above is complete and is what runs. These read the same
          values in a way a long path cannot bury: where it runs, and a copy of
          the exact text. */}
      {pending.commandAllowlist && <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-secondary">
        {pending.commandAllowlist.cwd && (
          <span className="flex min-w-0 items-center gap-1.5">
            <span>{t("approval.workingFolder")}</span>
            <CopyableValue value={pending.commandAllowlist.cwd} display={truncatePathMiddle(pending.commandAllowlist.cwd, 48)} copyLabel={t("path.copyFull")} />
          </span>
        )}
        <span className="flex items-center gap-1">
          <span>{t("command.fullLabel")}</span>
          <CopyButton value={pending.commandAllowlist.command} label={t("approval.copyCommand")} />
        </span>
      </div>}
      {pending.message.card?.skillRequest && (
        <SkillRequestPreview request={pending.message.card.skillRequest} />
      )}
      {destructive && (
        <div className="mt-2 flex items-center gap-1.5 text-[12.5px] font-medium text-warning" data-testid="approval-destructive">
          <TriangleAlert size={14} className="shrink-0" aria-hidden="true" />
          {t("approval.destructive")}
        </div>
      )}
      {pending.allowOnce === false && (
        <div className="mt-2 text-[12.5px] text-warning" data-approval-not-once={pending.lastingAllows?.length ? "lasting" : "deny-only"}>
          {t(!pending.lastingAllows?.length ? "approval.notOnce.denyOnly"
            : pending.lastingHeldBy === "hattera" ? "approval.notOnce.conversation" : "approval.notOnce.lasting")}
        </div>
      )}
      {heldNote && <div className="mt-2 text-[12px] text-warning">{heldNote}</div>}
      {leadLine && <div className="mt-1 text-[12px] text-ink-secondary">{leadLine}</div>}
    </div>
  );
});

/** Whether the ask is a lasting proposal (a routine, skill, profile or team
 * setup) rather than one live tool call. */
export function isDurableApproval(pending: Pending): boolean {
  return isRoutineApproval(pending) || isSkillApproval(pending) || isProfileApproval(pending) || Boolean(pending.message.card?.teamSetupRequest);
}

/** The store action that answers the ask: Deny, or one of the Allow
 * choices. Shared by the buttons and the keys (Esc denies). */
export function approvalDecision(
  pending: Pending,
  threadId: string,
  bot: Bot | undefined,
  behavior: "allow" | "deny",
  { always = false, lastingId, rememberCommand = false, note }: { always?: boolean; lastingId?: string; rememberCommand?: boolean; note?: string } = {},
): Action {
  const reviewedSha256 = pending.message.card?.skillRequest
    ? reviewedSkillSha256(pending.message.card.skillRequest)
    : undefined;
  return {
    type: "decideRequest",
    threadId,
    requestId: pending.requestId,
    behavior,
    message: behavior === "deny" ? "Denied by the user." : undefined,
    // the person's own words with a denial: the bot reads them as the reason
    note: behavior === "deny" && note ? note : undefined,
    reviewedSha256: behavior === "allow" ? reviewedSha256 : undefined,
    // a harness-native card (peer comms) remembers a grant on the bot; a
    // provider's card keeps the allow for its session, or sends the lasting
    // yes the person picked by name
    alwaysAllow: always && bot && pending.allowKey ? { botId: bot.id, key: pending.allowKey } : undefined,
    always: always && !pending.allowKey && pending.allowSession ? true : undefined,
    lastingId: behavior === "allow" ? lastingId : undefined,
    rememberCommand: rememberCommand || undefined,
  };
}

const KEY_HINT = "rounded border border-current/30 px-1 font-sans text-[10.5px] leading-4 opacity-80";

/** One "Always allow" a card offers: a grant the app keeps for a harness
 * card (peer comms), the exact command saved for the bot, or a lasting yes
 * with its scope, picked by id. */
export type AlwaysChoice = { kind: "grant" } | { kind: "command" } | { kind: "lasting"; allow: LastingAllow };

/** Every "Always allow" a live ask offers, narrowest first. Each names what
 * it covers and how long it lasts, because the person is never asked again
 * about exactly that. A saved command is answered with a one-time yes later,
 * so an engine that takes none cannot have one. */
export function alwaysChoices(pending: Pending, ownerOrAdmin: boolean | null, bot: Bot | undefined): AlwaysChoice[] {
  if (isDurableApproval(pending)) return [];
  if (pending.allowKey) return bot ? [{ kind: "grant" }] : [];
  const lasting = (pending.lastingAllows ?? (pending.allowSession && pending.allowOnce !== false ? [THIS_ACTION] : []))
    .map((allow): AlwaysChoice => ({ kind: "lasting", allow }));
  const exact = lasting.filter((choice) => choice.kind === "lasting" && choice.allow.scope.kind === "action");
  const command: AlwaysChoice[] = pending.allowOnce !== false && ownerOrAdmin === true && pending.commandAllowlist && !pending.commandAlwaysAsks ? [{ kind: "command" }] : [];
  return [...exact, ...command, ...lasting.filter((choice) => !exact.includes(choice))];
}

function alwaysLabel(choice: AlwaysChoice): string {
  switch (choice.kind) {
    case "grant": return t("approval.action.alwaysAllow");
    case "command": return t("approval.action.alwaysAllowCommand");
    case "lasting": return t("approval.lasting.choice", { covers: coversText(choice.allow.scope), lasts: lastsText(choice.allow.lasts) });
  }
}

/** One small line that says what each answer does (UI-14). */
export function consequenceLine(pending: Pending, always: readonly AlwaysChoice[], name: string): string {
  const parts = pending.allowOnce === false ? [] : [t("approval.consequence.once")];
  const lasts = always.flatMap((choice) => (choice.kind === "lasting" ? [choice.allow.lasts] : []));
  if (always.some((choice) => choice.kind === "grant")) parts.push(t("approval.consequence.grant", { name, key: pending.allowKey ?? "" }));
  if (always.some((choice) => choice.kind === "command")) parts.push(t("approval.consequence.command", { cwd: pending.commandAllowlist?.cwd ?? "" }));
  if (lasts.includes("conversation")) parts.push(t("approval.consequence.conversation"));
  // what the agent keeps itself, Hattera cannot hold back
  if (always.some((choice) => choice.kind === "command" || (choice.kind === "lasting" && choice.allow.lasts !== "agent" && isShellTool(pending.tool)))) parts.push(t("approval.consequence.commandFiles"));
  if (always.some((choice) => choice.kind === "command" || (choice.kind === "lasting" && isShellTool(pending.tool)))) parts.push(t("approval.consequence.commandChanges"));
  if (lasts.includes("agent")) parts.push(t("approval.consequence.agent"));
  parts.push(t("approval.consequence.deny", { name }));
  return parts.join(" ");
}

export function PendingApprovalActions({
  pending,
  threadId,
  bot,
  onCancelTurn,
  turnEdits,
}: {
  pending: Pending;
  threadId: string;
  /** who asked — "always allow" is remembered against them */
  bot?: Bot;
  onCancelTurn: () => void;
  /** The open edits of this ask's turn, when there are two or more: the dock
   * offers Apply all in this turn and Skip all for exactly those (SV-06). */
  turnEdits?: TurnEdits;
}) {
  const { dispatch } = useStoreActions();
  const ownerOrAdmin = useOwnerOrAdmin();
  const isRoutineRequest = isRoutineApproval(pending);
  const isSkillRequest = isSkillApproval(pending);
  const isProfileRequest = isProfileApproval(pending);
  const isTeamSetup = Boolean(pending.message.card?.teamSetupRequest);
  const isSuggestion = Boolean(pending.message.card?.teamSetupRequest?.suggestion);
  const durableRequest = isDurableApproval(pending);
  const always = alwaysChoices(pending, ownerOrAdmin, bot);
  const reviewedSha256 = pending.message.card?.skillRequest
    ? reviewedSkillSha256(pending.message.card.skillRequest)
    : undefined;
  const decide = (behavior: "allow" | "deny") => dispatch(approvalDecision(pending, threadId, bot, behavior));
  const keep = (choice: AlwaysChoice) => dispatch(approvalDecision(pending, threadId, bot, "allow", {
    always: choice.kind !== "command", rememberCommand: choice.kind === "command",
    lastingId: choice.kind === "lasting" ? choice.allow.id : undefined,
  }));
  const turnIds = turnEdits?.cards.flatMap((card) => (card.card?.requestId ? [card.card.requestId] : [])) ?? [];
  const answerTurn = (behavior: "allow" | "deny") => turnEdits &&
    dispatch({ type: "answerTurn", threadId, turnId: turnEdits.turnId, behavior, requestIds: turnIds });

  const base = "rounded-full px-3.5 py-1.5 text-[13.5px] transition-colors";
  return (
    <div className="flex flex-col gap-1 px-2 py-2">
      <div className="flex flex-wrap items-center justify-end gap-2">
        {!durableRequest && (
          <button onClick={onCancelTurn} className={cn(base, "text-ink-secondary hover:bg-control hover:text-ink")}>
            {t("approval.action.cancelTurn")}
          </button>
        )}
        {turnIds.length > 1 && (
          <>
            <button onClick={() => answerTurn("deny")} data-turn-edits-skip-all className={cn(base, "border border-hairline/50 text-ink hover:bg-control")}>
              {t("turnEdits.skipAll")}
            </button>
            <button onClick={() => answerTurn("allow")} data-turn-edits-apply-all className={cn(base, "border border-hairline/50 text-ink hover:bg-control")}>
              {t("turnEdits.applyAll")}
            </button>
          </>
        )}
        <button
          onClick={() => decide("deny")}
          autoFocus={isTeamSetup}
          aria-keyshortcuts="Escape"
          data-approval-deny
          className={cn(base, "border border-danger/40 text-danger hover:bg-danger/10")}
        >
          {isSuggestion ? t("approval.action.notNow") : isRoutineRequest || isProfileRequest || isTeamSetup ? t("approval.action.cancel") : t("approval.action.deny")}
          <kbd className={cn(KEY_HINT, "ms-1.5")} aria-hidden="true">Esc</kbd>
        </button>
        {always.map((choice) => (
          <button
            key={choice.kind === "lasting" ? choice.allow.id : choice.kind}
            onClick={() => keep(choice)}
            data-always={choice.kind === "lasting" ? choice.allow.scope.kind : choice.kind}
            title={choice.kind === "grant" && bot
              ? t("approval.action.stopAsking", { name: bot.name, key: pending.allowKey ?? "" })
              : choice.kind === "command"
                ? t("approval.action.alwaysAllowCommandHint", { cwd: pending.commandAllowlist?.cwd ?? "" })
                : undefined}
            className={cn(base, "border border-hairline/50 text-ink hover:bg-control")}
          >
            {alwaysLabel(choice)}
          </button>
        ))}
        {pending.allowOnce !== false && (
          <button
            onClick={() => decide("allow")}
            disabled={isSkillRequest && !reviewedSha256}
            data-approval-primary
            aria-keyshortcuts="Enter"
            className={cn(
              base,
              "group/primary bg-accent font-medium text-white hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40",
            )}
          >
            {isTeamSetup ? pending.message.card?.options[0] : isSkillRequest
              ? pending.message.card?.skillRequest?.action === "update"
                ? t("approval.action.update")
                : t("approval.action.enable")
              : isRoutineRequest || isProfileRequest
                ? t("approval.action.confirm")
                : t("approval.action.allowOnce")}
            {/* Enter answers with the button that has focus: shown while it is this one */}
            <kbd className={cn(KEY_HINT, "ms-1.5 hidden group-focus/primary:inline")} aria-hidden="true">Enter</kbd>
          </button>
        )}
      </div>
      {!durableRequest && (
        <p className="text-end text-[12px] leading-5 text-ink-tertiary" data-approval-consequence>
          {consequenceLine(pending, always, bot?.name ?? t("approval.someone"))}
        </p>
      )}
    </div>
  );
}
