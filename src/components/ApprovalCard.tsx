// The approval box: what the bot wants to do, and three ways to answer.
//
// Deliberately not the lettered A/B/C list the onboarding card uses — an
// approval is a decision about one concrete action, so it shows the tool
// and the actual command/path in monospace, and the choices carry their
// own behavior instead of being matched by their label text.
import { useState } from "react";
import { Check, ShieldCheck, Undo2, X } from "lucide-react";
import { api, ApiError, type Bot, type Message, type OptionCardData } from "@/state/store";
import { cn } from "@/lib/cn";
import { shortNames } from "@/lib/archived-bots";
import { t, tFromServer } from "@/lib/i18n";
import type { NamedSelection } from "@/lib/model-name";
import { useModelNames } from "@/state/model-names";
import type { LocaleKey } from "@/locales";
import { SkillRequestPreview } from "@/components/SkillRequestPreview";
import { composioActionPhrase, outboundSummary } from "@/lib/approval-summary";
import { leadReviewLine } from "@/lib/lead-review-line";
import { niceDate, niceTime, scheduleLabel } from "@/lib/schedule-label";
import { cronScheduleLabel } from "../../shared/cron-label";
import { PROFILE_REQUEST_FIELDS, type ProfileRequestField } from "../../shared/profile-request";
import type { RoutineRequestSchedule } from "../../shared/routine-request";
import { ASIDE_REASONS, quotedWords, visibleText, type AsideReason } from "../../shared/change-aside";
import { reviewedSkillSha256 } from "../../shared/skill-request";
import { roomRoutes } from "../../shared/api/rooms";
import { request } from "@/lib/api";

interface ToolLabels {
  [tool: string]: LocaleKey;
}

const ROUTINE_SETTLED_LABEL = {
  create: "approval.status.routineScheduled",
  update: "approval.status.routineUpdated",
  pause: "approval.status.routinePaused",
  resume: "approval.status.routineResumed",
  run_now: "approval.status.routineRunQueued",
  delete: "approval.status.routineDeleted",
} as const;

const SKILL_SETTLED_LABEL = {
  create: "approval.status.skillEnabled",
  update: "approval.status.skillUpdated",
} as const;

const ROUTINE_APPLIED_LINE = {
  create: "approval.applied.routine.create",
  update: "approval.applied.routine.update",
  pause: "approval.applied.routine.pause",
  resume: "approval.applied.routine.resume",
  run_now: "approval.applied.routine.runNow",
  delete: "approval.applied.routine.delete",
} as const;

const SKILL_APPLIED_LINE = {
  create: "approval.applied.skill.create",
  update: "approval.applied.skill.update",
} as const;

const PROFILE_FIELD_LABEL: Record<ProfileRequestField, LocaleKey> = {
  name: "approval.applied.field.name",
  title: "approval.applied.field.title",
  description: "approval.applied.field.description",
  soul: "approval.applied.field.soul",
  cwd: "approval.applied.field.cwd",
  notifications: "approval.applied.field.notifications",
  speakReplies: "approval.applied.field.speakReplies",
};

/** What a settled approval card says happened, or undefined while it is
 * still open. The card's own status line and the sidebar row both read this,
 * so a chat that ends on the card never says one thing in each place. */
export function approvalCardOutcome(card: OptionCardData): string | undefined {
  if (card.expired === true) return t("approval.status.expired");
  if (!card.answered) return card.aside ? t("approval.status.aside") : undefined;
  if (card.modelCameBack === true && card.modelRequest) return t("approval.status.modelCameBack");
  if (card.undone === true) return t("approval.status.undone");
  if (card.resolvedBy === "level-change" && card.answered === "allow") return t("approval.status.levelChange");
  const isProposal = Boolean(card.routineRequest || card.skillRequest || card.profileRequest || card.modelRequest || card.teamSetupRequest || card.roomChange);
  if (card.answered !== "allow") return card.teamSetupRequest?.suggestion ? t("approval.status.notNow") : isProposal ? t("approval.status.cancelled") : t("approval.status.denied");
  if (card.teamSetupRequest) return card.teamSetupRequest.deletion ? "Bot deleted" : "Team setup applied";
  if (card.roomChange) return t(card.roomChange.action === "create" ? "approval.status.roomMade" : "approval.status.roomChanged");
  const routineAction = card.routineRequest?.operation.action;
  if (routineAction) return t(ROUTINE_SETTLED_LABEL[routineAction]);
  const skillAction = card.skillRequest?.action;
  if (skillAction) return t(SKILL_SETTLED_LABEL[skillAction]);
  if (card.profileRequest) return t("approval.status.profileUpdated");
  if (card.modelRequest) return t("approval.status.modelChanged");
  if (card.routineRequest) return t("approval.status.routineConfirmed");
  if (card.skillRequest) return t("approval.status.skillConfirmed");
  return t("approval.status.allowed");
}

/** The tool's own name is noise to a human: mcp__ogb__computer_batch is
 * "computer batch", Bash is "run a command", LINEAR_CREATE_LINEAR_COMMENT
 * is "create linear comment". */
export function toolLabel(tool?: string): string {
  if (!tool) return t("approval.tool.takeAction");
  const bare = tool.replace(/^mcp__[^_]+__/, "").replace(/_/g, " ");
  const nice: ToolLabels = {
    Bash: "approval.tool.runCommand",
    Read: "approval.tool.readFile",
    Write: "approval.tool.writeFile",
    Edit: "approval.tool.editFile",
    WebFetch: "approval.tool.fetchWebPage",
    WebSearch: "approval.tool.searchWeb",
    schedule_routine: "approval.tool.scheduleRoutine",
    manage_routine: "approval.tool.changeRoutine",
    stage_skill: "approval.tool.enableSkill",
    update_skill: "approval.tool.updateSkill",
    update_profile: "approval.tool.updateProfile",
    // An ACP driver can know the protocol's toolCall kind but not the
    // tool's name, and sends the kind as the card's tool
    // (server/drivers/acp/core.ts). Kinds are not verb phrases —
    // "wants to other" reads as broken — so map every kind it can send
    // to a real phrase. "shell" is its name for execute; "tool" is its
    // fallback when an agent sends no kind at all — an unclassified call,
    // so it reads differently from "other", the agent's own generic kind.
    shell: "approval.tool.runCommand",
    edit: "approval.tool.editFile",
    read: "approval.tool.readFile",
    fetch: "approval.tool.fetchWebPage",
    delete: "approval.tool.deleteFile",
    think: "approval.tool.think",
    other: "approval.tool.takeAction",
    tool: "approval.tool.useTool",
  };
  const key = nice[tool];
  if (key) return t(key);
  return composioActionPhrase(tool.replace(/^mcp__[^_]+__/, "")) ?? bare;
}

/** When a routine runs, in the plain words the receipt line uses. Never a
 * raw cron expression: a schedule without a plain name says nothing. */
function plainWhen(schedule: RoutineRequestSchedule): string {
  if (schedule.type === "once") {
    return new Date(schedule.at).toDateString() === new Date().toDateString()
      ? t("approval.applied.today", { time: niceTime(schedule.at) })
      : `${niceDate(schedule.at)}, ${niceTime(schedule.at)}`;
  }
  if (schedule.type === "cron") {
    const label = cronScheduleLabel(schedule);
    return label.startsWith("Cron ") ? "" : label;
  }
  if (schedule.type === "interval") return scheduleLabel({ ...schedule, anchorAt: schedule.anchorAt ?? 0 });
  return scheduleLabel(schedule);
}

/** The one line a change that applied without a person reads as, and
 * whether its Undo can work (the card kept what Undo needs). `modelName` says
 * which model a model change went to. */
export function appliedChange(card: OptionCardData, name: string, modelName: (selection: NamedSelection) => string = (selection) => selection.model): { line: string; canUndo: boolean } | undefined {
  const routine = card.routineRequest;
  if (routine) {
    const operation = routine.operation;
    const undo = routine.undo;
    const when = undo?.schedule && operation.action !== "pause" && operation.action !== "delete" && operation.action !== "run_now"
      ? plainWhen(undo.schedule)
      : "";
    const title = [
      undo?.name ?? (operation.action === "create" ? operation.routine.name : ""),
      operation.forBot ? t("approval.applied.forBot", { target: `@${operation.forBot.name}` }) : "",
    ].filter(Boolean).join(" · ") + (when ? `, ${when}` : "");
    const canUndo = operation.action === "create" ? Boolean(routine.resultId)
      : operation.action === "update" ? Boolean(undo?.before && undo.appliedUpdatedAt !== undefined)
        : operation.action === "pause" || operation.action === "resume" ? undo?.appliedUpdatedAt !== undefined
          : operation.action === "delete" ? Boolean(undo?.before)
            : false;
    return { line: t(ROUTINE_APPLIED_LINE[operation.action], { name, title }), canUndo };
  }
  const skill = card.skillRequest;
  if (skill) {
    return {
      line: t(SKILL_APPLIED_LINE[skill.action], { name, title: skill.name }),
      canUndo: skill.action === "create" || Boolean(skill.previous),
    };
  }
  const profile = card.profileRequest;
  if (profile) {
    const title = PROFILE_REQUEST_FIELDS.filter((field) => profile.changes[field] !== undefined)
      .map((field) => t(PROFILE_FIELD_LABEL[field])).join(", ");
    const line = profile.targetBotId === profile.botId
      ? t("approval.applied.profileOwn", { name, title })
      : t("approval.applied.profileOther", { name, target: `@${profile.targetName}`, title });
    return { line, canUndo: Boolean(profile.undo) };
  }
  const model = card.modelRequest;
  if (model) {
    const title = modelName(model.selection);
    const line = model.targetBotId === model.botId
      ? t("approval.applied.modelOwn", { name, title })
      : t("approval.applied.modelOther", { name, target: `@${model.targetName}`, title });
    return { line, canUndo: true };
  }
  const room = card.roomChange;
  if (room) {
    return { line: t(room.action === "create" ? "approval.applied.room.create" : "approval.applied.room.update", { name, title: quotedWords(room.roomName) }), canUndo: room.exactBefore };
  }
  const team = card.teamSetupRequest;
  if (team) return { line: t("approval.applied.team", { name, title: teamBots(team) }), canUndo: Boolean(team.undo) };
  return undefined;
}

const teamBots = (team: NonNullable<OptionCardData["teamSetupRequest"]>): string =>
  [...new Set([...team.operations.map(({ fields }) => fields.name), ...(team.result?.bots ?? []).map((bot) => bot.name), team.deletion?.name])]
    .filter((name): name is string => Boolean(name)).map((name) => `@${visibleText(name)}`).join(", ");

const ASIDE_REASON_LABEL = Object.fromEntries(Object.keys(ASIDE_REASONS).map((reason) => [reason, `approval.aside.reason.${reason}`])) as Record<AsideReason, LocaleKey>;

/** What a change that is saved but not in use reads as. */
export function asideChange(card: OptionCardData, name: string): { line: string; why: string } | undefined {
  if (!card.aside || card.answered || card.expired) return undefined;
  const line = card.skillRequest ? t("approval.aside.skill", { name, title: visibleText(card.skillRequest.name) })
    : card.profileRequest ? t("approval.aside.profile", { name, target: `@${card.profileRequest.targetName}` })
      : card.modelRequest ? t("approval.aside.model", { name, target: `@${card.modelRequest.targetName}` })
        : card.roomChange ? t("approval.aside.room", { name, title: quotedWords(card.roomChange.roomName) })
          : t("approval.aside.team", { name, title: card.teamSetupRequest ? teamBots(card.teamSetupRequest) : "" });
  const { reason, note } = card.aside;
  return { line, why: `${t(ASIDE_REASON_LABEL[reason])}${note ? ` ${quotedWords(note)}` : ""}` };
}

/** Everything the bot wants to be in place, for someone who opens it. A
 * skill's card names it only, so its full text comes along. */
const fullText = (card: OptionCardData): string => [card.subtitle, card.skillRequest?.preview && visibleText(card.skillRequest.preview)].filter(Boolean).join("\n\n");

/** A change that is not in use: what it is and why, and nobody is waited
 * for. "Use it" stands under the full text, so it is read first. */
function AsideChangeLine({ card, name, threadId, change }: { card: OptionCardData; name: string; threadId?: string; change: { line: string; why: string } }) {
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string>();
  const use = () => {
    if (!threadId || !card.requestId || sending) return;
    setSending(true);
    setError(undefined);
    request(roomRoutes.respond, { params: { threadId }, body: { requestId: card.requestId, behavior: "allow",
      ...(card.skillRequest ? { reviewedSha256: reviewedSkillSha256(card.skillRequest) } : {}) } })
      .catch((failure: unknown) => setError(t("approval.aside.useFailed", { error: failure instanceof Error ? failure.message : String(failure) })))
      .finally(() => setSending(false));
  };
  return (
    <div className="w-full max-w-[840px] text-[13px] text-ink-secondary" data-aside-change={name}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <X size={14} className="shrink-0" />
        <span className="min-w-0 break-words">{change.line} {change.why}</span>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="rounded-md px-1.5 py-0.5 text-ink-tertiary hover:bg-inset hover:text-ink-secondary"
        >
          {open ? t("approval.applied.hideDetails") : t("approval.applied.details")}
        </button>
      </div>
      {open && <AsideChangeDetails text={fullText(card)} sending={sending} onUse={threadId ? use : undefined} />}
      {error && <div role="alert" className="mt-1 text-[12.5px] text-warning">{error}</div>}
    </div>
  );
}

export function AsideChangeDetails({ text, sending, onUse }: { text: string; sending: boolean; onUse?: () => void }) {
  return (
    <>
      <pre
        tabIndex={0}
        aria-label={t("approval.aria.appliedDetails")}
        className="mt-1.5 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset px-3 py-2 font-mono text-[12.5px] leading-relaxed text-ink"
      >
        {text}
      </pre>
      {onUse && (
        <button
          type="button"
          onClick={onUse}
          disabled={sending}
          className="mt-1 rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-inset disabled:opacity-60"
        >
          {sending ? t("approval.aside.using") : t("approval.aside.use")}
        </button>
      )}
    </>
  );
}

/** A change the bot made without a person, as one plain line with Undo
 * instead of the approval box. The full card text stays one click away. */
function AppliedChangeLine({
  card,
  name,
  threadId,
  summary,
}: {
  card: OptionCardData;
  name: string;
  threadId?: string;
  summary: { line: string; canUndo: boolean };
}) {
  const [open, setOpen] = useState(false);
  const [undoing, setUndoing] = useState(false);
  const [error, setError] = useState<string>();
  const undone = card.undone === true;
  const undo = () => {
    if (!threadId || !card.requestId || undoing) return;
    setUndoing(true);
    setError(undefined);
    api(`/api/threads/${threadId}/undo`, { method: "POST", body: JSON.stringify({ requestId: card.requestId }) })
      .catch((failure: unknown) => {
        setError(failure instanceof ApiError && failure.body?.code === "changed-since"
          ? t("approval.applied.changedSince")
          : t("approval.applied.undoFailed", { error: failure instanceof Error ? failure.message : String(failure) }));
      })
      .finally(() => setUndoing(false));
  };
  return (
    <div className="w-full max-w-[840px] text-[13px] text-ink-secondary" data-applied-change={name}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {undone ? <Undo2 size={14} className="shrink-0" /> : <Check size={14} className="shrink-0 text-success" />}
        <span className="min-w-0 break-words">
          {summary.line}
          {card.modelCameBack && <span> {t("approval.applied.modelCameBack")}</span>}
          {undone && <span> · {t(card.undonePartly ? "approval.applied.undonePartly" : "approval.applied.undone")}</span>}
          {undone && card.undoneSwitchedOff?.length ? <span> · {t("approval.applied.undoneSwitchedOff", { names: shortNames(card.undoneSwitchedOff) })}</span> : null}
          {undone && card.undoneGoOn?.length ? <span> · {t("approval.applied.undoneGoOn", { names: card.undoneGoOn.map((bot) => `@${bot}`).join(", ") })}</span> : null}
        </span>
        {!undone && summary.canUndo && threadId && (
          <button
            type="button"
            onClick={undo}
            disabled={undoing}
            className="rounded-md px-1.5 py-0.5 font-medium text-accent hover:bg-inset disabled:opacity-60"
          >
            {undoing ? t("approval.applied.undoing") : t("approval.applied.undo")}
          </button>
        )}
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="rounded-md px-1.5 py-0.5 text-ink-tertiary hover:bg-inset hover:text-ink-secondary"
        >
          {open ? t("approval.applied.hideDetails") : t("approval.applied.details")}
        </button>
      </div>
      {error && <div role="alert" className="mt-1 text-[12.5px] text-warning">{error}</div>}
      {open && (
        <pre
          tabIndex={0}
          aria-label={t("approval.aria.appliedDetails")}
          className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset px-3 py-2 font-mono text-[12.5px] leading-relaxed text-ink"
        >
          {fullText(card)}
        </pre>
      )}
    </div>
  );
}

/** A model change names the real model, which only the app's state knows. */
function AppliedModelChange({ card, name, threadId }: { card: OptionCardData; name: string; threadId?: string }) {
  const { words } = useModelNames();
  const applied = appliedChange(card, name, words);
  return applied ? <AppliedChangeLine card={card} name={name} threadId={threadId} summary={applied} /> : null;
}

export function ApprovalCard({
  bot,
  message,
  threadId,
}: {
  /** who is asking, for the "Name wants to …" line */
  bot?: Pick<Bot, "name">;
  message: Message;
  /** the conversation the card is in, for Undo on a change that applied
   * without a person */
  threadId?: string;
}) {
  const card = message.card;
  if (!card) return null;
  const aside = asideChange(card, bot?.name ?? t("approval.someone"));
  if (aside) return <AsideChangeLine card={card} name={bot?.name ?? t("approval.someone")} threadId={threadId} change={aside} />;
  // A change that applied without a person reads as one line with Undo.
  const applied = card.autoApplied === true && card.answered === "allow" && !card.held
    ? appliedChange(card, bot?.name ?? t("approval.someone"))
    : undefined;
  if (applied && card.modelRequest) return <AppliedModelChange card={card} name={bot?.name ?? t("approval.someone")} threadId={threadId} />;
  if (applied) return <AppliedChangeLine card={card} name={bot?.name ?? t("approval.someone")} threadId={threadId} summary={applied} />;
  const settled = card.answered;
  const expired = card.expired === true;
  // decided by voice on a Live call rather than tapped
  const byVoice = card.answeredBy?.via === "call" ? <span className="text-ink-tertiary">· {t("approval.status.byVoice")}</span> : null;
  const isRoutineRequest = Boolean(card.routineRequest);
  const isSkillRequest = Boolean(card.skillRequest);
  const isProfileRequest = Boolean(card.profileRequest);
  // Both are named by the card's own title.
  const isTeamSetup = Boolean(card.teamSetupRequest || card.roomChange);
  const routineAction = card.routineRequest?.operation.action;
  const skillAction = card.skillRequest?.action;
  const heldNote = tFromServer(card.heldCode, card.held);
  const leadLine = leadReviewLine(card.leadReview);
  const outcome = approvalCardOutcome(card);
  // A held outbound action reads as what it sends and where, the way the
  // phones show it, not as the slug the bot happened to call.
  const outbound = outboundSummary(card);
  const markerOnly = !outcome && !outbound && !isRoutineRequest && !isSkillRequest && !isProfileRequest && !isTeamSetup;
  const displayTool = isRoutineRequest
    ? routineAction === "create" ? "schedule_routine" : "manage_routine"
    : isSkillRequest
      ? skillAction === "update" ? "update_skill" : "stage_skill"
    : isProfileRequest
      ? "update_profile"
    : card.tool;
  // A cross-bot profile card is shown in the PROPOSER's thread, so
  // "wants to update its profile" (fine for a bot editing itself) would
  // silently claim the proposer's own profile is changing. Name the actual
  // target whenever it differs from the proposer.
  const profileHeader = isProfileRequest && card.profileRequest
    ? card.profileRequest.targetBotId === card.profileRequest.botId
      ? t("approval.card.profileWantsToOwn", { name: bot?.name ?? t("approval.someone") })
      : t("approval.card.profileWantsToOther", {
          name: bot?.name ?? t("approval.someone"),
          target: card.profileRequest.targetName,
        })
    : undefined;

  return (
    <div
      data-tour={settled || expired ? undefined : "approval"}
      className={cn(
        "w-full max-w-[840px] rounded-2xl border bg-card p-4",
        settled || expired ? "border-hairline/30 opacity-70" : "border-accent/40",
      )}
    >
      <div className="flex items-baseline justify-between gap-3">
        <div className="text-[15px] font-semibold text-ink">
          {isTeamSetup ? card.title : outbound ? outbound.headline : profileHeader ?? (
            <>
              {bot
                ? t("approval.card.namedWantsTo", { name: bot.name, action: toolLabel(displayTool) })
                : t("approval.card.wantsTo", { action: toolLabel(displayTool) })}
            </>
          )}
        </div>
        {displayTool && !isTeamSetup && !outbound && <span className="shrink-0 font-mono text-[11px] text-ink-secondary">{displayTool}</span>}
      </div>
      {outbound?.summary && <div className="mt-0.5 text-[13px] text-ink-secondary">{outbound.summary}</div>}

      {/* what, exactly. A tool ask that is still waiting shows it once, in
          the dock above the message box with the decisions (F3); here it is
          only the marker of where in the conversation it was asked. A
          proposal or an outbound send keeps its full text in both, as it is
          read rather than glanced at. */}
      {!markerOnly && <pre
        tabIndex={0}
        aria-label={
          isRoutineRequest
            ? t("approval.aria.routineDetails")
            : isSkillRequest
              ? t("approval.aria.skillDetails")
              : isProfileRequest
                ? t("approval.aria.profileChange")
                : t("approval.aria.details")
        }
        className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-inset px-3 py-2 font-mono text-[12.5px] leading-relaxed text-ink"
      >
        {card.subtitle}
      </pre>}

      {card.skillRequest && <SkillRequestPreview request={card.skillRequest} />}

      {heldNote && (
        <div className="mt-2 rounded-lg border border-warning/30 bg-warning/10 px-3 py-2 text-[12.5px] text-warning">
          {heldNote}
        </div>
      )}
      {leadLine && <div className="mt-2 text-[12.5px] text-ink-secondary">{leadLine}</div>}

      {/* The decision lives in the composer (one place to answer, and it
          can't be scrolled past); here we only record what happened. */}
      <div className="mt-3 flex items-center gap-1.5 text-[13px] text-ink-secondary">
        {outcome ? (
          <>
            {settled === "allow" && !expired ? <Check size={14} className="text-success" /> : <X size={14} />} {outcome}
            {/* the words the person denied it with (F4), which the bot was given */}
            {settled === "deny" && card.answeredText && (
              <span className="min-w-0 break-words text-ink" data-testid="approval-note">{t("approval.status.withNote", { note: card.answeredText })}</span>
            )}
            {byVoice}
          </>
        ) : (
          <>
            <ShieldCheck size={14} className="text-accent" />
            {isRoutineRequest || isSkillRequest || isProfileRequest || isTeamSetup
              ? t("approval.status.waitingConfirmation")
              : card.recheckedLevel
                ? card.recheckedWhy
                  ? t(`approval.status.recheck.${card.recheckedWhy}`, { level: card.recheckedLevel })
                  : t("approval.status.stillNeedsOk", { level: card.recheckedLevel })
                : t("approval.status.waitingAnswer")}
          </>
        )}
      </div>
    </div>
  );
}
