// How a delegated run's work was checked, in the owner's words: the state
// itself, and what stands behind it (the commands that ran, the commit, the
// files left out). The server sets the state (shared/check-state.ts).
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { noTestRan, ranStartChecks, type CheckedCommand, type CheckState, type CheckStateKind, type LeftOutFile, type OwnCheckFile } from "../../shared/check-state";

const STATE_KEYS: Record<CheckStateKind, LocaleKey> = {
  passed: "checkState.passed",
  failed: "checkState.failed",
  start_checks_failed: "checkState.startChecksFailed",
  own_checks_changed: "checkState.ownChecksChanged",
  nothing_to_test: "checkState.nothingToTest",
  not_covered: "checkState.notCovered",
  could_not_run: "checkState.couldNotRun",
  unfinished: "checkState.unfinished",
  no_result: "checkState.noResult",
  no_test_command: "checkState.noTestCommand",
  no_work_copy: "checkState.noWorkCopy",
  not_a_project: "checkState.notAProject",
};

const OUTCOME_KEYS: Record<CheckedCommand["outcome"], LocaleKey> = {
  passed: "checkState.outcome.passed",
  failed: "checkState.outcome.failed",
  could_not_run: "checkState.outcome.couldNotRun",
  skipped: "checkState.outcome.skipped",
};

/** A changed file no command was given, and why. */
export const leftOutText = (file: LeftOutFile): string => t("checkState.leftOut", { file: file.path, why: t(`checkState.leftOut.${file.why}`) });

/** A file that judges the work and was changed by it, and how. */
const ownCheckText = (file: OwnCheckFile): string => t("checkState.leftOut", { file: file.path, why: t(`checkState.ownChecks.${file.why}`) });

export function checkStateLabel(state: CheckState): string {
  if (state.kind === "no_test_command" && state.why === "not_tried") return t("checkState.noTestCommand.notTried");
  if (state.kind === "no_test_command" && state.why === "try_failed") return t("checkState.noTestCommand.tryFailed");
  if ((state.kind === "own_checks_changed" || state.kind === "start_checks_failed") && state.reviewed) return t("checkState.ownChecksReviewed");
  if (state.kind === "own_checks_changed" && state.ownChecks.unread !== undefined) return t("checkState.ownChecksUnread");
  if (state.kind === "passed") {
    const skipped = state.commands.filter((command) => command.outcome === "skipped").length;
    const less = [
      ...(skipped ? [t("checkState.less.commands", { skipped, total: state.commands.length })] : []),
      ...(noTestRan(state.commands) ? [t("checkState.less.noTest")] : []),
      ...(state.notCovered ? [t("checkState.less.files", { count: state.notCovered.count })] : []),
      ...(state.ownChecks ? [t(state.startChecks && !ranStartChecks(state.startChecks) ? "checkState.less.onlyChecks" : "checkState.less.startChecks")] : []),
      ...(state.coverageUnknown ? [t("checkState.less.unknown")] : []),
    ];
    if (less.length) return t("checkState.passedLess", { less: less.join("; ") });
  }
  return state.kind === "could_not_run" ? t(STATE_KEYS[state.kind], { reason: state.reason }) : t(STATE_KEYS[state.kind]);
}

/** One line per command that stands behind the state, then the commit and
 * the files left out; none for a state no command is behind. */
export function checkStateDetails(state: CheckState): string[] {
  if (!("commands" in state)) return [];
  const left = "notCovered" in state ? state.notCovered : undefined;
  const own = "ownChecks" in state ? state.ownChecks : undefined;
  const start = "startChecks" in state ? state.startChecks : undefined;
  return [
    ...(own?.files.length ? [t("checkState.ownChecksFiles", { count: own.count, files: `${own.files.map(ownCheckText).join(", ")}${own.count > own.files.length ? ", …" : ""}` })] : []),
    ...(own ? [own.unread !== undefined ? t("checkState.ownChecksWhy", { reason: own.unread }) : "reviewed" in state && state.reviewed ? t("checkState.ownChecksReviewPassed") : start?.outcome === "passed" ? t(ranStartChecks(start) ? "checkState.startChecks.passed" : "checkState.startChecks.nothingToRun") : start?.outcome === "failed" ? t("checkState.startChecks.failed") : t("checkState.ownChecksMeaning")] : []),
    ...(start?.reason ? [t("checkState.startChecks.noVerdict", { reason: start.reason })] : []),
    ...state.commands.map((command) => t("checkState.command", { kind: command.kind, command: command.command, outcome: `${t(OUTCOME_KEYS[command.outcome])}${command.confined ? ` ${t("checkState.inSandbox")}` : ""}` })),
    ...(state.sha && state.commands.length ? [t("checkState.commit", { commit: state.sha.slice(0, 12) })] : []),
    ...(left ? [t("checkState.notCoveredFiles", { count: left.count, files: `${left.files.map(leftOutText).join(", ")}${left.count > left.files.length ? ", …" : ""}` })] : []),
  ];
}
