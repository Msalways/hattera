// The check state of a delegated writing run's result (stage 1, slice 1),
// as pure rules: what a round of test commands showed, and which state a
// result gets. The state is set by the server when the result is taken; a
// worker's own words never reach it. Reading the facts and running the
// commands is check-gate.ts's work.
//
// The words for a state are here too, once: what a lead, a reviewer, a
// worker and the owner's notices say about checks is put together from them.
import {
  commandOutcome, noTestRan, NOT_COVERED_KEPT, NOT_EXECUTABLE, NOT_FOUND, ranStartChecks, type CheckedCommand, type CheckRoundState, type CheckState, type LeftOutFile, type LeftOutReason,
  type NoGateReason, type NotCovered, type OwnCheckReason, type OwnChecks, type StartChecks,
} from "../../shared/check-state.ts";
import type { ProjectCommandKind, ProjectCommandView } from "../../shared/projects.ts";
import type { CheckResult } from "./checks.ts";

/** What the rules read of one command's result (checks.ts). */
export type CommandResult = Pick<CheckResult, "kind" | "command" | "outcome" | "exitCode" | "timedOut" | "evidenceId" | "uncovered" | "confined" | "ownChecks" | "onlyChecks" | "startChecks">;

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
export const NO_FILE_FOR_IT = "not run, it was given no changed file";

/** Why the command, which ran, gave no verdict on the work. */
function couldNotRunWhy(result: Pick<CommandResult, "exitCode" | "timedOut">): string {
  if (result.timedOut) return "reached its time limit";
  if (result.exitCode === NOT_FOUND) return `ended with exit ${NOT_FOUND}, usually a missing command`;
  if (result.exitCode === NOT_EXECUTABLE) return `ended with exit ${NOT_EXECUTABLE}, usually a command that may not be executed`;
  return "did not start, or was stopped before it finished";
}

const outcomeOf = (result: CommandResult) => commandOutcome({ ran: result.outcome !== "not-run", exitCode: result.exitCode, timedOut: result.timedOut });

/** How one command ended, in words. */
export function commandText(result: CommandResult): string {
  const outcome = outcomeOf(result);
  if (outcome === "failed") return `failed (exit ${result.exitCode})`;
  return outcome === "could_not_run" ? `could not run (it ${couldNotRunWhy(result)})` : OUTCOMES[outcome];
}

/** Why each file was left out, in words. */
const LEFT_OUT: Record<LeftOutReason, string> = {
  deleted: "deleted", submodule: "a submodule", outside: "outside the command's folder", link: "a link out of the command's folder", name: "its name is not UTF-8",
};
export const leftOutNames = (files: readonly LeftOutFile[]): string[] => files.map((file) => `${file.path} (${LEFT_OUT[file.why]})`);

/** The changed files no command covered, from what each says it does not
 * cover (CheckResult.uncovered). Only a test exercises a file, so a lint or
 * a typecheck beside the tests covers nothing; a round with no test command
 * in it (a merge in a project that has none) is judged by what it has.
 * `unknown` when a command cannot say. */
function notCoveredBy(results: readonly CommandResult[]): NotCovered | "unknown" | null {
  const tests = results.filter((result) => result.kind === "test");
  const [first, ...others] = tests.length ? tests : results;
  if (!first) return null;
  if (!first.uncovered || others.some((result) => !result.uncovered)) return "unknown";
  const left = others.map((result) => new Set(result.uncovered!.map((file) => file.path)));
  const files = first.uncovered.filter((file) => left.every((paths) => paths.has(file.path)));
  return files.length ? { count: files.length, files: files.slice(0, NOT_COVERED_KEPT) } : null;
}

/** What a round of commands on commit `sha` showed. One failure makes it
 * failed; with none, one command that could not run leaves it not run,
 * whatever the others say. When none ran, for want of a file, it says
 * whether the work changed nothing or changed files no command covers. A
 * round that would be a pass is one, when the work changed what judges it,
 * only if the checks it started with passed too; every other state says so
 * beside what it is. */
export function roundState(sha: string, results: readonly CommandResult[]): CheckRoundState {
  const commands = results.map((result): CheckedCommand => ({ kind: result.kind, command: result.command, outcome: outcomeOf(result), evidenceId: result.evidenceId, ...(result.confined ? { confined: true } : {}) }));
  const notCovered = notCoveredBy(results);
  const ownChecks = results.find((result) => result.ownChecks)?.ownChecks;
  const startChecks = results.find((result) => result.startChecks)?.startChecks;
  const own = ownChecks ? { ownChecks } : {};
  const looked = results.find((result) => result.onlyChecks !== undefined);
  const only = looked ? { onlyChecks: looked.onlyChecks! } : {};
  const files = notCovered === "unknown" ? { coverageUnknown: true as const } : notCovered ? { notCovered } : {};
  const has = (outcome: CheckedCommand["outcome"]) => commands.some((command) => command.outcome === outcome);
  if (has("failed")) return { kind: "failed", sha, commands, ...files, ...own };
  if (has("could_not_run")) {
    const reasons = results.filter((result) => outcomeOf(result) === "could_not_run").map((result) => `${result.command} ${couldNotRunWhy(result)}`);
    return { kind: "could_not_run", sha, reason: reasons.join("; "), commands, ...files, ...own };
  }
  if (has("passed")) {
    if (!ownChecks) return { kind: "passed", sha, commands, ...files, ...only, ...(startChecks ? { startChecks } : {}) };
    if (startChecks?.outcome === "passed") return { kind: "passed", sha, commands, ...files, ...only, ownChecks, startChecks };
    if (startChecks?.outcome === "failed") return { kind: "start_checks_failed", sha, commands, ...files, ownChecks, startChecks };
    return { kind: "own_checks_changed", sha, commands, ...files, ownChecks, ...(startChecks ? { startChecks } : {}) };
  }
  return notCovered && notCovered !== "unknown" ? { kind: "not_covered", sha, commands, notCovered, ...own } : { kind: "nothing_to_test", sha, commands, ...own };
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

/** `a, b, and 3 more`: at most `limit` files by name, of `count` in all. */
export function namedFiles(files: readonly string[], limit = NAMED_FILES, count = files.length): string {
  const more = count - Math.min(limit, files.length);
  return more > 0 ? `${files.slice(0, limit).join(", ")}, and ${more} more` : files.join(", ");
}

const OUTCOMES: Record<CheckedCommand["outcome"], string> = { passed: "passed", failed: "failed", could_not_run: "could not run", skipped: NO_FILE_FOR_IT };

/** What the work did to a file that judges it, in words. */
const OWN_CHECK_WORDS: Record<OwnCheckReason, string> = {
  deleted: "test deleted", moved: "test moved", edited: "existing test lines changed or removed", switched_off: "tests switched off",
  command: "says what a check command runs", settings: "a tool's settings for its checks", added: "new, and test tools load it for every test",
  extended: "existing test added to", new: "new test",
};
export const ownCheckNames = (own: OwnChecks): string[] => own.files.map((file) => `${file.path} (${OWN_CHECK_WORDS[file.why]})`);

function startText(start: StartChecks | undefined): string {
  if (start?.outcome === "passed" && !ranStartChecks(start)) return "The code is as it was when the work started, so there was nothing to run again";
  if (start?.outcome === "passed") return "Run again with the checks as they were when the work started, it passes them";
  if (start?.outcome === "failed") {
    const failed = start.commands.filter((command) => command.outcome === "failed").map((command) => `${command.kind} (${command.command})${command.evidenceId ? `, evidence ${command.evidenceId}` : ""}`);
    return `Run again with the checks as they were when the work started, it does not pass or does not build: ${failed.join("; ")}. A reviewer or the owner says which is right`;
  }
  return `${start ? `Run again with the checks as they were when the work started, it gave no verdict: ${start.reason ?? "not known why"}. ` : ""}Commands that exit clean are no proof of the work until someone has looked at that`;
}

/** What the work did to its own checks, and what the ones it started with say
 * of it. */
export const ownChecksText = (own: OwnChecks, start: StartChecks | undefined, reviewed = false): string => `${own.unread !== undefined
  ? `Hattera could not tell whether this work changed what judges it: ${own.unread}`
  : `this work changed what judges it: ${namedFiles(ownCheckNames(own), NAMED_FILES, own.count)}`}. ${startText(start)}${reviewed ? ". Another bot than its maker has read it and says it is right" : ""}`;

function roundWords(state: CheckRoundState): string {
  const commands = state.commands.map((command) =>
    `${command.kind} (${command.command}) ${OUTCOMES[command.outcome]}${command.confined ? " in the sandbox" : ""}${command.evidenceId ? `, evidence ${command.evidenceId}` : ""}`);
  const left = "notCovered" in state ? state.notCovered : undefined;
  return [
    ...(commands.length ? [`Hattera's run${state.sha ? ` on commit ${state.sha.slice(0, 12)}` : ""}: ${commands.join("; ")}`] : []),
    ...(left ? [`${left.count === 1 ? "1 changed file was" : `${left.count} changed files were`} not covered: ${namedFiles(leftOutNames(left.files), NAMED_FILES, left.count)}`] : []),
    ...("ownChecks" in state && state.ownChecks ? [ownChecksText(state.ownChecks, "startChecks" in state ? state.startChecks : undefined, "reviewed" in state && state.reviewed === true)] : []),
  ].map((part) => `. ${part}`).join("");
}

/** The state in a few words, without the commands behind it. A pass that
 * leaves commands unrun or changed files uncovered says how many, and one
 * no test had a part in says that: a clean lint is not a tested change. */
export function checkStateWords(state: CheckState): string {
  switch (state.kind) {
    case "passed": {
      const skipped = state.commands.filter((command) => command.outcome === "skipped").length;
      const less = [
        ...(skipped ? [`${skipped} of ${state.commands.length} commands not run`] : []),
        ...(noTestRan(state.commands) ? ["no test command ran"] : []),
        ...(state.notCovered ? [`changed files not covered: ${state.notCovered.count}`] : []),
        ...(state.ownChecks ? [`it changed its own checks${state.startChecks && !ranStartChecks(state.startChecks) ? " and no other code" : " and passes those it started with"}, files: ${state.ownChecks.count}`] : []),
        ...(state.coverageUnknown ? ["which changed files are covered is not known"] : []),
      ];
      return less.length ? `passed (${less.join("; ")})` : "passed";
    }
    case "failed": return "failed";
    case "start_checks_failed": return state.reviewed ? "checks changed, reviewed; it does not pass the checks it started with" : "not passed: it does not pass the checks it started with";
    case "own_checks_changed":
      if (state.reviewed) return state.ownChecks.unread !== undefined ? "reviewed: it was not known whether the work changed its own checks" : `checks changed, reviewed (${state.ownChecks.count})`;
      return state.ownChecks.unread !== undefined ? "no verdict: not known whether the work changed its own checks" : `no verdict: the work changed its own checks (${state.ownChecks.count})`;
    case "nothing_to_test": return "not run: nothing to test";
    case "not_covered": return "unchecked: changes not covered";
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

/** The state alone, for a list with one line per run: no reason, no command. */
export function checkStateShort(state: CheckState): string {
  if (state.kind === "could_not_run") return "check state: not run: could not run";
  if (state.kind === "no_test_command" && (state.why ?? "none") !== "none") return "check state: unchecked: no test command in use";
  return `check state: ${checkStateWords(state)}`;
}

/** What checks that ran say about a commit they did not run on as it is. */
export const noVerdictText = (why: string): string => `no verdict on this commit: ${why}`;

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
