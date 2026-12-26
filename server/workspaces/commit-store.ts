// The database half of commit-makers.ts (0102): who made each commit and
// which commits a piece of work is. No git here.
import type { DatabaseSync } from "node:sqlite";

import { tablesOf } from "../hdb/sql.ts";
import { inTransaction } from "../routing/transaction.ts";

/** Who may have made a commit. `merge`: Hattera's own merge, nobody's work. */
export type CommitMaker = `run:${string}` | "owner" | "merge" | "unknown";

/** What was in a work copy at one reading. */
export interface CopyState {
  head: string;
  defaultTip: string | null;
  /** A hash of what no commit held, or null when there was nothing. */
  uncommitted: string | null;
  leftBy: readonly CommitMaker[];
}

/** The last reading of a work copy, taken when who may write there changed. */
export interface Reading extends CopyState {
  id: number;
  /** Everybody who could write there since: more than one when a later
   * reading failed. */
  writers: CommitMaker[];
  /** Whose turn it is by the newest reading, failed or not. */
  writer: CommitMaker | null;
  /** The newest reading failed. */
  stale: boolean;
}

export interface WorkMakers {
  /** How many commits it is. */
  commits: number;
  /** Runs that made some of it. */
  runs: string[];
  /** The owner made some of it. */
  owner: boolean;
  /** Nobody recorded accounts for some of it. */
  unknown: boolean;
}

/** Who made the commits of a piece of work, or of every one. A work with no
 * range recorded is absent: which commits it is, is not known. */
export function whoMade(db: DatabaseSync, workId?: string): Map<string, WorkMakers> {
  const found = new Map<string, WorkMakers>();
  if (!tablesOf(db, ["work_ranges"]).size) return found;
  const where = workId === undefined ? "" : "WHERE work_id = ?";
  const args = workId === undefined ? [] : [workId];
  for (const row of db.prepare(`SELECT work_id, json_array_length(commits_json) AS commits FROM work_ranges ${where}`).all(...args) as { work_id: string; commits: number }[]) {
    found.set(row.work_id, { commits: Number(row.commits), runs: [], owner: false, unknown: false });
  }
  // The makers of each commit, and of what it may be a copy of: a commit with
  // the same change, made in a time that began before this one was seen.
  const rows = db.prepare(`WITH work AS (SELECT r.work_id, c.value AS sha FROM work_ranges r, json_each(r.commits_json) c ${where})
    SELECT DISTINCT w.work_id, m.maker FROM work w LEFT JOIN commit_makers m ON m.sha = w.sha
    UNION SELECT w.work_id, o.maker FROM work w JOIN commit_makers m ON m.sha = w.sha JOIN commit_makers o ON o.patch = m.patch AND o.sha <> m.sha AND o.began < m.seen`).all(...args) as { work_id: string; maker: CommitMaker | null }[];
  for (const { work_id, maker } of rows) {
    const work = found.get(work_id)!;
    if (maker === null || maker === "unknown") work.unknown = true;
    else if (maker === "owner") work.owner = true;
    else if (maker !== "merge") work.runs.push(maker.slice("run:".length));
  }
  return found;
}

export interface CommitStore {
  last(workspaceId: string): Reading | null;
  /** Records a reading and who writes from now on, and with it the commits
   * that came in since `began`, the reading before. `state` null: it could
   * not be read. */
  put(workspaceId: string, writer: CommitMaker | null, state: CopyState | null, came?: { began: number; made: readonly { sha: string; patch: string | null; makers: readonly CommitMaker[] }[] }): void;
  makersOf(sha: string): CommitMaker[];
  /** Whether the commit had its maker by that reading, of any work copy. */
  seenBy(sha: string, readingId: number): boolean;
  /** Whether it was made in one of these work copies. */
  madeIn(sha: string, workspaceIds: readonly string[]): boolean;
  /** Where the default branch was at the readings of these work copies,
   * newest first. */
  defaultTips(workspaceIds: readonly string[]): string[];
  setWork(workId: string, work: { base: string; head: string; commits: readonly string[] }): void;
}

export function createCommitStore(db: DatabaseSync, now: () => number): CommitStore {
  const marks = (ids: readonly string[]) => ids.map(() => "?").join(", ");
  return {
    last(workspaceId) {
      const rows = db.prepare(`SELECT * FROM copy_heads WHERE workspace_id = ?1
        AND id >= (SELECT max(id) FROM copy_heads WHERE workspace_id = ?1 AND head_sha IS NOT NULL) ORDER BY id`).all(workspaceId) as
        { id: number; head_sha: string; default_sha: string | null; uncommitted: string | null; left_by_json: string; writer: CommitMaker | null }[];
      const [read] = rows;
      if (!read) return null;
      return { id: Number(read.id), head: read.head_sha, defaultTip: read.default_sha, uncommitted: read.uncommitted, leftBy: JSON.parse(read.left_by_json) as CommitMaker[],
        writers: [...new Set(rows.flatMap((row) => row.writer ?? []))], writer: rows.at(-1)!.writer, stale: rows.length > 1 };
    },
    put(workspaceId, writer, state, came) {
      inTransaction(db, () => {
        const { lastInsertRowid: id } = db.prepare("INSERT INTO copy_heads (workspace_id, head_sha, default_sha, uncommitted, left_by_json, writer, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(workspaceId, state?.head ?? null, state?.defaultTip ?? null, state?.uncommitted ?? null, JSON.stringify(state?.leftBy ?? []), writer, now());
        const add = db.prepare("INSERT INTO commit_makers (sha, maker, workspace_id, patch, began, seen) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
        for (const { sha, patch, makers } of came?.made ?? []) for (const maker of makers) add.run(sha, maker, workspaceId, patch, came!.began, id);
      });
    },
    makersOf: (sha) => (db.prepare("SELECT maker FROM commit_makers WHERE sha = ?").all(sha) as { maker: CommitMaker }[]).map((row) => row.maker),
    seenBy: (sha, readingId) => db.prepare("SELECT 1 FROM commit_makers WHERE sha = ? AND seen <= ?").get(sha, readingId) !== undefined,
    madeIn: (sha, workspaceIds) => db.prepare(`SELECT 1 FROM commit_makers WHERE sha = ? AND workspace_id IN (${marks(workspaceIds)})`).get(sha, ...workspaceIds) !== undefined,
    defaultTips: (workspaceIds) => (db.prepare(`SELECT default_sha AS sha FROM copy_heads WHERE workspace_id IN (${marks(workspaceIds)}) AND default_sha IS NOT NULL GROUP BY default_sha ORDER BY max(id) DESC`)
      .all(...workspaceIds) as { sha: string }[]).map((row) => row.sha),
    setWork(workId, work) {
      db.prepare(`INSERT INTO work_ranges (work_id, base_sha, head_sha, commits_json, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (work_id) DO UPDATE SET base_sha = excluded.base_sha, head_sha = excluded.head_sha, commits_json = excluded.commits_json, created_at = excluded.created_at`)
        .run(workId, work.base, work.head, JSON.stringify(work.commits), now());
    },
  };
}
