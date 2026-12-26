// The database half of commit-makers.ts (0105): who made each commit and
// which commits a piece of work is. No git here.
import type { DatabaseSync } from "node:sqlite";

import { tablesOf } from "../hdb/sql.ts";
import { inTransaction } from "../routing/transaction.ts";

/** Who may have made a commit. `merge`: Hattera's own merge, nobody's work. */
export type CommitMaker = `run:${string}` | "owner" | "merge" | "unknown";

/** What was in a work copy at one reading. */
export interface CopyState {
  head: string;
  /** Where the default branch was, and what it follows elsewhere. */
  defaults: readonly string[];
  /** A hash of what no commit held, or null when there was nothing. */
  uncommitted: string | null;
  leftBy: readonly CommitMaker[];
  /** What every ref and work copy of the project was at. */
  heads: readonly string[];
}

/** The last reading of a work copy, taken when who may write there changed. */
export interface Reading extends Omit<CopyState, "heads"> {
  id: number;
  /** The newest reading, failed or not. */
  newest: number;
  /** Everybody who could write there since. When a later reading failed or
   * came too late, `unknown` too: what it would have told apart is lost. */
  writers: CommitMaker[];
  /** Who writes by the newest reading, failed or not. */
  now: CommitMaker[];
  /** The newest reading failed. */
  stale: boolean;
}

export interface WorkMakers {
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
  for (const row of db.prepare(`SELECT work_id FROM work_ranges ${where}`).all(...args) as { work_id: string }[]) {
    found.set(row.work_id, { runs: [], owner: false, unknown: false });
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
  put(at: { id: string; projectId: string; componentId: string }, writers: readonly CommitMaker[], state: CopyState | null, came?: { began: number; made: readonly { sha: string; patch: string | null; makers: readonly CommitMaker[] }[] }): void;
  makersOf(sha: string): CommitMaker[];
  /** What stood somewhere in the project by that reading. */
  stoodBy(at: { projectId: string; componentId: string }, readingId: number): string[];
  /** Whether the commit had its maker by that reading, of any work copy. */
  seenBy(sha: string, readingId: number): boolean;
  /** The heads of the default branch recorded in these work copies. `held`:
   * where each work copy was by the first reading from then on. What it held
   * by then did not come from that head as far as is known: whoever wrote
   * there may have moved the default branch. Null when a work copy is still
   * being written since before. */
  defaultHeads(workspaceIds: readonly string[]): { sha: string; held: readonly string[] | null }[];
  setWork(workId: string, work: { base: string; head: string; commits: readonly string[] }): void;
}

export function createCommitStore(db: DatabaseSync, now: () => number): CommitStore {
  const marks = (ids: readonly string[]) => ids.map(() => "?").join(", ");
  return {
    last(workspaceId) {
      const rows = db.prepare(`SELECT * FROM copy_heads WHERE workspace_id = ?1
        AND id >= (SELECT max(id) FROM copy_heads WHERE workspace_id = ?1 AND head_sha IS NOT NULL) ORDER BY id`).all(workspaceId) as
        { id: number; head_sha: string; default_shas_json: string; uncommitted: string | null; left_by_json: string; writers_json: string }[];
      const [read] = rows;
      if (!read) return null;
      return { id: Number(read.id), newest: Number(rows.at(-1)!.id), head: read.head_sha, defaults: JSON.parse(read.default_shas_json) as string[], uncommitted: read.uncommitted, leftBy: JSON.parse(read.left_by_json) as CommitMaker[],
        writers: [...new Set([...rows.flatMap((row) => JSON.parse(row.writers_json) as CommitMaker[]), ...(rows.length > 1 ? ["unknown" as const] : [])])], now: JSON.parse(rows.at(-1)!.writers_json) as CommitMaker[], stale: rows.length > 1 };
    },
    put({ id: workspaceId, projectId, componentId }, writers, state, came) {
      inTransaction(db, () => {
        const { lastInsertRowid: id } = db.prepare("INSERT INTO copy_heads (workspace_id, head_sha, default_shas_json, uncommitted, left_by_json, writers_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(workspaceId, state?.head ?? null, JSON.stringify(state?.defaults ?? []), state?.uncommitted ?? null, JSON.stringify(state?.leftBy ?? []), JSON.stringify(writers), now());
        const stood = db.prepare("INSERT INTO project_heads (project_id, component_id, sha, seen) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING");
        for (const sha of state?.heads ?? []) stood.run(projectId, componentId, sha, id);
        const add = db.prepare("INSERT INTO commit_makers (sha, maker, workspace_id, patch, began, seen) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
        for (const { sha, patch, makers } of came?.made ?? []) for (const maker of makers) add.run(sha, maker, workspaceId, patch, came!.began, id);
      });
    },
    stoodBy: ({ projectId, componentId }, readingId) => (db.prepare("SELECT sha FROM project_heads WHERE project_id = ? AND component_id = ? AND seen <= ?").all(projectId, componentId, readingId) as { sha: string }[]).map((row) => row.sha),
    makersOf: (sha) => (db.prepare("SELECT maker FROM commit_makers WHERE sha = ?").all(sha) as { maker: CommitMaker }[]).map((row) => row.maker),
    seenBy: (sha, readingId) => db.prepare("SELECT 1 FROM commit_makers WHERE sha = ? AND seen <= ?").get(sha, readingId) !== undefined,
    defaultHeads(workspaceIds) {
      const heads = db.prepare(`SELECT d.value AS sha, min(h.id) AS first FROM copy_heads h, json_each(h.default_shas_json) d WHERE h.workspace_id IN (${marks(workspaceIds)}) GROUP BY d.value`).all(...workspaceIds) as { sha: string; first: number }[];
      const next = db.prepare("SELECT head_sha, writers_json FROM copy_heads WHERE workspace_id = ? AND id >= ? ORDER BY id LIMIT 1");
      const last = db.prepare("SELECT head_sha, writers_json FROM copy_heads WHERE workspace_id = ? ORDER BY id DESC LIMIT 1");
      return heads.map(({ sha, first }) => {
        const held: string[] = [];
        for (const workspaceId of workspaceIds) {
          type Row = { head_sha: string | null; writers_json: string } | undefined;
          const later = next.get(workspaceId, first) as Row;
          const newest = later ?? last.get(workspaceId) as Row;
          // Never read: nobody has worked there since this is recorded.
          if (!newest) continue;
          if (newest.head_sha === null || (!later && newest.writers_json !== "[]")) return { sha, held: null };
          held.push(newest.head_sha);
        }
        return { sha, held };
      });
    },
    setWork(workId, work) {
      db.prepare(`INSERT INTO work_ranges (work_id, base_sha, head_sha, commits_json, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (work_id) DO UPDATE SET base_sha = excluded.base_sha, head_sha = excluded.head_sha, commits_json = excluded.commits_json, created_at = excluded.created_at`)
        .run(workId, work.base, work.head, JSON.stringify(work.commits), now());
    },
  };
}
