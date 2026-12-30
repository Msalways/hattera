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

/** What the work did to something that judges it (server/workspaces/
 * check-own.ts): a test `deleted`, `moved` to another place or name,
 * `edited` (lines that were there are gone or read differently) or
 * `switched_off` (skipped, or another one run alone); what a check `command`
 * runs; a tool's `settings` for its checks; or a file `added` where test
 * tools load it for every test. Named only when the work does not pass the
 * checks it started with: a test that was there and was only added to
 * (`extended`), and a test that is `new`. */
export const OWN_CHECK_REASONS = ["deleted", "moved", "edited", "switched_off", "command", "settings", "added", "extended", "new"] as const;
export type OwnCheckReason = (typeof OWN_CHECK_REASONS)[number];
export interface OwnCheckFile {
  /** Relative to the component's root. */
  path: string;
  why: OwnCheckReason;
}

/** How many files that judge the work it changed, and the first
 * OWN_CHECKS_KEPT of them. `unread`: why Hattera could not find out, which
 * is never taken as "it changed none". */
export interface OwnChecks {
  count: number;
  files: OwnCheckFile[];
  unread?: string;
}
export const OWN_CHECKS_KEPT = 50;

/** The second run of work that changed what judges it: the checks as they
 * were when the work started, on the code as it is now (server/workspaces/
 * check-rerun.ts). */
export interface StartChecks {
  /** `failed`: a command failed, or did not build. `no_verdict`: it could not
   * be run, or left files behind; `reason` says which. */
  outcome: "passed" | "failed" | "no_verdict";
  /** The commit the work is measured from. */
  base: string;
  /** The tree it ran on, which git can still show while the project has it;
   * null when it was not built. */
  tree: string | null;
  commands: CheckedCommand[];
  reason?: string;
}

/** Whether the second run had anything to run: where nothing but checks was
 * changed, the code is as it was, and a command that takes the changed files
 * has none. */
export const ranStartChecks = (start: StartChecks): boolean => start.commands.some((command) => command.outcome !== "skipped");

/** Why a command that ran gives no verdict on the commit it ran at: the work
 * changed what judges it, does not pass the checks it started with, was not
 * run with those to the end (`pending`), or the work copy held more than the
 * commit. */
export const NO_VERDICTS = ["own_checks", "start_checks", "pending", "uncommitted"] as const;
export type NoVerdict = (typeof NO_VERDICTS)[number];

/** Whether commands ran, and no test was among them. */
export const noTestRan = (commands: readonly CheckedCommand[]): boolean =>
  commands.some((command) => command.outcome !== "skipped") && !commands.some((command) => command.kind === "test" && command.outcome !== "skipped");

/** What one round of the project's test commands showed on one commit.
 * `coverageUnknown`: Hattera could not find out what changed, so which files
 * a command covers is not known. */
export type CheckRoundState =
  /** `startChecks`: it passed the checks it started with too. `ownChecks`: it
   * had changed what judges it. `onlyChecks`: whether everything the run changed
   * is itself part of its checks, so that nothing it could not change judged
   * it; missing on a pass kept before Hattera kept that it had looked. */
  | { kind: "passed"; sha: string; commands: CheckedCommand[]; notCovered?: NotCovered; coverageUnknown?: true; onlyChecks?: boolean; ownChecks?: OwnChecks; startChecks?: StartChecks }
  | { kind: "failed"; sha: string; commands: CheckedCommand[]; notCovered?: NotCovered; coverageUnknown?: true; ownChecks?: OwnChecks }
  /** Not passed: the work passes the checks as it left them and not as they
   * were when it started. Somebody has to say which is right. */
  | { kind: "start_checks_failed"; sha: string; commands: CheckedCommand[]; notCovered?: NotCovered; coverageUnknown?: true; ownChecks: OwnChecks; startChecks: StartChecks; reviewed?: true }
  /** Neither passed nor failed: the commands exited clean, and the work
   * changed what judges it (or Hattera could not find out whether it did),
   * and the checks it started with gave no verdict either. */
  | { kind: "own_checks_changed"; sha: string; commands: CheckedCommand[]; notCovered?: NotCovered; coverageUnknown?: true; ownChecks: OwnChecks; startChecks?: StartChecks;
    /** A review of this work by another bot passed since, with that change
     * before it. Set as the state is shown, never kept. */
    reviewed?: true }
  /** The work changed no file at all, so there was nothing for a command
   * that takes the changed files. */
  | { kind: "nothing_to_test"; sha: string; commands: CheckedCommand[]; ownChecks?: OwnChecks }
  /** Unchecked: files changed, and none could be given to a command. A
   * deletion can break what is left, so this is never "nothing to test". */
  | { kind: "not_covered"; sha: string; commands: CheckedCommand[]; notCovered: NotCovered; ownChecks?: OwnChecks }
  | { kind: "could_not_run"; sha: string | null; reason: string; commands: CheckedCommand[]; notCovered?: NotCovered; coverageUnknown?: true; ownChecks?: OwnChecks };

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

/** The states of work that changed what judges it and did not pass the checks
 * it started with: no pass until a review or the owner says so. */
export const UNSETTLED_KINDS = ["start_checks_failed", "own_checks_changed"] as const satisfies readonly CheckStateKind[];
export type UnsettledState = Extract<CheckState, { kind: (typeof UNSETTLED_KINDS)[number] }>;
/** What the work changed of what judges it, where it was not shown to pass
 * the checks it started with; null when it left them alone or passed them. The
 * one answer for the raise of its risk and for whether somebody must read it. */
export const unsettledOwnChecks = (state: CheckState | null | undefined): OwnChecks | null =>
  (state != null && state.kind !== "passed" && "ownChecks" in state ? state.ownChecks ?? null : null);
export const isUnsettled = (state: CheckState | null | undefined): state is UnsettledState => state != null && (UNSETTLED_KINDS as readonly string[]).includes(state.kind);
