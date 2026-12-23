// How a delegated writing run's result was checked (stage 1, slice 1): one
// typed value, set by the server alone when a result is taken, never by the
// worker. A state belongs to the commit it names (`sha`), and it is never
// better than what Hattera itself saw there
// (server/workspaces/check-state.ts derives it).
import type { ProjectCommandKind } from "./projects.ts";

/** One command of the project, as the state names it. `could_not_run`: it
 * did not start, or was stopped before it finished. `skipped`: it takes the
 * changed files and none were left, so it was not started. */
export interface CheckedCommand {
  kind: ProjectCommandKind;
  /** The command as displayed. */
  command: string;
  outcome: "passed" | "failed" | "could_not_run" | "skipped";
  /** The evidence row with its full output; left out when it did not run. */
  evidenceId?: string;
}

/** What one round of the project's test commands showed on one commit. */
export type CheckRoundState =
  | { kind: "passed" | "failed"; sha: string; commands: CheckedCommand[]; skippedFiles?: string[] }
  /** No changed file was left for the commands. */
  | { kind: "nothing_to_test"; sha: string; commands: CheckedCommand[]; skippedFiles?: string[] }
  | { kind: "could_not_run"; sha: string | null; reason: string; commands: CheckedCommand[]; skippedFiles?: string[] };

export type CheckState =
  | CheckRoundState
  /** Not run: a partial or failed result with no earlier evidence. */
  | { kind: "unfinished" }
  /** Not run: the run ended without a result. */
  | { kind: "no_result" }
  /** Unchecked: the project has no test command that is a gate. */
  | { kind: "no_test_command" }
  /** Unchecked: the run worked in a folder, not in a work copy of its own. */
  | { kind: "no_work_copy" }
  /** Unchecked: the folder is not a registered project. */
  | { kind: "not_a_project" };

export type CheckStateKind = CheckState["kind"];
