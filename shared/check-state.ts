// How a delegated writing run's result was checked (stage 1, slice 1): one
// typed value, set by the server alone when a result is taken, never by the
// worker. A state belongs to the commit it names (`sha`), and it is never
// better than what Hattera itself saw there
// (server/workspaces/check-state.ts derives it).
import type { ProjectCommandKind } from "./projects.ts";

/** One command of the project, as the state names it. `could_not_run`: it
 * did not start, or was stopped before it finished. `skipped`: it takes the
 * changed files and none were left, so it was not started; its evidence row
 * says so too (`evidence.ran`, 0093). */
export interface CheckedCommand {
  kind: ProjectCommandKind;
  /** The command as displayed. */
  command: string;
  outcome: "passed" | "failed" | "could_not_run" | "skipped";
  /** The command's evidence row. A state kept before both came together has
   * none for a skipped command. */
  evidenceId?: string;
  /** Hattera ran it in the project's sandbox. */
  confined?: true;
}

/** What a shell exits with when it could not start a command. A command may
 * exit with either for a reason of its own (a test runner that exits with
 * its failure count), so the words say "usually". */
export const NOT_EXECUTABLE = 126;
export const NOT_FOUND = 127;

/** How a command ended, from what its evidence row holds: the one rule, for
 * the server and the owner's views. A time out, a command that did not
 * start and one the shell could not start gave no verdict on the work. */
export function commandOutcome(row: { ran: boolean; exitCode: number | null; timedOut: boolean }): CheckedCommand["outcome"] {
  if (!row.ran) return "skipped";
  if (row.timedOut || row.exitCode === null || row.exitCode === NOT_FOUND || row.exitCode === NOT_EXECUTABLE) return "could_not_run";
  return row.exitCode === 0 ? "passed" : "failed";
}

/** Why a changed file was not given to a command that takes them: it was
 * `deleted`, is a `submodule`, lies `outside` the command's folder, is a
 * `link` out of it (or to nothing), or its `name` is not UTF-8. */
export const LEFT_OUT_REASONS = ["deleted", "submodule", "outside", "link", "name"] as const;
export type LeftOutReason = (typeof LEFT_OUT_REASONS)[number];
export interface LeftOutFile {
  /** Relative to the component's root. */
  path: string;
  why: LeftOutReason;
}

/** Changed files no command of a round covered: how many, and the first
 * NOT_COVERED_KEPT of them. Test commands decide it. One that does not take
 * the changed files covers those in its folder. */
export interface NotCovered {
  count: number;
  files: LeftOutFile[];
}
export const NOT_COVERED_KEPT = 50;

/** Whether commands ran, and no test was among them. */
export const noTestRan = (commands: readonly CheckedCommand[]): boolean =>
  commands.some((command) => command.outcome !== "skipped") && !commands.some((command) => command.kind === "test" && command.outcome !== "skipped");

/** What one round of the project's test commands showed on one commit.
 * `coverageUnknown`: Hattera could not find out what changed, so which files
 * a command covers is not known. */
export type CheckRoundState =
  | { kind: "passed" | "failed"; sha: string; commands: CheckedCommand[]; notCovered?: NotCovered; coverageUnknown?: true }
  /** The work changed no file at all, so there was nothing for a command
   * that takes the changed files. */
  | { kind: "nothing_to_test"; sha: string; commands: CheckedCommand[] }
  /** Unchecked: files changed, and none could be given to a command. A
   * deletion can break what is left, so this is never "nothing to test". */
  | { kind: "not_covered"; sha: string; commands: CheckedCommand[]; notCovered: NotCovered }
  | { kind: "could_not_run"; sha: string | null; reason: string; commands: CheckedCommand[]; notCovered?: NotCovered; coverageUnknown?: true };

/** Why no command of a project's checks its work: it has `none`, or it has
 * some and none is in use, since a command is used once it has passed a try
 * on the default branch: `not_tried`, or `try_failed` when a try of one did
 * not pass. */
export const NO_GATE_REASONS = ["none", "not_tried", "try_failed"] as const;
export type NoGateReason = (typeof NO_GATE_REASONS)[number];

export type CheckState =
  | CheckRoundState
  /** Not run: a partial or failed result with no earlier evidence. */
  | { kind: "unfinished" }
  /** Not run: the run ended without a result. */
  | { kind: "no_result" }
  /** Unchecked: the project has no test command in use. `why` is missing on
   * a state kept before the reasons were told apart. */
  | { kind: "no_test_command"; why?: NoGateReason }
  /** Unchecked: the run worked in a folder, not in a work copy of its own. */
  | { kind: "no_work_copy" }
  /** Unchecked: the folder is not a registered project. */
  | { kind: "not_a_project" };

export type CheckStateKind = CheckState["kind"];
