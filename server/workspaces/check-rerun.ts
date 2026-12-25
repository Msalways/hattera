// The second run: work that changed what judges it is run once more with the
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
// - A command that takes the changed files gets those of the work, without
//   the ones put back.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { commandOutcome, type CheckedCommand, type StartChecks } from "../../shared/check-state.ts";
import type { ProjectCommand } from "../../shared/projects.ts";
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

/** Runs `commands` on the work at `head` with its checks put back. Never
 * throws: what went wrong is why it gives no verdict. */
export async function runWithStartChecks(deps: RerunDeps, workspace: Workspace, about: { base: string; head: string; putBack: PutBack; changed: readonly ChangedFile[]; commands: readonly ProjectCommand[]; runId: string | null; filter?: string }): Promise<{ checks: StartChecks; results: CheckResult[] }> {
  const { projectId, componentId } = workspace;
  let tree: string | null = null;
  const none = (reason: string, results: CheckResult[] = []) => ({ checks: { outcome: "no_verdict" as const, base: about.base, tree, commands: named(results), reason }, results });
  let copy: Workspace | null = null;
  try {
    // A review checkout is a clone, whose new commits the project does not
    // have; every other work copy shares the project's.
    const place = workspace.purpose !== "review" ? workspace
      : deps.workspaces.list({ projectId, componentId }).find((other) => other.purpose !== "review" && other.kind === GIT_WORKTREE_KIND && ["ready", "active", "idle", "merged"].includes(other.state));
    if (!place) return none("no work copy of the project is left to build it from");
    const built = await deps.gitKind.withGit(place.id, (git) => buildCommit(git, about.head, about.putBack));
    tree = built.tree;
    copy = await deps.gitKind.create({ projectId, componentId, purpose: "scratch", branch: `${TRY_BRANCH_PREFIX}start-checks-${randomUUID().slice(0, 8)}`, freeBranch: true, sliceKey: RERUN_KEY, baseRef: built.commit });
    if (copy.state !== "ready") return none(`its work copy could not be set up: ${copy.stateReason ?? copy.state}`);
    const before = await deps.gitKind.uncommitted(copy.id);
    if (before.head !== built.commit || besides(before).length) return none(`the project's setup left its work copy other than its commit: ${some(besides(before)) || "another commit"}`);
    const results = await deps.run({ workspaceId: copy.id, runId: about.runId, commands: about.commands, rerun: true, held: before, ...(about.filter !== undefined ? { filter: about.filter } : {}),
      changed: { files: about.changed.filter((file) => !about.putBack.has(file.path)) } });
    const commands = named(results);
    const checks = { base: about.base, tree, commands };
    if (commands.some((command) => command.outcome === "failed")) return { checks: { outcome: "failed", ...checks }, results };
    const stopped = commands.find((command) => command.outcome === "could_not_run");
    if (stopped) return none(`${stopped.command} could not run, or was stopped at its time limit`, results);
    if (!commands.some((command) => command.outcome === "passed")) return none("no command was left with a file to run on", results);
    const after = await deps.gitKind.uncommitted(copy.id, { everyFile: true });
    if (after.head !== built.commit || besides(after).length) return none(`the checks left its work copy other than its commit: ${some(besides(after)) || "another commit"}`, results);
    return { checks: { outcome: "passed", ...checks }, results };
  } catch (error) {
    return none(error instanceof Error ? error.message : String(error));
  } finally {
    if (copy) {
      const left = await deps.gitKind.discardTry(copy.id).catch((error: unknown) => (error instanceof Error ? error.message : String(error)));
      if (left !== null) console.error(`[check-rerun] the work copy ${copy.id} could not be discarded: ${left}`);
    }
  }
}

const named = (results: readonly CheckResult[]): CheckedCommand[] => results.map((result) => ({ kind: result.kind, command: result.command,
  outcome: commandOutcome({ ran: result.outcome !== "not-run", exitCode: result.exitCode, timedOut: result.timedOut }), evidenceId: result.evidenceId, ...(result.confined ? { confined: true as const } : {}) }));
