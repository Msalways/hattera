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
}

/** What one round of the project's test commands showed on one commit. */
export type CheckRoundState =
  | { kind: "passed" | "failed"; sha: string; commands: CheckedCommand[]; skippedFiles?: string[] }
  /** No changed file was left for the commands. */
  | { kind: "nothing_to_test"; sha: string; commands: CheckedCommand[]; skippedFiles?: string[] }
  | { kind: "could_not_run"; sha: string | null; reason: string; commands: CheckedCommand[]; skippedFiles?: string[] };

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
