// The core workspace record and its writer lease (P2-18).
//
// The core knows nothing about git, engines or files: a workspace's kind is
// a pack's string and its path is relative to the place's workspace root.
// This module must not import a git runner or a pack (a static test checks).
//
// Lease rules (invariant 8, code-workspace.md B6):
// - At most one writer: a run, the owner, or Hattera's merge job (C8, 0079)
//   in an integration workspace. Every change is one workspace_lease_events
//   row in the same transaction.
// - A run that asks while another writer holds the lease waits in order and
//   is told so; run-leases.ts parks it as `waiting(lease)`, which holds no
//   capacity slot. When the lease frees, it goes to the
//   oldest waiter still waiting, and the caller starts that run.
// - A run's hold ends with the run: `release` at its end, and a holder or
//   waiter whose run has ended (any terminal status, or interrupted by a
//   restart) is reclaimed the next time anyone asks, and by `reconcile` at
//   boot. A run's lease also has an expiry; `expireDue` releases what is
//   past it (see run-leases.ts for the timer seam, P2-10).
// - The owner taking the lease pauses the holding run after its current turn
//   (run-leases.ts does the pausing, as `paused_by_human`). The paused run
//   gets the lease back first when the owner releases it.
// - The merge job (`integrate`) takes an integration workspace's lease as
//   the merge lock. It never waits: a call is synchronous, so a lease held
//   by anyone, or runs already waiting in line, refuse it with who holds it.
//   A run that asks while the merge holds it waits in line as usual, and
//   the owner cannot take it mid-merge (the worktree would be half merged).
//   A merge holder left by a crash stays until the boot recovery has put
//   the worktree back (integrate.ts `recoverMerges`), which then releases
//   it with `mergeRelease`.
import { isAbsolute, win32 } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { ulid } from "../hdb/ulid.ts";
import { inTransaction } from "../routing/transaction.ts";
import { createCommitStore, type CommitMaker, type CommitStore } from "./commit-store.ts";
import { relativeFolder } from "./paths.ts";

export const WORKSPACE_PURPOSES = ["slice", "integration", "review", "scratch"] as const;
export type WorkspacePurpose = (typeof WORKSPACE_PURPOSES)[number];
export const WORKSPACE_STATES = ["creating", "setting-up", "setup-failed", "ready", "active", "idle", "queued-for-merge", "merging",
  "merged", "archived", "kept", "removed", "failed"] as const;
export type WorkspaceState = (typeof WORKSPACE_STATES)[number];
/** Who made the workspace: Hattera, or the owner by hand and then adopted
 * (P2-21). */
export type WorkspaceAuthority = "hattera" | "adopted";
/** `run:<id>`, `owner`, or `merge:<job id>` (Hattera's merge job, C8). */
export type LeaseHolder = `run:${string}` | "owner" | `merge:${string}`;
export type LeaseEvent = "granted" | "queued" | "released" | "expired" | "reclaimed" | "left_queue" | "owner_took" | "owner_released" | "renewed";

/** A run's lease lasts this long unless renewed: long enough for a slow
 * turn, short enough that a lost holder does not block a slice for a day. */
export const DEFAULT_LEASE_TTL_MS = 2 * 60 * 60 * 1000;

export class WorkspaceError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.name = "WorkspaceError";
    this.status = status;
  }
}

export interface NewWorkspace {
  projectId: string;
  componentId: string;
  kind: string;
  purpose: WorkspacePurpose;
  /** Relative to the place's workspace root; a function gets the new
   * workspace's id (a kind that names its folder after it). */
  pathRel: string | ((id: string) => string);
  /** The absolute root the workspace is made under (root.ts), stored with
   * it so a later change of the default root never moves it. */
  root?: string;
  placeId?: string;
  branch?: string;
  baseRef?: string;
  baseSha?: string;
  sliceKey?: string;
  authority?: WorkspaceAuthority;
}

export interface Workspace {
  id: string;
  projectId: string;
  componentId: string;
  kind: string;
  purpose: WorkspacePurpose;
  branch: string | null;
  baseRef: string | null;
  baseSha: string | null;
  headSha: string | null;
  state: WorkspaceState;
  stateReason: string | null;
  pathRel: string;
  /** The root it was made under; null for one made before 0089, which lives
   * under the root of that time (root.ts legacyWorkspaceRoot). */
  root: string | null;
  placeId: string;
  sliceKey: string | null;
  authority: WorkspaceAuthority;
  createdAt: number;
  updatedAt: number;
}

export interface Lease {
  workspaceId: string;
  holder: LeaseHolder;
  since: number;
  expiresAt: number | null;
  /** The run the owner took the lease from; it gets it back first. */
  pausedRunId: string | null;
  /** Runs waiting for the lease, oldest first. */
  waiting: string[];
}

export interface LeaseHistoryEntry {
  id: number;
  workspaceId: string;
  event: LeaseEvent;
  holder: LeaseHolder;
  reason: string | null;
  at: number;
}

/** What the caller must do after a lease change: start a run that now holds
 * the lease (it was waiting or paused), and pause one the owner took it
 * from. */
export interface LeaseOutcome {
  start: string | null;
  pause: string | null;
}

export type TakeResult =
  | { granted: true; lease: Lease }
  | { granted: false; heldBy: LeaseHolder; position: number };

/** The merge job asked for the merge lock. Refused, `outcome` may name a
 * waiting run the free lease was handed to instead (the caller starts it). */
export type MergeTakeResult =
  | { granted: true; lease: Lease }
  | { granted: false; heldBy: LeaseHolder | null; waiting: number; outcome: LeaseOutcome };

/** Whether a run has ended (any terminal status, including interrupted).
 * The run store answers; the lease core does not read run statuses itself. */
export type RunEnded = (runId: string) => boolean;

export interface WorkspaceStore {
  create(input: NewWorkspace): Workspace;
  get(id: string): Workspace | null;
  list(filter?: { projectId?: string; componentId?: string }): Workspace[];
  setState(id: string, state: WorkspaceState, reason?: string): Workspace;
  setHead(id: string, headSha: string): Workspace;
  /** Where a run begins in the work copy, read before its engine starts;
   * once for a run, and never changed (0098). */
  recordRunStart(id: string, runId: string, sha: string): void;
  /** Where runs began there, first to last. */
  runStarts(id: string): { runId: string; sha: string; at: number }[];
  /** Who writes there now: the runs whose turn is on there, whoever has the
   * lease meanwhile, and the owner or a merge that holds it. */
  writers(id: string): CommitMaker[];
  /** Writes down who writes there from now on, if that changed, for the reading
   * it is owed (commit-makers.ts). Inside the transaction that changed it;
   * every change of the lease does so itself. */
  noteWriters(id: string): void;
  /** At boot: the same wherever an earlier process left somebody writing. */
  settleWriters(): void;
  /** Who made the commits, and which are a piece of work (0105). */
  commits: CommitStore;
  /** The sha256 of a review checkout's manifest (A4, 0090), set once when
   * the manifest is written; read back before the manifest is trusted. */
  setReviewManifest(id: string, sha256: string): void;
  reviewManifest(id: string): string | null;
  lease(workspaceId: string): Lease | null;
  /** The run asks for the writer lease before its engine starts. */
  takeForRun(workspaceId: string, runId: string, options?: { ttlMs?: number }): TakeResult;
  /** The run is done with the lease (its end), or stops waiting. */
  release(workspaceId: string, runId: string, reason: string): LeaseOutcome;
  /** The holding run is still at work: push its expiry out. */
  renew(workspaceId: string, runId: string, options?: { ttlMs?: number }): Lease;
  /** The owner takes the lease. A holding run is to be paused after its
   * current turn. */
  ownerTake(workspaceId: string, reason?: string): LeaseOutcome;
  /** The owner hands the lease back: to the run they paused, else to the
   * oldest waiter. */
  ownerRelease(workspaceId: string, reason?: string): LeaseOutcome;
  /** Run leases past their expiry, oldest expiry first, not released yet. */
  dueLeases(): { workspaceId: string; runId: string }[];
  /** Releases every run lease past its expiry. The caller stops each
   * expired run's writes and starts each `outcome.start`. */
  expireDue(): { workspaceId: string; expiredRunId: string; outcome: LeaseOutcome }[];
  /** When the next run lease runs out, or null when none can (what the
   * durable expiry timer arms itself for, P2-10). */
  nextExpiry(): number | null;
  /** Hattera's merge job takes an integration workspace's lease, the merge
   * lock (C8). Granted only when nobody holds it and no run waits. */
  mergeTake(workspaceId: string, jobId: string, reason?: string): MergeTakeResult;
  /** The merge job is done (`released`), or its leftover from a crash was
   * put back at boot (`reclaimed`): the lease goes to the oldest waiter. */
  mergeRelease(workspaceId: string, jobId: string, reason: string, event?: "released" | "reclaimed"): LeaseOutcome;
  /** Merge holders now, with their jobs: at boot, each is a job an earlier
   * process left (a merge runs within one call). */
  mergeHolders(): { workspaceId: string; jobId: string; since: number }[];
  /** Boot pass: drops holders and waiters whose runs have ended, and hands
   * each freed lease on. Merge holders are left for the boot recovery. */
  reconcile(): { workspaceId: string; endedRunId: string | null; outcome: LeaseOutcome }[];
  history(workspaceId: string): LeaseHistoryEntry[];
}

interface WorkspaceRow {
  id: string;
  project_id: string;
  component_id: string;
  kind: string;
  purpose: WorkspacePurpose;
  branch: string | null;
  base_ref: string | null;
  base_sha: string | null;
  head_sha: string | null;
  state: WorkspaceState;
  state_reason: string | null;
  path_rel: string;
  root: string | null;
  place_id: string;
  slice_key: string | null;
  authority: WorkspaceAuthority;
  created_at: number;
  updated_at: number;
}

interface HolderRow {
  workspace_id: string;
  holder_kind: "run" | "owner" | "merge";
  run_id: string | null;
  since: number;
  expires_at: number | null;
  paused_run_id: string | null;
  job_id: string | null;
}

const runHolder = (runId: string): LeaseHolder => `run:${runId}`;
const mergeHolder = (jobId: string): LeaseHolder => `merge:${jobId}`;

function holderOf(found: HolderRow): LeaseHolder {
  if (found.holder_kind === "owner") return "owner";
  return found.holder_kind === "merge" ? mergeHolder(found.job_id!) : runHolder(found.run_id!);
}

function toWorkspace(row: WorkspaceRow): Workspace {
  return {
    id: row.id,
    projectId: row.project_id,
    componentId: row.component_id,
    kind: row.kind,
    purpose: row.purpose,
    branch: row.branch,
    baseRef: row.base_ref,
    baseSha: row.base_sha,
    headSha: row.head_sha,
    state: row.state,
    stateReason: row.state_reason,
    pathRel: row.path_rel,
    root: row.root ?? null,
    placeId: row.place_id,
    sliceKey: row.slice_key,
    authority: row.authority,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

const NO_OUTCOME: LeaseOutcome = { start: null, pause: null };

export function createWorkspaceStore(hdb: { db: DatabaseSync }, runEnded: RunEnded, now: () => number = Date.now): WorkspaceStore {
  const { db } = hdb;

  const row = (id: string) => db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id) as WorkspaceRow | undefined;
  const mustGet = (id: string): Workspace => {
    const found = row(id);
    if (!found) throw new WorkspaceError(404, `there is no workspace ${id}`);
    return toWorkspace(found);
  };
  const holderRow = (workspaceId: string) => db.prepare("SELECT * FROM workspace_lease_holders WHERE workspace_id = ?").get(workspaceId) as HolderRow | undefined;
  const waiters = (workspaceId: string) =>
    (db.prepare("SELECT run_id FROM workspace_lease_waiters WHERE workspace_id = ? ORDER BY seq").all(workspaceId) as { run_id: string }[]).map((found) => found.run_id);

  const commits = createCommitStore(db, now);

  function writersOf(id: string): CommitMaker[] {
    const found = holderRow(id);
    const turns = (db.prepare("SELECT r.id FROM runs r JOIN run_segments s ON s.run_id = r.id WHERE r.workspace_id = ? AND s.status = 'running'").all(id) as { id: string }[]).map((row) => row.id);
    const runs = new Set(turns);
    // Its first turn is about to start.
    if (found?.holder_kind === "run" && !db.prepare("SELECT 1 FROM run_segments WHERE run_id = ?").get(found.run_id)) runs.add(found.run_id!);
    return [...(found && found.holder_kind !== "run" ? [found.holder_kind] : []), ...[...runs].sort().map((runId) => `run:${runId}` as const)];
  }

  function noteWriters(id: string): void {
    const found = row(id);
    // A review checkout has no writer: nothing made there is work.
    if (found && found.purpose !== "review") commits.writersNow(id, writersOf(id), found.head_sha);
  }

  function event(workspaceId: string, kind: LeaseEvent, holder: LeaseHolder, reason: string | null, at: number): void {
    db.prepare("INSERT INTO workspace_lease_events (workspace_id, event, holder, reason, at) VALUES (?, ?, ?, ?, ?)").run(workspaceId, kind, holder, reason, at);
    noteWriters(workspaceId);
  }

  function leaseOf(workspaceId: string): Lease | null {
    const found = holderRow(workspaceId);
    if (!found) return null;
    return {
      workspaceId,
      holder: holderOf(found),
      since: Number(found.since),
      expiresAt: found.expires_at === null ? null : Number(found.expires_at),
      pausedRunId: found.paused_run_id,
      waiting: waiters(workspaceId),
    };
  }

  function grantToRun(workspaceId: string, runId: string, ttlMs: number, at: number, reason: string | null): void {
    db.prepare("DELETE FROM workspace_lease_waiters WHERE run_id = ?").run(runId);
    db.prepare("INSERT INTO workspace_lease_holders (workspace_id, holder_kind, run_id, since, expires_at, paused_run_id) VALUES (?, 'run', ?, ?, ?, NULL)")
      .run(workspaceId, runId, at, at + ttlMs);
    event(workspaceId, "granted", runHolder(runId), reason, at);
  }

  /** Drop waiters whose runs ended; the first live one is next. */
  function nextWaiter(workspaceId: string, at: number): string | null {
    for (const runId of waiters(workspaceId)) {
      if (!runEnded(runId)) return runId;
      db.prepare("DELETE FROM workspace_lease_waiters WHERE run_id = ?").run(runId);
      event(workspaceId, "left_queue", runHolder(runId), "its run ended while waiting", at);
    }
    return null;
  }

  /** The lease is free: hand it to the next waiter, if any. */
  function handOn(workspaceId: string, at: number, ttlMs = DEFAULT_LEASE_TTL_MS): LeaseOutcome {
    const next = nextWaiter(workspaceId, at);
    if (next === null) return NO_OUTCOME;
    grantToRun(workspaceId, next, ttlMs, at, "next in line");
    return { start: next, pause: null };
  }

  /** A run holder whose run has ended no longer holds the lease. */
  function reclaimIfEnded(workspaceId: string, at: number): LeaseOutcome | null {
    const found = holderRow(workspaceId);
    if (found?.holder_kind === "run" && runEnded(found.run_id!)) {
      db.prepare("DELETE FROM workspace_lease_holders WHERE workspace_id = ?").run(workspaceId);
      event(workspaceId, "reclaimed", runHolder(found.run_id!), "its run ended", at);
      return handOn(workspaceId, at);
    }
    if (found?.holder_kind === "owner" && found.paused_run_id !== null && runEnded(found.paused_run_id)) {
      // The run the owner paused ended meanwhile: nothing to give back.
      db.prepare("UPDATE workspace_lease_holders SET paused_run_id = NULL WHERE workspace_id = ?").run(workspaceId);
    }
    return null;
  }

  function checkWritable(workspaceId: string): void {
    const workspace = mustGet(workspaceId);
    if (workspace.purpose === "review") throw new WorkspaceError(409, `workspace ${workspaceId} is a review checkout, where a reader judges one commit; it has no writer lease`);
  }

  return {
    commits,
    create(input) {
      const kind = input.kind.trim();
      if (!kind) throw new WorkspaceError(400, "a workspace needs a kind");
      return inTransaction(db, () => {
        const at = now();
        const id = ulid(at);
        const asked = typeof input.pathRel === "function" ? input.pathRel(id) : input.pathRel;
        const pathRel = relativeFolder(asked);
        if (!pathRel) throw new WorkspaceError(400, `a workspace path names a folder under the place's workspace root, relative to it; ${JSON.stringify(asked)} does not`);
        if (input.root !== undefined && !isAbsolute(input.root) && !win32.isAbsolute(input.root)) throw new WorkspaceError(400, `a workspace root is an absolute folder; ${JSON.stringify(input.root)} is not`);
        db.prepare(`INSERT INTO workspaces (id, project_id, component_id, kind, purpose, branch, base_ref, base_sha, head_sha, state, state_reason, path_rel,
          root, place_id, slice_key, authority, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, 'creating', NULL, ?, ?, ?, ?, ?, ?, ?)`).run(
          id, input.projectId, input.componentId, kind, input.purpose, input.branch ?? null, input.baseRef ?? null, input.baseSha ?? null,
          pathRel, input.root ?? null, input.placeId ?? "host", input.sliceKey ?? null, input.authority ?? "hattera", at, at,
        );
        return mustGet(id);
      });
    },
    get(id) {
      const found = row(id);
      return found ? toWorkspace(found) : null;
    },
    list(filter = {}) {
      const rows = db.prepare(`SELECT * FROM workspaces WHERE (? IS NULL OR project_id = ?) AND (? IS NULL OR component_id = ?) ORDER BY created_at, id`)
        .all(filter.projectId ?? null, filter.projectId ?? null, filter.componentId ?? null, filter.componentId ?? null) as unknown as WorkspaceRow[];
      return rows.map(toWorkspace);
    },
    setState(id, state, reason) {
      mustGet(id);
      db.prepare("UPDATE workspaces SET state = ?, state_reason = ?, updated_at = ? WHERE id = ?").run(state, reason ?? null, now(), id);
      return mustGet(id);
    },
    setHead(id, headSha) {
      mustGet(id);
      db.prepare("UPDATE workspaces SET head_sha = ?, updated_at = ? WHERE id = ?").run(headSha, now(), id);
      return mustGet(id);
    },
    recordRunStart(id, runId, sha) {
      mustGet(id);
      db.prepare("INSERT INTO run_starts (run_id, workspace_id, sha, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING").run(runId, id, sha, now());
    },
    runStarts(id) {
      return (db.prepare("SELECT run_id, sha, created_at FROM run_starts WHERE workspace_id = ? ORDER BY created_at, rowid").all(id) as { run_id: string; sha: string; created_at: number }[])
        .map((row) => ({ runId: row.run_id, sha: row.sha, at: Number(row.created_at) }));
    },
    writers: writersOf,
    noteWriters,
    settleWriters() {
      inTransaction(db, () => { for (const id of commits.written()) noteWriters(id); });
    },
    setReviewManifest(id, sha256) {
      if (mustGet(id).purpose !== "review") throw new WorkspaceError(409, `workspace ${id} is no review checkout`);
      db.prepare("UPDATE workspaces SET review_manifest_sha256 = ?, updated_at = ? WHERE id = ?").run(sha256, now(), id);
    },
    reviewManifest(id) {
      const row = db.prepare("SELECT review_manifest_sha256 AS sha FROM workspaces WHERE id = ?").get(id) as { sha: string | null } | undefined;
      return row?.sha ?? null;
    },
    lease: leaseOf,
    takeForRun(workspaceId, runId, options = {}) {
      checkWritable(workspaceId);
      if (runEnded(runId)) throw new WorkspaceError(409, `run ${runId} has ended; an ended run cannot take a lease`);
      return inTransaction(db, (): TakeResult => {
        const at = now();
        reclaimIfEnded(workspaceId, at);
        const current = holderRow(workspaceId);
        if (current?.holder_kind === "run" && current.run_id === runId) return { granted: true, lease: leaseOf(workspaceId)! };
        const elsewhere = db.prepare("SELECT workspace_id FROM workspace_lease_holders WHERE run_id = ?").get(runId) as { workspace_id: string } | undefined;
        if (elsewhere) throw new WorkspaceError(409, `run ${runId} already holds the lease of workspace ${elsewhere.workspace_id}; a run writes in one workspace`);
        const queued = waiters(workspaceId);
        // The lease is free and nobody is ahead in line (a paused run is
        // ahead of everyone while the owner holds it).
        if (!current && !queued.some((waiting) => waiting !== runId && !runEnded(waiting))) {
          grantToRun(workspaceId, runId, options.ttlMs ?? DEFAULT_LEASE_TTL_MS, at, null);
          return { granted: true, lease: leaseOf(workspaceId)! };
        }
        if (!current) {
          // Free, but others were waiting first: they go first.
          const outcome = handOn(workspaceId, at);
          if (outcome.start === runId) return { granted: true, lease: leaseOf(workspaceId)! };
        }
        if (!queued.includes(runId)) {
          const waitingElsewhere = db.prepare("SELECT workspace_id FROM workspace_lease_waiters WHERE run_id = ?").get(runId) as { workspace_id: string } | undefined;
          if (waitingElsewhere) throw new WorkspaceError(409, `run ${runId} already waits for workspace ${waitingElsewhere.workspace_id}`);
          const { seq } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM workspace_lease_waiters WHERE workspace_id = ?").get(workspaceId) as { seq: number };
          db.prepare("INSERT INTO workspace_lease_waiters (workspace_id, run_id, since, seq) VALUES (?, ?, ?, ?)").run(workspaceId, runId, at, seq);
          event(workspaceId, "queued", runHolder(runId), null, at);
        }
        const lease = leaseOf(workspaceId)!;
        return { granted: false, heldBy: lease.holder, position: lease.waiting.indexOf(runId) + 1 };
      });
    },
    release(workspaceId, runId, reason) {
      mustGet(workspaceId);
      return inTransaction(db, () => {
        const at = now();
        const current = holderRow(workspaceId);
        if (current?.holder_kind === "run" && current.run_id === runId) {
          db.prepare("DELETE FROM workspace_lease_holders WHERE workspace_id = ?").run(workspaceId);
          event(workspaceId, "released", runHolder(runId), reason, at);
          return handOn(workspaceId, at);
        }
        if (current?.holder_kind === "owner" && current.paused_run_id === runId) {
          db.prepare("UPDATE workspace_lease_holders SET paused_run_id = NULL WHERE workspace_id = ?").run(workspaceId);
          event(workspaceId, "left_queue", runHolder(runId), reason, at);
          return NO_OUTCOME;
        }
        if (db.prepare("DELETE FROM workspace_lease_waiters WHERE workspace_id = ? AND run_id = ?").run(workspaceId, runId).changes) {
          event(workspaceId, "left_queue", runHolder(runId), reason, at);
        }
        return NO_OUTCOME;
      });
    },
    renew(workspaceId, runId, options = {}) {
      return inTransaction(db, () => {
        const current = holderRow(workspaceId);
        if (current?.holder_kind !== "run" || current.run_id !== runId) throw new WorkspaceError(409, `run ${runId} does not hold the lease of workspace ${workspaceId}`);
        const at = now();
        db.prepare("UPDATE workspace_lease_holders SET expires_at = ? WHERE workspace_id = ?").run(at + (options.ttlMs ?? DEFAULT_LEASE_TTL_MS), workspaceId);
        event(workspaceId, "renewed", runHolder(runId), null, at);
        return leaseOf(workspaceId)!;
      });
    },
    ownerTake(workspaceId, reason) {
      checkWritable(workspaceId);
      return inTransaction(db, () => {
        const at = now();
        reclaimIfEnded(workspaceId, at);
        const current = holderRow(workspaceId);
        if (current?.holder_kind === "owner") return NO_OUTCOME;
        if (current?.holder_kind === "merge") {
          throw new WorkspaceError(409, `Hattera is merging into workspace ${workspaceId} (merge ${current.job_id}); take it over when the merge ends, so the worktree is never left half merged`);
        }
        const paused = current?.holder_kind === "run" ? current.run_id : null;
        db.prepare("DELETE FROM workspace_lease_holders WHERE workspace_id = ?").run(workspaceId);
        db.prepare("INSERT INTO workspace_lease_holders (workspace_id, holder_kind, run_id, since, expires_at, paused_run_id) VALUES (?, 'owner', NULL, ?, NULL, ?)")
          .run(workspaceId, at, paused);
        event(workspaceId, "owner_took", "owner", reason ?? (paused ? `paused run ${paused} after its current turn` : null), at);
        return { start: null, pause: paused };
      });
    },
    ownerRelease(workspaceId, reason) {
      mustGet(workspaceId);
      return inTransaction(db, () => {
        const at = now();
        const current = holderRow(workspaceId);
        if (current?.holder_kind !== "owner") throw new WorkspaceError(409, `the owner does not hold the lease of workspace ${workspaceId}`);
        db.prepare("DELETE FROM workspace_lease_holders WHERE workspace_id = ?").run(workspaceId);
        event(workspaceId, "owner_released", "owner", reason ?? null, at);
        if (current.paused_run_id !== null && !runEnded(current.paused_run_id)) {
          grantToRun(workspaceId, current.paused_run_id, DEFAULT_LEASE_TTL_MS, at, "handed back by the owner");
          return { start: current.paused_run_id, pause: null };
        }
        return handOn(workspaceId, at);
      });
    },
    mergeTake(workspaceId, jobId, reason) {
      const workspace = mustGet(workspaceId);
      if (workspace.purpose !== "integration") throw new WorkspaceError(409, `workspace ${workspaceId} is a ${workspace.purpose} workspace; the merge job merges into an integration workspace only`);
      return inTransaction(db, (): MergeTakeResult => {
        const at = now();
        const reclaimed = reclaimIfEnded(workspaceId, at) ?? NO_OUTCOME;
        const current = holderRow(workspaceId);
        if (current) return { granted: false, heldBy: holderOf(current), waiting: waiters(workspaceId).length, outcome: reclaimed };
        // Free, but runs asked first: the oldest goes first, and the merge
        // is refused rather than jumping the line.
        const outcome = handOn(workspaceId, at);
        if (outcome.start) return { granted: false, heldBy: runHolder(outcome.start), waiting: waiters(workspaceId).length, outcome };
        db.prepare("INSERT INTO workspace_lease_holders (workspace_id, holder_kind, run_id, since, expires_at, paused_run_id, job_id) VALUES (?, 'merge', NULL, ?, NULL, NULL, ?)")
          .run(workspaceId, at, jobId);
        event(workspaceId, "granted", mergeHolder(jobId), reason ?? null, at);
        return { granted: true, lease: leaseOf(workspaceId)! };
      });
    },
    mergeRelease(workspaceId, jobId, reason, kind = "released") {
      mustGet(workspaceId);
      return inTransaction(db, () => {
        const at = now();
        const current = holderRow(workspaceId);
        if (current?.holder_kind !== "merge" || current.job_id !== jobId) throw new WorkspaceError(409, `merge ${jobId} does not hold the lease of workspace ${workspaceId}`);
        db.prepare("DELETE FROM workspace_lease_holders WHERE workspace_id = ?").run(workspaceId);
        event(workspaceId, kind, mergeHolder(jobId), reason, at);
        return handOn(workspaceId, at);
      });
    },
    mergeHolders() {
      return (db.prepare("SELECT workspace_id, job_id, since FROM workspace_lease_holders WHERE holder_kind = 'merge' ORDER BY since, workspace_id").all() as
        { workspace_id: string; job_id: string; since: number }[]).map((found) => ({ workspaceId: found.workspace_id, jobId: found.job_id, since: Number(found.since) }));
    },
    dueLeases() {
      return (db.prepare("SELECT workspace_id, run_id FROM workspace_lease_holders WHERE holder_kind = 'run' AND expires_at <= ? ORDER BY expires_at").all(now()) as
        { workspace_id: string; run_id: string }[]).map((found) => ({ workspaceId: found.workspace_id, runId: found.run_id }));
    },
    expireDue() {
      return inTransaction(db, () => {
        const at = now();
        const due = db.prepare("SELECT workspace_id, run_id FROM workspace_lease_holders WHERE holder_kind = 'run' AND expires_at <= ? ORDER BY expires_at").all(at) as
          { workspace_id: string; run_id: string }[];
        return due.map(({ workspace_id: workspaceId, run_id: runId }) => {
          db.prepare("DELETE FROM workspace_lease_holders WHERE workspace_id = ?").run(workspaceId);
          event(workspaceId, "expired", runHolder(runId), null, at);
          return { workspaceId, expiredRunId: runId, outcome: handOn(workspaceId, at) };
        });
      });
    },
    nextExpiry() {
      const found = db.prepare("SELECT min(expires_at) AS at FROM workspace_lease_holders WHERE holder_kind = 'run'").get() as { at: number | null };
      return found.at === null ? null : Number(found.at);
    },
    reconcile() {
      return inTransaction(db, () => {
        const at = now();
        const released: { workspaceId: string; endedRunId: string | null; outcome: LeaseOutcome }[] = [];
        const holders = db.prepare("SELECT workspace_id, run_id FROM workspace_lease_holders WHERE holder_kind = 'run' ORDER BY workspace_id").all() as
          { workspace_id: string; run_id: string }[];
        for (const { workspace_id: workspaceId, run_id: runId } of holders) {
          const outcome = reclaimIfEnded(workspaceId, at);
          if (outcome) released.push({ workspaceId, endedRunId: runId, outcome });
        }
        const owned = db.prepare("SELECT workspace_id FROM workspace_lease_holders WHERE holder_kind = 'owner' AND paused_run_id IS NOT NULL").all() as { workspace_id: string }[];
        for (const { workspace_id: workspaceId } of owned) reclaimIfEnded(workspaceId, at);
        const waiting = db.prepare("SELECT DISTINCT workspace_id FROM workspace_lease_waiters").all() as { workspace_id: string }[];
        for (const { workspace_id: workspaceId } of waiting) {
          for (const runId of waiters(workspaceId)) {
            if (!runEnded(runId)) continue;
            db.prepare("DELETE FROM workspace_lease_waiters WHERE run_id = ?").run(runId);
            event(workspaceId, "left_queue", runHolder(runId), "its run ended while waiting", at);
          }
          if (!holderRow(workspaceId)) {
            const outcome = handOn(workspaceId, at);
            if (outcome.start) released.push({ workspaceId, endedRunId: null, outcome });
          }
        }
        return released;
      });
    },
    history(workspaceId) {
      return (db.prepare("SELECT * FROM workspace_lease_events WHERE workspace_id = ? ORDER BY id").all(workspaceId) as
        { id: number; workspace_id: string; event: LeaseEvent; holder: LeaseHolder; reason: string | null; at: number }[]).map((found) => ({
        id: Number(found.id), workspaceId: found.workspace_id, event: found.event, holder: found.holder, reason: found.reason, at: Number(found.at),
      }));
    },
  };
}
