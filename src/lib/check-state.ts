// How a delegated run's work was checked, in the owner's words: the state
// itself, and what stands behind it (the commands that ran, the commit, the
// files left out). The server sets the state (shared/check-state.ts).
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import type { CheckedCommand, CheckState, CheckStateKind } from "../../shared/check-state";

const STATE_KEYS: Record<CheckStateKind, LocaleKey> = {
  passed: "checkState.passed",
  failed: "checkState.failed",
  nothing_to_test: "checkState.nothingToTest",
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

export function checkStateLabel(state: CheckState): string {
  if (state.kind === "no_test_command" && state.why === "not_tried") return t("checkState.noTestCommand.notTried");
  if (state.kind === "no_test_command" && state.why === "try_failed") return t("checkState.noTestCommand.tryFailed");
  if (state.kind === "passed") {
    const skipped = state.commands.filter((command) => command.outcome === "skipped").length;
    if (skipped) return t("checkState.passedSome", { skipped, total: state.commands.length });
  }
  return state.kind === "could_not_run" ? t(STATE_KEYS[state.kind], { reason: state.reason }) : t(STATE_KEYS[state.kind]);
}

/** One line per command that stands behind the state, then the commit and
 * the files left out; none for a state no command is behind. */
export function checkStateDetails(state: CheckState): string[] {
  if (!("commands" in state)) return [];
  return [
    ...state.commands.map((command) => t("checkState.command", { kind: command.kind, command: command.command, outcome: t(OUTCOME_KEYS[command.outcome]) })),
    ...(state.sha && state.commands.length ? [t("checkState.commit", { commit: state.sha.slice(0, 12) })] : []),
    ...(state.skippedFiles?.length ? [t("checkState.skippedFiles", { files: state.skippedFiles.join(", ") })] : []),
  ];
}
