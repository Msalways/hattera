// The workspace janitor (P2-21): the factory's worktree janitor
// (software-factory/tools/factory-worktrees.cjs) ported into Hattera, plus
// the boot reconcile between the store and `git worktree list`.
//
// Classes, as the factory has them:
// - remove: clean, nothing unpushed, merged into the default or integration
//   branch. Removed by `apply`, and only then.
// - stale: clean, nothing unpushed, not merged, no commit for `staleDays`.
//   Removed only when the owner names it in `apply` (its worktree goes; the
//   branch and an archive ref keep its commits).
// - keep: dirty, unpushed, locked, in use (a writer holds its lease),
//   recently active, or holding ignored files that .worktreeinclude did not
//   bring (code-workspace 2.4 step 7: they may be the only copy). Never
//   removed.
// Worktrees on disk the store does not know are `adoptable` when they are
// under this place's workspace root (adopted on the owner's OK as
// authority `adopted`), or `foreign` when they are elsewhere: Hattera keeps
// no absolute path outside the path registry, so it lists those and leaves
// them alone. Nothing here passes --force (git.ts refuses it anyway).
//
// Boot (`reconcileMissing`, sync, after the run and lease reconcile): a
// store workspace whose folder is gone becomes `failed` with "workspace
// missing", the run holding its lease is interrupted (`workspace_missing`,
// its requester woken through the outbox as the boot reconciler does), and
// the owner gets one notice through the outbox (notices.ts), all in one
// transaction per workspace.
import { existsSync, realpathSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

import type { Outbox } from "../routing/outbox.ts";
import { interruptRun } from "../routing/reconcile.ts";
import type { RunStore } from "../routing/runs.ts";
import type { ProjectComponentView } from "../../shared/projects.ts";
import type { JanitorClassWire, JanitorEntryWire, JanitorReportWire } from "../../shared/api/workspaces.ts";
import { GitError, runGit } from "./git.ts";
import { GIT_WORKTREE_KIND, INCLUDE_FILE, reviewPinPrefix, worktreeAdminDir, type GitKind } from "./git-kind.ts";
import { outboxNotices } from "./notices.ts";
import { workspaceFolder } from "./root.ts";
import type { ProjectStore } from "./projects.ts";
import { WorkspaceError, type Workspace, type WorkspaceStore } from "./workspaces.ts";

export const DEFAULT_STALE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** States in which a workspace has a worktree on disk to look after. */
const LIVE_STATES = new Set(["creating", "setting-up", "setup-failed", "ready", "active", "idle", "queued-for-merge", "merging", "merged", "kept"]);

export type JanitorClass = JanitorClassWire;
/** `workspaceId` is null for a worktree the store does not know. */
export type JanitorEntry = JanitorEntryWire;
export type JanitorReport = JanitorReportWire;

export interface ApplyResult {
  workspaceId: string;
  state: string;
  reason: string | null;
}

export interface MissingWorkspace {
  workspaceId: string;
  interruptedRunId: string | null;
}

export interface JanitorDeps {
  projects: Pick<ProjectStore, "list" | "get" | "resolve">;
  workspaces: WorkspaceStore;
  gitKind: Pick<GitKind, "remove" | "uncommitted">;
  runs: Pick<RunStore, "get" | "transition" | "atomic">;
  /** The place's workspace root for new workspaces: adoptable worktrees are
   * under it. */
  root: string;
  /** Where a workspace stored without its own root lives (made before
   * 0089: root.ts legacyWorkspaceRoot). Defaults to `root`. */
  legacyRoot?: string;
  /** Owner notices and requester wakes are written here (P2-11). */
  outbox: Pick<Outbox, "enqueue">;
  now?: () => number;
  staleDays?: number;
  /** This instance's review pins and manifests (A4): pruned when their
   * review checkout is no longer recorded. */
  reviewPins?: { instanceId: string; manifestDir: string };
}

export interface Janitor {
  report(): Promise<JanitorReport>;
  /** Removes every workspace in the remove class, and the stale ones the
   * owner names. Nothing else. */
  apply(options?: { stale?: readonly string[] }): Promise<ApplyResult[]>;
  /** Adopts a worktree the report lists as adoptable. */
  adopt(path: string): Promise<Workspace>;
  /** Boot: store workspaces whose folder is gone. */
  reconcileMissing(): MissingWorkspace[];
  /** Deletes this instance's review pins
   * (`refs/hattera/review/<instance>/<id>`, A4) in every registered
   * repository, and its review manifests, whose review checkout is no
   * longer recorded, or recorded as removed or archived; the refs and
   * manifest files deleted. Other instances' pins are left alone. At boot
   * and in apply. */
  prunePins(): Promise<string[]>;
}

interface ListedWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  locked: boolean;
  prunable: boolean;
  bare: boolean;
}

/** `git worktree list --porcelain -z`. */
export function parseWorktreeList(output: string): ListedWorktree[] {
  const listed: ListedWorktree[] = [];
  let current: ListedWorktree | null = null;
  for (const field of output.split("\0")) {
    if (field.startsWith("worktree ")) {
      current = { path: field.slice("worktree ".length), head: null, branch: null, locked: false, prunable: false, bare: false };
      listed.push(current);
    } else if (!current) {
      continue;
    } else if (field.startsWith("HEAD ")) current.head = field.slice(5);
    else if (field.startsWith("branch ")) current.branch = field.slice(7).replace(/^refs\/heads\//, "");
    else if (field === "bare") current.bare = true;
    else if (field === "locked" || field.startsWith("locked ")) current.locked = true;
    else if (field === "prunable" || field.startsWith("prunable ")) current.prunable = true;
  }
  return listed;
}

/** The path as the file system names it, so `/var` and `/private/var`
 * compare equal. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

const lines = (output: string) => output.split("\0").filter(Boolean);

export function createJanitor(deps: JanitorDeps): Janitor {
  const { projects, workspaces, gitKind, runs, root } = deps;
  const now = deps.now ?? Date.now;
  const staleDays = deps.staleDays ?? DEFAULT_STALE_DAYS;
  const rootPath = () => canonical(root);
  const legacyRoot = deps.legacyRoot ?? root;
  const pathOf = (workspace: Workspace) => workspaceFolder(workspace, legacyRoot);
  const notify = outboxNotices(deps.outbox);

  function components(): { projectId: string; component: ProjectComponentView; repoRoot: string; gitDir: string }[] {
    return projects.list().flatMap((project) => project.components
      .filter((component) => component.path !== null)
      .map((component) => ({ projectId: project.id, component, repoRoot: component.path!, gitDir: join(component.path!, component.gitDirName) })));
  }

  /** Ignored entries in the worktree that .worktreeinclude did not bring. */
  async function strayIgnored(path: string, repoRoot: string): Promise<string[]> {
    const admin = worktreeAdminDir(path);
    const options = { cwd: path, workTree: path };
    const ignored = lines(await runGit(admin, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], options));
    const includeFile = join(repoRoot, INCLUDE_FILE);
    if (!existsSync(includeFile)) return ignored;
    const brought = new Set(lines(await runGit(admin, ["ls-files", "-z", "--others", "--ignored", `--exclude-from=${includeFile}`, "--directory"], options)));
    return ignored.filter((entry) => !brought.has(entry));
  }

  async function classify(entry: JanitorEntry, listed: ListedWorktree, where: { component: ProjectComponentView; gitDir: string; repoRoot: string }): Promise<void> {
    const keep = (reason: string) => {
      entry.class = "keep";
      entry.reasons.push(reason);
    };
    if (listed.locked) return keep("locked");
    if (entry.workspaceId && workspaces.lease(entry.workspaceId)) return keep("in use: a writer holds its lease");
    const admin = worktreeAdminDir(listed.path);
    // As `remove` looks before it takes the folder, so the two agree.
    const held = await gitKind.uncommitted(entry.workspaceId!);
    const changes = held.tracked.length + held.untracked.length;
    if (changes > 0) entry.reasons.push(`${changes} uncommitted change(s)`);
    if (held.merging) entry.reasons.push("a merge is stopped half way");
    const stray = await strayIgnored(listed.path, where.repoRoot);
    if (stray.length > 0) entry.reasons.push(`ignored files .worktreeinclude did not bring: ${stray.slice(0, 5).join(", ")}${stray.length > 5 ? ", ..." : ""}`);
    const head = listed.head ?? (await runGit(admin, ["rev-parse", "HEAD"])).trim();
    const unpushed = Number((await runGit(where.gitDir, ["rev-list", "--count", head, "--not", "--remotes"])).trim());
    if (unpushed > 0) entry.reasons.push(`${unpushed} commit(s) not on any remote`);
    if (entry.reasons.length > 0) {
      entry.class = "keep";
      return;
    }
    const landed = [where.component.defaultBranch, ...(where.component.integrationBranch ? [where.component.integrationBranch] : [])];
    for (const branch of landed) {
      for (const ref of [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`]) {
        const exists = (await runGit(where.gitDir, ["for-each-ref", "--format=%(objectname)", ref])).trim();
        if (!exists) continue;
        const ancestor = (await runGit(where.gitDir, ["rev-list", "--count", head, "--not", ref])).trim() === "0";
        if (ancestor) {
          entry.class = "remove";
          entry.reasons.push(`merged into ${ref.replace(/^refs\/(heads|remotes)\//, "")}`);
          return;
        }
      }
    }
    const committed = Number((await runGit(where.gitDir, ["log", "-1", "--format=%ct", head])).trim()) * 1000;
    // A commit dated ahead of this clock (another machine's) counts as today.
    const idleDays = Math.max(0, Math.floor((now() - committed) / DAY_MS));
    if (idleDays >= staleDays) {
      entry.class = "stale";
      entry.reasons.push(`unmerged, idle ${idleDays} day(s)`);
    } else {
      keep(`unmerged, active (idle ${idleDays} day(s))`);
    }
  }

  async function prunePins(): Promise<string[]> {
    const pins = deps.reviewPins;
    if (!pins) return [];
    const recorded = (id: string) => {
      const found = workspaces.get(id);
      return found !== null && found.purpose === "review" && found.state !== "removed" && found.state !== "archived";
    };
    const pruned: string[] = [];
    const prefix = reviewPinPrefix(pins.instanceId);
    for (const where of components()) {
      if (!existsSync(where.gitDir)) continue;
      let refs: string[];
      try {
        refs = (await runGit(where.gitDir, ["for-each-ref", "--format=%(refname)", prefix])).split("\n").filter(Boolean);
      } catch (error) {
        console.error(`[janitor] could not list review pins in ${where.gitDir}: ${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      for (const ref of refs) {
        if (recorded(ref.slice(prefix.length))) continue;
        try {
          await runGit(where.gitDir, ["update-ref", "-d", ref]);
          pruned.push(ref);
        } catch (error) {
          console.error(`[janitor] could not delete review pin ${ref}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    const files = await readdir(pins.manifestDir).catch(() => [] as string[]);
    for (const file of files) {
      const id = /^([0-9A-Za-z]+)\.json$/.exec(file)?.[1];
      if (!id || recorded(id)) continue;
      await rm(join(pins.manifestDir, file), { force: true });
      pruned.push(join(pins.manifestDir, file));
    }
    return pruned;
  }

  async function report(): Promise<JanitorReport> {
    const entries: JanitorEntry[] = [];
    const known = new Map<string, Workspace>();
    for (const workspace of workspaces.list()) {
      if (workspace.kind === GIT_WORKTREE_KIND && LIVE_STATES.has(workspace.state)) known.set(canonical(pathOf(workspace)), workspace);
    }
    for (const where of components()) {
      const mainPaths = new Set([canonical(where.repoRoot), canonical(where.gitDir)]);
      const listed = parseWorktreeList(await runGit(where.gitDir, ["worktree", "list", "--porcelain", "-z"]));
      for (const worktree of listed) {
        // The main worktree is listed under its git dir when that is not
        // `.git` (SP-6): never take the first entry for the main checkout.
        if (worktree.bare || mainPaths.has(canonical(worktree.path))) continue;
        const path = canonical(worktree.path);
        const workspace = known.get(path) ?? null;
        if (workspace && (workspace.projectId !== where.projectId || workspace.componentId !== where.component.componentId)) continue;
        const entry: JanitorEntry = {
          workspaceId: workspace?.id ?? null, projectId: where.projectId, componentId: where.component.componentId,
          path: worktree.path, branch: worktree.branch, head: worktree.head, class: "keep", reasons: [],
        };
        entries.push(entry);
        if (worktree.prunable || !existsSync(worktree.path)) {
          entry.reasons.push("missing on disk");
          continue;
        }
        if (!workspace) {
          const inside = relative(rootPath(), path);
          const underRoot = inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
          entry.class = underRoot ? "adoptable" : "foreign";
          entry.reasons.push(underRoot ? "made outside Hattera under the workspace root" : "outside this machine's workspace root; Hattera leaves it alone");
          continue;
        }
        try {
          await classify(entry, worktree, where);
        } catch (error) {
          // This one is kept; the others are still reported.
          entry.class = "keep";
          entry.reasons = [`could not be read (${error instanceof Error ? error.message : String(error)})`];
        }
      }
    }
    entries.sort((a, b) => a.projectId.localeCompare(b.projectId) || a.componentId.localeCompare(b.componentId) || a.path.localeCompare(b.path));
    return { entries, staleDays };
  }

  return {
    report,
    prunePins,
    async apply(options = {}) {
      await prunePins();
      const named = new Set(options.stale ?? []);
      const { entries } = await report();
      const results: ApplyResult[] = [];
      for (const entry of entries) {
        if (!entry.workspaceId) continue;
        if (entry.class !== "remove" && !(entry.class === "stale" && named.has(entry.workspaceId))) continue;
        // gitKind.remove checks clean and merged again, and never forces.
        try {
          const after = await gitKind.remove(entry.workspaceId, { keepBranch: entry.class === "stale" });
          results.push({ workspaceId: after.id, state: after.state, reason: after.stateReason });
        } catch (error) {
          // It stays, and what was removed before it is still told.
          results.push({ workspaceId: entry.workspaceId, state: workspaces.get(entry.workspaceId)?.state ?? "kept", reason: `not removed: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
      return results;
    },
    async adopt(path) {
      const { entries } = await report();
      const entry = entries.find((found) => canonical(found.path) === canonical(path));
      if (!entry || entry.class !== "adoptable") {
        throw new WorkspaceError(409, entry ? `${path} is ${entry.class}, not adoptable: ${entry.reasons.join("; ")}` : `${path} is not a worktree of a registered project`);
      }
      const where = components().find((found) => found.projectId === entry.projectId && found.component.componentId === entry.componentId)!;
      const head = entry.head;
      let baseSha: string | undefined;
      if (head) {
        try {
          baseSha = (await runGit(where.gitDir, ["merge-base", head, `refs/heads/${where.component.defaultBranch}`])).trim();
        } catch (error) {
          // Exit 1: no common history with the default branch; no base then.
          if (!(error instanceof GitError) || error.exitCode !== 1) throw error;
        }
      }
      const workspace = workspaces.create({
        projectId: entry.projectId, componentId: entry.componentId, kind: GIT_WORKTREE_KIND, purpose: "slice",
        pathRel: relative(rootPath(), canonical(path)).split("\\").join("/"), root: rootPath(), authority: "adopted",
        ...(entry.branch ? { branch: entry.branch } : {}), baseRef: where.component.defaultBranch, ...(baseSha ? { baseSha } : {}),
      });
      if (head) workspaces.setHead(workspace.id, head);
      return workspaces.setState(workspace.id, "ready", "adopted by the owner");
    },
    reconcileMissing() {
      const missing: MissingWorkspace[] = [];
      for (const workspace of workspaces.list()) {
        if (workspace.kind !== GIT_WORKTREE_KIND || !LIVE_STATES.has(workspace.state) || existsSync(pathOf(workspace))) continue;
        missing.push(runs.atomic(() => {
          workspaces.setState(workspace.id, "failed", "workspace missing");
          const holder = workspaces.lease(workspace.id)?.holder;
          const runId = holder?.startsWith("run:") ? holder.slice("run:".length) : null;
          let interrupted: string | null = null;
          const run = runId ? runs.get(runId) : null;
          if (run && ["queued", "running", "waiting", "suspended", "paused_by_human"].includes(run.status)) {
            interruptRun({ runs, outbox: deps.outbox }, run, "workspace_missing", `workspace ${workspace.id} is missing on disk`);
            interrupted = run.id;
          }
          notify(`missing:${workspace.id}`, {
            topic: "missing", workspaceId: workspace.id,
            message: `The own folder of ${workspace.branch ?? workspace.id} (${workspace.projectId}/${workspace.componentId}) is missing on disk; it is marked failed${interrupted ? ` and run ${interrupted} was stopped` : ""}.`,
          });
          return { workspaceId: workspace.id, interruptedRunId: interrupted };
        }));
      }
      return missing;
    },
  };
}
