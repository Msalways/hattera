// The check state of a delegated writing run's result (stage 1, slice 1),
// as pure rules: what a round of test commands showed, and which state a
// result gets. The state is set by the server when the result is taken; a
// worker's own words never reach it. Reading the facts and running the
// commands is check-gate.ts's work.
//
// The words for a state are here too, once: what a lead, a reviewer, a
// worker and the owner's notices say about checks is put together from them.
import type { CheckedCommand, CheckRoundState, CheckState, NoGateReason } from "../../shared/check-state.ts";
import type { ProjectCommandKind, ProjectCommandView } from "../../shared/projects.ts";
import type { CheckResult } from "./checks.ts";

/** What the rules read of one command's result (checks.ts). */
export type CommandResult = Pick<CheckResult, "kind" | "command" | "outcome" | "exitCode" | "timedOut" | "evidenceId" | "skippedFiles">;

/** Why none of the commands (of these kinds) is in use, or null when one is. */
export function noGate(commands: readonly ProjectCommandView[], kinds?: readonly ProjectCommandKind[]): NoGateReason | null {
  const asked = commands.filter((command) => !kinds || kinds.includes(command.kind));
  if (asked.some((command) => command.gate)) return null;
  if (asked.length === 0) return "none";
  return asked.some((command) => command.lastTry !== null) ? "try_failed" : "not_tried";
}

/** The same in words; `what` is the kind of command, or "check" for any. */
export function noGateText(why: NoGateReason, what: string): string {
  if (why === "none") return `no ${what} command`;
  return `no ${what} command in use: ${why === "not_tried" ? "the project's are not tried yet on the default branch" : "the last try on the default branch did not pass"}`;
}

/** Why a command that takes the changed files was not run, in words. */
export const NO_FILE_FOR_IT = "not run, no changed file for it";

/** What a shell exits with when it could not start a command. A command may
 * exit with either for a reason of its own (a test runner that exits with
 * its failure count), so the words say "usually", and the output is in the
 * evidence. */
const NOT_EXECUTABLE = 126;
const NOT_FOUND = 127;

/** Why the command gives no verdict on the work, or null when it does. */
function couldNotRun(result: CommandResult): string | null {
  if (result.timedOut) return `${result.command} reached its time limit`;
  if (result.exitCode === null) return `${result.command} did not start, or was stopped before it finished`;
  if (result.exitCode === NOT_FOUND) return `${result.command} ended with exit ${NOT_FOUND}, usually a missing command`;
  if (result.exitCode === NOT_EXECUTABLE) return `${result.command} ended with exit ${NOT_EXECUTABLE}, usually a command that may not be executed`;
  return null;
}

function checkedCommand(result: CommandResult): CheckedCommand {
  const { kind, command, evidenceId } = result;
  const outcome = result.outcome === "not-run" ? "skipped" : result.outcome === "failed" && couldNotRun(result) !== null ? "could_not_run" : result.outcome;
  return { kind, command, outcome, evidenceId };
}

/** What a round of commands on commit `sha` showed. One failure makes it
 * failed; with none, one command that could not run leaves it not run,
 * whatever the others say. */
export function roundState(sha: string, results: readonly CommandResult[]): CheckRoundState {
  const commands = results.map(checkedCommand);
  const skipped = [...new Set(results.flatMap((result) => result.skippedFiles ?? []))];
  const files = skipped.length ? { skippedFiles: skipped } : {};
  const has = (outcome: CheckedCommand["outcome"]) => commands.some((command) => command.outcome === outcome);
  if (has("failed")) return { kind: "failed", sha, commands, ...files };
  if (has("could_not_run")) {
    const reasons = results.flatMap((result) => (result.outcome === "failed" ? couldNotRun(result) ?? [] : []));
    return { kind: "could_not_run", sha, reason: reasons.join("; "), commands, ...files };
  }
  if (has("passed")) return { kind: "passed", sha, commands, ...files };
  return { kind: "nothing_to_test", sha, commands, ...files };
}

/** What is known about a run when its result is taken. */
export interface CheckFacts {
  /** The result taken: its status and the commit it is stamped with. Null
   * when the run ended without one. */
  result: { status: string; sha: string | null } | null;
  /** The run worked for a registered project. */
  project: boolean;
  /** It worked in a work copy of its own. */
  workCopy: boolean;
  /** Why the project has no test command in use; null when it has one. */
  noTestCommand: NoGateReason | null;
  /** The run's latest round of test commands on the stamped commit. */
  round: CheckRoundState | null;
  /** Why Hattera did not run the tests on this result, when it tried. */
  notRun?: string;
}

/** The one state of a writing run's result. Total: every result, and every
 * end without one, gets exactly one state. */
export function checkState(facts: CheckFacts): CheckState {
  const { result, round } = facts;
  if (result === null) return { kind: "no_result" };
  if (!facts.project) return { kind: "not_a_project" };
  if (!facts.workCopy) return { kind: "no_work_copy" };
  // Evidence speaks for its own commit only, and before anything else.
  if (round !== null && result.sha !== null && round.sha === result.sha) return round;
  if (facts.noTestCommand !== null) return { kind: "no_test_command", why: facts.noTestCommand };
  if (facts.notRun !== undefined) return { kind: "could_not_run", sha: result.sha, reason: facts.notRun, commands: [] };
  if (result.status === "unstructured") return { kind: "no_result" };
  // The gate runs before a done is taken, so this is a test command added
  // since: said as it is, never as a pass.
  if (result.status === "done" || result.status === "done_unverified") {
    return { kind: "could_not_run", sha: result.sha, reason: "no test run is recorded for this commit", commands: [] };
  }
  return { kind: "unfinished" };
}

/** Files a line names before it only counts them. */
const NAMED_FILES = 8;

/** `a, b, and 3 more`: at most `limit` files by name. */
export function namedFiles(files: readonly string[], limit = NAMED_FILES): string {
  const more = files.length - limit;
  return more > 0 ? `${files.slice(0, limit).join(", ")}, and ${more} more` : files.join(", ");
}

const OUTCOMES: Record<CheckedCommand["outcome"], string> = { passed: "passed", failed: "failed", could_not_run: "could not run", skipped: NO_FILE_FOR_IT };

function roundWords(state: CheckRoundState): string {
  const commands = state.commands.map((command) =>
    `${command.kind} (${command.command}) ${OUTCOMES[command.outcome]}${command.evidenceId ? `, evidence ${command.evidenceId}` : ""}`);
  return [
    ...(commands.length ? [`Hattera's test run${state.sha ? ` on commit ${state.sha.slice(0, 12)}` : ""}: ${commands.join("; ")}`] : []),
    ...(state.skippedFiles?.length ? [`files left out: ${namedFiles(state.skippedFiles)}`] : []),
  ].map((part) => `. ${part}`).join("");
}

/** The state in a few words, without the commands behind it. A pass that
 * leaves some commands unrun says how many. */
export function checkStateWords(state: CheckState): string {
  switch (state.kind) {
    case "passed": {
      const skipped = state.commands.filter((command) => command.outcome === "skipped").length;
      return skipped ? `passed (${skipped} of ${state.commands.length} commands not run)` : "passed";
    }
    case "failed": return "failed";
    case "nothing_to_test": return "not run: nothing to test";
    case "could_not_run": return `not run: could not run (${state.reason})`;
    case "unfinished": return "not run: the work did not finish";
    case "no_result": return "not run: no result";
    case "no_test_command": return `unchecked: ${noGateText(state.why ?? "none", "test")}`;
    case "no_work_copy": return "unchecked: no work copy";
    case "not_a_project": return "unchecked: not a project";
  }
}

/** The state in words, as a lead reads it: what it is, then the commands,
 * the commit and the files left out. */
export const checkStateText = (state: CheckState): string => `${checkStateWords(state)}${"commands" in state ? roundWords(state) : ""}`;

/** The line of a report that carries the state. */
export const checkStateLine = (state: CheckState) => `check state: ${checkStateText(state)}`;

/** The states of several runs on one line, runs alike named together; empty
 * when none has one (runs that write nothing). */
export function checkStatesLine(runs: readonly { id: string; state: CheckState | null }[]): string {
  const alike = new Map<string, string[]>();
  for (const { id, state } of runs) {
    if (state === null) continue;
    const words = checkStateText(state);
    alike.set(words, [...(alike.get(words) ?? []), id]);
  }
  if (alike.size === 0) return "";
  if (alike.size === 1) return `check state: ${[...alike.keys()][0]!}`;
  return `check state: ${[...alike].map(([words, ids]) => `run ${ids.join(", ")} ${words}`).join(" | ")}`;
}
