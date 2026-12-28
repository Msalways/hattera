// What the Needs you tray (UI-22, plan 3.3) makes of the server's list: which
// items show and in what group, what the badge counts, and each item's chip,
// line and one main action. Pure, so the rules are tested without a screen.
//
// Read state is the owner's, stored on the server (UI-07):
// - "later": put aside. The item moves to the Later group (with its count, so
//   nothing is hidden without one) and leaves the badge until it is brought
//   back or answered.
// - "seen": for an item that only informs (a failed routine, a restart
//   notice, a setup notice) it is the owner's Dismiss, and the tray no longer
//   lists it; its condition coming back is a new item. A blocking item stays
//   listed once seen (it waits on the owner until answered); seen only drops
//   its New mark.
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { WorkMode } from "../../../shared/shows-in";
import {
  isNeedsYouArchiveKind, isNeedsYouCheckKind, isNeedsYouHealthKind, isNeedsYouMemoryKind, isNeedsYouReviewKind, isNeedsYouSetupKind, isNeedsYouWorkspaceKind,
  type NeedsYouArchiveItem, type NeedsYouCheckItem, type NeedsYouHealthItem, type NeedsYouItem, type NeedsYouKind, type NeedsYouMemoryItem, type NeedsYouReviewer, type NeedsYouReviewItem, type NeedsYouChangedChecks, type NeedsYouReviewWait, type NeedsYouRunReview, type NeedsYouSetupItem,
  type NeedsYouWorkspaceItem,
} from "../../../shared/api/needs-you";

export const isSetupItem = (item: NeedsYouItem): item is NeedsYouSetupItem => isNeedsYouSetupKind(item.kind);
export const isMemoryItem = (item: NeedsYouItem): item is NeedsYouMemoryItem => isNeedsYouMemoryKind(item.kind);
export const isHealthItem = (item: NeedsYouItem): item is NeedsYouHealthItem => isNeedsYouHealthKind(item.kind);
export const isWorkspaceItem = (item: NeedsYouItem): item is NeedsYouWorkspaceItem => isNeedsYouWorkspaceKind(item.kind);
export const isCheckItem = (item: NeedsYouItem): item is NeedsYouCheckItem => isNeedsYouCheckKind(item.kind);
export const isReviewItem = (item: NeedsYouItem): item is NeedsYouReviewItem => isNeedsYouReviewKind(item.kind);
export const isArchiveItem = (item: NeedsYouItem): item is NeedsYouArchiveItem => isNeedsYouArchiveKind(item.kind);

export interface TrayGroups {
  /** This mode's items and those in both, newest first as the server sends them. */
  open: NeedsYouItem[];
  /** The other mode's open items (UI-21): listed after a counted chip, never
   * hidden without one. Empty when no mode is given. */
  other: NeedsYouItem[];
  later: NeedsYouItem[];
  /** The badge: blocking items not put aside, in either mode, so an ask in
   * the other mode still counts. A memory notice counts as the items that
   * wait on the owner in it. */
  count: number;
}

/** Whether the tray lists the item at all. */
export function trayListed(item: NeedsYouItem): boolean {
  return item.blocking || item.read !== "seen";
}

export function trayGroups(items: readonly NeedsYouItem[] | null, mode?: WorkMode): TrayGroups {
  const open: NeedsYouItem[] = [];
  const other: NeedsYouItem[] = [];
  const later: NeedsYouItem[] = [];
  for (const item of items ?? []) {
    if (!trayListed(item)) continue;
    if (item.read === "later") later.push(item);
    else if (mode && item.mode !== "both" && item.mode !== mode) other.push(item);
    else open.push(item);
  }
  const weight = (item: NeedsYouItem) => (isMemoryItem(item) ? Math.max(1, item.memory.waiting ?? 1) : 1);
  return { open, other, later, count: [...open, ...other].filter((item) => item.blocking).reduce((sum, item) => sum + weight(item), 0) };
}

const CHIP: Record<NeedsYouKind, LocaleKey> = {
  approval: "needsYou.kind.approval",
  lead_review: "needsYou.kind.approval",
  question: "needsYou.kind.question",
  discussion: "needsYou.kind.question",
  routine_failed: "needsYou.kind.failed",
  closed_by_restart: "needsYou.kind.closed",
  cut_by_restart: "needsYou.kind.cutOff",
  result: "needsYou.kind.result",
  run_failed: "needsYou.kind.failed",
  price_change: "needsYou.kind.setup",
  permission_check: "needsYou.kind.setup",
  sign_in_blocked: "needsYou.kind.setup",
  model_change: "needsYou.kind.setup",
  memory_review: "needsYou.kind.memory",
  health: "needsYou.kind.health",
  workspace_notice: "needsYou.kind.workspace",
  checks_setup: "needsYou.kind.checks",
  review_waiting: "needsYou.kind.review",
  archived_still_on: "needsYou.kind.archived",
};

export const kindChip = (item: NeedsYouItem): string => t(CHIP[item.kind]);

/** Tone of the chip: an ask, a failure, or a note. */
export function kindTone(item: NeedsYouItem): "ask" | "failed" | "note" {
  if (item.kind === "routine_failed" || item.kind === "run_failed" || item.kind === "cut_by_restart" || item.kind === "health") return "failed";
  return item.blocking ? "ask" : "note";
}

const PRICE: Record<NonNullable<NeedsYouSetupItem["subject"]["became"]>, LocaleKey> = {
  metered: "needsYou.setup.price.metered",
  subscription: "needsYou.setup.price.subscription",
  unknown: "needsYou.setup.price.unknown",
  gone: "needsYou.setup.price.gone",
};

/** The line the owner reads for one setup item. */
export function setupNoticeText(item: NeedsYouSetupItem): string {
  const { engine, model = "", became, check, recheck, ran = "", runs = "" } = item.subject;
  switch (item.kind) {
    case "price_change":
      return t(PRICE[became ?? "unknown"], { model, engine });
    case "permission_check":
      if (recheck !== undefined) return t("needsYou.setup.check.recheck", { engine, version: recheck });
      return t(check === "fail" ? "needsYou.setup.check.fail" : "needsYou.setup.check.error", { engine });
    case "sign_in_blocked":
      return t("needsYou.setup.signIn", { model, engine });
    case "model_change":
      return t("needsYou.setup.modelChange", { model, engine, ran, runs });
  }
}

/** A high-risk review that waits on the owner's acceptance (D5). */
const ACCEPT_REVIEW: Partial<Record<NeedsYouRunReview, LocaleKey>> = {
  blocked: "needsYou.line.acceptBlocked",
  unreviewed: "needsYou.line.acceptUnreviewed",
};

/** Work that changed the checks it started with, and waits on the owner. */
const ACCEPT_CHANGED: Record<NeedsYouChangedChecks, LocaleKey> = {
  failed: "needsYou.line.acceptChecksFailed",
  no_verdict: "needsYou.line.acceptChecksUnknown",
};

/** Why held work does not go on without a review. */
export const HELD_FOR_CHECKS: Record<NeedsYouChangedChecks, LocaleKey> = {
  failed: "needsYou.review.checksFailed",
  no_verdict: "needsYou.review.checksUnknown",
};

/** The line of work that breaks its brief, by what it still waits for. */
const BREAKS_LINE: Record<"new_head" | "review" | "none", LocaleKey> = {
  new_head: "needsYou.line.acceptBreaksNewHead",
  review: "needsYou.line.acceptBreaksReview",
  none: "needsYou.line.acceptBreaks",
};

/** A reviewed result's line: in review while its chain goes, not done. */
const RESULT_REVIEW: Record<NeedsYouRunReview, LocaleKey> = {
  pending: "needsYou.line.inReview",
  passed: "needsYou.line.reviewPassed",
  blocked: "needsYou.line.reviewBlocked",
  unreviewed: "needsYou.line.unreviewed",
  grouped: "needsYou.line.reviewGrouped",
};

/** A result nothing independent could review, by why: its line never reads as
 * a review that was done. */
const NOT_REVIEWED: Record<NeedsYouReviewWait, LocaleKey> = {
  no_reviewer: "needsYou.line.notReviewedBot",
  no_model: "needsYou.line.notReviewedModel",
  no_independent_model: "needsYou.line.notReviewedSameModel",
  makers_unknown: "needsYou.line.notReviewedMakers",
};

const HEALTH_LINE: Record<NeedsYouHealthItem["health"]["status"], LocaleKey> = {
  not_started: "needsYou.health.notStarted",
  failing: "needsYou.health.failing",
  not_opened: "needsYou.health.notOpened",
  restarted: "needsYou.health.restarted",
};

/** Why nothing tests a component's work. */
const NO_TEST_COMMAND: Record<NeedsYouCheckItem["checks"]["why"], LocaleKey> = {
  none: "needsYou.checks.none",
  not_tried: "needsYou.checks.notTried",
  try_failed: "needsYou.checks.tryFailed",
};

/** The item's first line, in words. A bot item's owner-only text (the
 * command, the question, the error) is its detail, shown under it. */
export function itemLine(item: NeedsYouItem, botName: string): string {
  if (isSetupItem(item)) return setupNoticeText(item);
  if (isMemoryItem(item)) return t("needsYou.memory.review", { count: item.memory.count });
  if (isHealthItem(item)) {
    const { component, status } = item.health;
    return t(component === "store" && status === "failing" ? "needsYou.health.storeFailing" : HEALTH_LINE[status]);
  }
  // Written by the server in English, like a setup item's engine names.
  if (isWorkspaceItem(item)) return item.workspace.message;
  if (isCheckItem(item)) return t(NO_TEST_COMMAND[item.checks.why], { project: item.checks.project });
  if (isReviewItem(item)) return reviewWaitingLine(item);
  if (isArchiveItem(item)) return t("needsYou.archived.stillOn");
  const bot = botName || t("needsYou.unknownBot");
  switch (item.kind) {
    case "approval": return t("needsYou.line.approval", { bot });
    case "lead_review": return t("needsYou.line.leadReview", { bot });
    case "question": return t("needsYou.line.question", { bot });
    case "discussion": return t("needsYou.line.discussion", { bot });
    case "routine_failed": return t("needsYou.line.routineFailed", { bot });
    case "cut_by_restart": return t(item.text ? "needsYou.line.cutOffUnknown" : "needsYou.line.cutOff", { bot });
    case "closed_by_restart": return t("needsYou.line.closedByRestart", { bot });
    case "result": {
      const review = item.run?.review;
      // L6: work that breaks its brief waits on the owner at any risk, with
      // a review of its own or not, so its line does not speak of risk.
      const breaks = item.run?.accept && item.run.breaks?.length ? BREAKS_LINE[item.run.awaits ?? "none"] : undefined;
      const changed = item.run?.accept && item.run.changedChecks ? ACCEPT_CHANGED[item.run.changedChecks] : undefined;
      const accept = breaks ?? changed ?? (item.run?.accept && review ? ACCEPT_REVIEW[review] : undefined);
      const notReviewed = item.run?.unreviewedFor ? NOT_REVIEWED[item.run.unreviewedFor] : undefined;
      return t(accept ?? notReviewed ?? (review === "passed" && item.run?.reviewerUnknown ? "needsYou.line.reviewPassedUnknown" : review ? RESULT_REVIEW[review] : "needsYou.line.result"), { bot });
    }
    case "run_failed": return t("needsYou.line.runFailed", { bot });
  }
}

/** A review item's line: reviews already held, or (ahead of need) reviews
 * that will wait; with no reviewing role at all, that. */
export function reviewWaitingLine(item: NeedsYouReviewItem): string {
  const { roleId: role, held, ahead, roleMissing, reason } = item.review;
  if (reason !== "no_reviewer") return [t(reason === "no_model" ? "needsYou.review.noModel" : reason === "makers_unknown" ? "needsYou.review.unknownMakers" : "needsYou.review.sameModel", { role, held }), ...(roleMissing ? [t("needsYou.review.roleMissing", { role })] : [])].join(" ");
  const lines = [
    held > 0 ? t("needsYou.review.noReviewer", { role, held }) : t("needsYou.review.willWait", { role, ahead }),
    ...(held > 0 && ahead > 0 ? [t("needsYou.review.alsoAhead", { ahead })] : []),
    ...(roleMissing ? [t("needsYou.review.roleMissing", { role })] : []),
  ];
  return lines.join(" ");
}

/** What a reviewer the owner may bind is told by, as information: the
 * runs of the role its leads gave it, whether it did the held work, and
 * what binding it also changes (the server checked each against today's
 * roles). */
export function reviewerLines(reviewer: NeedsYouReviewer, role: string): string[] {
  const { binding } = reviewer;
  return [
    t("needsYou.review.delegations", { role, count: reviewer.delegations }),
    ...(reviewer.didHeldWork ? [t("needsYou.review.didHeldWork")] : []),
    ...(binding.sessionRole ? [t("needsYou.review.effect.sessionRole", { role })] : []),
    ...(binding.stopsDelegating ? [t("needsYou.review.effect.stopsDelegating")] : []),
    ...(binding.botIdOnly === "as_role" ? [t("needsYou.review.effect.asRole", { role })] : []),
    ...(binding.botIdOnly === "needs_role" ? [t("needsYou.review.effect.needsRole")] : []),
  ];
}

/** Whether the detail is a command (shown in monospace). */
export const detailIsCommand = (item: NeedsYouItem): boolean => item.kind === "approval" || item.kind === "closed_by_restart";

/** The one main action. `decide` answers the card through its request, as
 * its thread's card does; `open` goes to the item's place (an answer to a
 * question or a room discussion is given there, on its own card). */
export type MainAction =
  | { kind: "decide"; threadId: string; requestId: string }
  | { kind: "runAgain"; routineId: string; runId: string }
  | { kind: "answer" }
  | { kind: "settings" }
  | { kind: "openResult" }
  | { kind: "switchOffArchived" }
  | { kind: "acceptReview"; runId: string }
  | { kind: "open" };

export function mainAction(item: NeedsYouItem): MainAction {
  if (isArchiveItem(item)) return { kind: "switchOffArchived" };
  // A review item's Bind is per bot, on its list; its main action opens
  // the roles in Model routing.
  if (isSetupItem(item) || isMemoryItem(item) || isHealthItem(item) || isWorkspaceItem(item) || isCheckItem(item) || isReviewItem(item)) return { kind: "settings" };
  if ((item.kind === "approval" || item.kind === "lead_review") && item.requestId && item.where && item.allowOnce !== false) {
    return { kind: "decide", threadId: item.where.threadId, requestId: item.requestId };
  }
  if (item.kind === "routine_failed" && item.routine) return { kind: "runAgain", ...item.routine };
  if (item.kind === "question" || item.kind === "discussion") return { kind: "answer" };
  // A run's result (UI-07): its conversation, or the run in Model routing
  // when it has none; the plan's "Open result".
  // A high-risk review only the owner may accept (D5): Accept, with a reason.
  if (item.kind === "result" && item.run?.accept) return { kind: "acceptReview", runId: item.run.runId };
  if (item.kind === "result") return { kind: "openResult" };
  return { kind: "open" };
}
