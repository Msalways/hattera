// The second run: work that touched what judges it is run once more with the
// checks exactly as they were when it started, on the code as it is now. What
// judges it is what check-own.ts knows as such: changed, it is put back;
// deleted, it is there again; added, it is left out, since a new file can
// change what an old test does. New tests were judged by the first run.
//
// - Its commit is built from the work's own by git alone, in an index of its
//   own, and opened as a try's work copy is (try-commands.ts): made and set up
//   anew, and discarded with its branch afterwards. The worker's copy is not
//   touched, and nothing installed there is used.
// - It passes only as a "done" would: every command that ran exited clean, one
//   did, and the copy held that commit and nothing else before and after.
// - What it ends with follows from its tree, the commands, their filter and
//   the sandbox, so a pass serves every later ask with the same. A failure is
//   kept for the record and run again when asked again, as a first run is; no
//   verdict is never kept.
// - A command that takes the changed files gets those of the work, without
//   the ones put back.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { commandOutcome, type CheckedCommand, type StartChecks } from "../../shared/check-state.ts";
import { CHANGED_FILES_ARG, type ProjectCommand, type ProjectComponentView } from "../../shared/projects.ts";
import { ulid } from "../hdb/ulid.ts";
import type { ChangedFile } from "./changed-files.ts";
import type { CheckRequest, CheckResult } from "./checks.ts";
import { runGit, type GitIdentity } from "./git.ts";
import { GIT_WORKTREE_KIND, RERUN_KEY, TRY_BRANCH_PREFIX, type GitKind, type Uncommitted } from "./git-kind.ts";
import type { WorkCopyGit } from "./own-git.ts";
import type { Workspace, WorkspaceStore } from "./workspaces.ts";

/** Whose version of each file that judges the work is taken: the commit, or
 * null for none. */
export type PutBack = ReadonlyMap<string, string | null>;

export interface RerunDeps {
  workspaces: Pick<WorkspaceStore, "list">;
  gitKind: Pick<GitKind, "withGit" | "create" | "uncommitted" | "discardTry">;
  run(request: CheckRequest): Promise<CheckResult[]>;
  kept: StartCheckStore;
  /** Work the answer does not wait for. */
  later(work: Promise<void>): void;
}

/** It is thrown away with its work copy. */
const IDENTITY: GitIdentity = { name: "Hattera", email: "checks@hattera.invalid" };
const PATHS_AT_ONCE = 200;

/** A commit on `head` with `putBack` done, and its tree. */
export async function buildCommit(git: WorkCopyGit, head: string, putBack: PutBack): Promise<{ commit: string; tree: string }> {
  const folder = await mkdtemp(join(tmpdir(), "hattera-rerun-"));
  try {
    const options = git.options({ env: { GIT_INDEX_FILE: join(folder, "index") } });
    await runGit(git.gitDir, ["read-tree", head], options);
    const nobody = "0".repeat(head.length);
    const entries: string[] = [...putBack.keys()].map((path) => `0 ${nobody}\t${path}\0`);
    const from = new Map<string, string[]>();
    for (const [path, commit] of putBack) if (commit !== null) from.set(commit, [...(from.get(commit) ?? []), path]);
    for (const [commit, paths] of from) {
      for (let at = 0; at < paths.length; at += PATHS_AT_ONCE) {
        const listed = await runGit(git.gitDir, ["ls-tree", "--full-tree", "-z", commit, "--", ...paths.slice(at, at + PATHS_AT_ONCE).map((path) => `:(literal)${path}`)], options);
        for (const entry of listed.split("\0").filter(Boolean)) {
          const [mode, , object] = entry.slice(0, entry.indexOf("\t")).split(" ");
          entries.push(`${mode} ${object}${entry.slice(entry.indexOf("\t"))}\0`);
        }
      }
    }
    await runGit(git.gitDir, ["update-index", "-z", "--index-info"], { ...options, input: entries.join("") });
    const tree = (await runGit(git.gitDir, ["write-tree"], options)).trim();
    const commit = (await runGit(git.gitDir, ["commit-tree", tree, "-p", head, "-m", "the work with the checks it started with"], { ...options, identity: IDENTITY })).trim();
    return { commit, tree };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

const besides = (held: Uncommitted): string[] => [...held.tracked, ...held.untracked, ...(held.merging ? ["MERGE_HEAD"] : [])];
const some = (files: readonly string[]) => `${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}`;

/** What decides how a second run ends, beside its tree: all of it Hattera's. */
export interface RerunInputs {
  commands: readonly ProjectCommand[];
  filter: string | null;
  sandbox: ProjectComponentView["sandbox"];
  /** The files a command that takes the changed ones is given; null when
   * none does. */
  changed: readonly ChangedFile[] | null;
}

interface Kept {
  id: string;
  outcome: "passed" | "failed";
  results: CheckResult[];
}

/** Second runs that passed or failed, kept with what decides them (0098). */
export interface StartCheckStore {
  /** The latest pass; a failure is never served again. */
  find(workspace: Pick<Workspace, "projectId" | "componentId">, tree: string, inputs: RerunInputs): Kept | null;
  keep(workspace: Pick<Workspace, "projectId" | "componentId">, tree: string, inputs: RerunInputs, outcome: Kept["outcome"], results: readonly CheckResult[]): string;
}

const inputText = ({ commands, filter, sandbox, changed }: RerunInputs): string => JSON.stringify({
  commands: commands.map(({ kind, cmd, cwdRel, timeoutMs }) => ({ kind, cmd, cwdRel, timeoutMs: timeoutMs ?? null })), filter,
  sandbox: Object.entries(sandbox).sort(([a], [b]) => (a < b ? -1 : 1)), changed: changed?.map(({ path, absent, leadsTo }) => [path, absent, leadsTo ?? null]) ?? null,
});

export function createStartCheckStore(db: DatabaseSync, now: () => number): StartCheckStore {
  return {
    find({ projectId, componentId }, tree, inputs) {
      const row = db.prepare("SELECT id, outcome, results_json FROM start_checks WHERE project_id = ? AND component_id = ? AND tree = ? AND inputs_json = ? AND outcome = 'passed' ORDER BY rowid DESC LIMIT 1")
        .get(projectId, componentId, tree, inputText(inputs)) as { id: string; outcome: Kept["outcome"]; results_json: string } | undefined;
      return row ? { id: row.id, outcome: row.outcome, results: JSON.parse(row.results_json) as CheckResult[] } : null;
    },
    keep({ projectId, componentId }, tree, inputs, outcome, results) {
      const id = ulid(now());
      db.prepare("INSERT INTO start_checks (id, project_id, component_id, tree, inputs_json, outcome, results_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, projectId, componentId, tree, inputText(inputs), outcome, JSON.stringify(results), now());
      return id;
    },
  };
}

export interface Rerun {
  checks: StartChecks;
  results: CheckResult[];
  /** The kept outcome it is or was taken from; null for no verdict. */
  id: string | null;
}

/** Runs `commands` on the work at `head` with its checks put back, or takes
 * how the same run ended before. Never throws: what went wrong is why it
 * gives no verdict. */
export async function runWithStartChecks(deps: RerunDeps, workspace: Workspace, about: { base: string; head: string; putBack: PutBack; changed: readonly ChangedFile[]; commands: readonly ProjectCommand[]; sandbox: ProjectComponentView["sandbox"]; runId: string | null; filter?: string }): Promise<Rerun> {
  const { projectId, componentId } = workspace;
  let tree: string | null = null;
  const none = (reason: string, results: CheckResult[] = []): Rerun => ({ checks: { outcome: "no_verdict", base: about.base, tree, commands: named(results), reason }, results, id: null });
  let copy: Workspace | null = null;
  try {
    // A review checkout is a clone, whose new commits the project does not
    // have; every other work copy shares the project's.
    const place = workspace.purpose !== "review" ? workspace
      : deps.workspaces.list({ projectId, componentId }).find((other) => other.purpose !== "review" && other.kind === GIT_WORKTREE_KIND && ["ready", "active", "idle", "merged"].includes(other.state));
    if (!place) return none("no work copy of the project is left to build it from");
    const built = await deps.gitKind.withGit(place.id, (git) => buildCommit(git, about.head, about.putBack));
    tree = built.tree;
    const changed = about.changed.filter((file) => !about.putBack.has(file.path));
    const inputs: RerunInputs = { commands: about.commands, filter: about.filter ?? null, sandbox: about.sandbox, changed: about.commands.some((command) => command.cmd.includes(CHANGED_FILES_ARG)) ? changed : null };
    const ended = (outcome: Kept["outcome"], results: CheckResult[], id: string): Rerun => ({ checks: { outcome, base: about.base, tree, commands: named(results) }, results, id });
    const before = deps.kept.find(workspace, built.tree, inputs);
    if (before) return ended(before.outcome, before.results, before.id);
    const keep = (outcome: Kept["outcome"], results: CheckResult[]) => ended(outcome, results, deps.kept.keep(workspace, built.tree, inputs, outcome, results));

    copy = await deps.gitKind.create({ projectId, componentId, purpose: "scratch", branch: `${TRY_BRANCH_PREFIX}start-checks-${randomUUID().slice(0, 8)}`, freeBranch: true, sliceKey: RERUN_KEY, baseRef: built.commit });
    if (copy.state !== "ready") return none(`its work copy could not be set up: ${copy.stateReason ?? copy.state}`);
    const made = await deps.gitKind.uncommitted(copy.id);
    if (made.head !== built.commit || besides(made).length) return none(`the project's setup left its work copy other than its commit: ${some(besides(made)) || "another commit"}`);
    const results = await deps.run({ workspaceId: copy.id, runId: about.runId, commands: about.commands, rerun: true, held: made, ...(about.filter !== undefined ? { filter: about.filter } : {}), changed: { files: changed } });
    const commands = named(results);
    if (commands.some((command) => command.outcome === "failed")) return keep("failed", results);
    const stopped = commands.find((command) => command.outcome === "could_not_run");
    if (stopped) return none(`${stopped.command} could not run, or was stopped at its time limit`, results);
    // With every changed file put back, the code is as it was: there is
    // nothing the old checks could say against.
    if (changed.length > 0 && !commands.some((command) => command.outcome === "passed")) return none("no command was left with a file to run on", results);
    const after = await deps.gitKind.uncommitted(copy.id, { everyFile: true });
    if (after.head !== built.commit || besides(after).length) return none(`the checks left its work copy other than its commit: ${some(besides(after)) || "another commit"}`, results);
    return keep("passed", results);
  } catch (error) {
    return none(error instanceof Error ? error.message : String(error));
  } finally {
    // The answer does not wait for it; one a stopped Hattera leaves goes at the
    // next boot, as a try's does.
    if (copy) deps.later(discard(deps, copy.id));
  }
}

async function discard(deps: RerunDeps, workspaceId: string): Promise<void> {
  const left = await deps.gitKind.discardTry(workspaceId).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
  if (left !== null) console.error(`[check-rerun] the work copy ${workspaceId} could not be discarded: ${left}`);
}

const named = (results: readonly CheckResult[]): CheckedCommand[] => results.map((result) => ({ kind: result.kind, command: result.command,
  outcome: commandOutcome({ ran: result.outcome !== "not-run", exitCode: result.exitCode, timedOut: result.timedOut }), evidenceId: result.evidenceId, ...(result.confined ? { confined: true as const } : {}) }));
