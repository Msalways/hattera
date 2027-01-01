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
  /** The newest change of writers the reading knew of; the newest there is
   * when left out. */
  covers?: number;
}

/** The last reading of a work copy, and who wrote there since. For one never
 * read, the head Hattera had recorded when somebody first began. */
export interface Reading extends Omit<CopyState, "heads"> {
  /** 0 when it was never read. */
  id: number;
  /** The newest reading, given up or not. */
  newest: number;
  covers: number;
  /** Everybody who wrote there since. Not who only begins now: they wait for
   * the reading. When a later reading was given up they did not, and
   * `unknown` too: what it would have told apart is lost. */
  writers: CommitMaker[];
  /** Who writes now. */
  now: CommitMaker[];
  /** When nobody wrote there since, in ms. `to` null: still. */
  quiet: { from: number; to: number | null }[];
  /** Who writes changed since, or a later reading was given up. */
  owed: boolean;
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
const addMaker = (work: WorkMakers, maker: CommitMaker | null): void => {
  if (maker === null || maker === "unknown") work.unknown = true;
  else if (maker === "owner") work.owner = true;
  else if (maker !== "merge") work.runs.push(maker.slice("run:".length));
};
/** The same of makers already told apart; none given is not known. */
export function workMakersOf(makers: readonly CommitMaker[] | undefined): WorkMakers {
  const work: WorkMakers = { runs: [], owner: false, unknown: makers === undefined };
  for (const maker of makers ?? []) addMaker(work, maker);
  return work;
}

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
    addMaker(found.get(work_id)!, maker);
  }
  return found;
}

export interface CommitStore {
  /** Null when nothing is known of it. */
  last(workspaceId: string): Reading | null;
  /** The newest reading's id, given up or not; 0 for none. */
  newest(workspaceId: string): number;
  /** Records who writes in a work copy from now on, if that changed. Inside the
   * transaction that changed it. */
  writersNow(workspaceId: string, writers: readonly CommitMaker[], head: string | null): void;
  /** Work copies where somebody writes, as last recorded. */
  written(): string[];
  /** Work copies that are owed a reading. */
  owed(): string[];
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
  /** The makers recorded for a commit, and for what it may be a copy of. */
  recordedFor(sha: string): CommitMaker[];
  /** Those of other commits with this change. */
  copiesOf(sha: string, patch: string | null): CommitMaker[];
  /** The commits setWork recorded. */
  workOf(workId: string): { head: string; commits: string[] } | null;
  setWork(workId: string, work: { base: string; head: string; commits: readonly string[] }): void;
}

export function createCommitStore(db: DatabaseSync, now: () => number): CommitStore {
  const marks = (ids: readonly string[]) => ids.map(() => "?").join(", ");
  const newest = (workspaceId: string) => Number((db.prepare("SELECT max(id) AS id FROM copy_heads WHERE workspace_id = ?").get(workspaceId) as { id: number | null }).id ?? 0);
  const changesSince = (workspaceId: string, id: number) => (db.prepare("SELECT id, writers_json, head_sha, created_at FROM writer_changes WHERE workspace_id = ? AND id > ? ORDER BY id").all(workspaceId, id) as
    { id: number; writers_json: string; head_sha: string | null; created_at: number }[]).map((row) => ({ id: Number(row.id), writers: JSON.parse(row.writers_json) as CommitMaker[], head: row.head_sha, at: Number(row.created_at) }));
  return {
    last(workspaceId) {
      const read = db.prepare("SELECT * FROM copy_heads WHERE workspace_id = ? AND head_sha IS NOT NULL ORDER BY id DESC LIMIT 1").get(workspaceId) as
        { id: number; head_sha: string; default_shas_json: string; uncommitted: string | null; left_by_json: string; writers_json: string; covers: number } | undefined;
      const changes = changesSince(workspaceId, Number(read?.covers ?? 0));
      const [first] = changes;
      const head = read?.head_sha ?? first?.head;
      if (!head) return null;
      const givenUp = db.prepare("SELECT writers_json FROM copy_heads WHERE workspace_id = ? AND id > ? ORDER BY id").all(workspaceId, Number(read?.id ?? 0)) as { writers_json: string }[];
      const before = read ? JSON.parse(read.writers_json) as CommitMaker[] : [];
      // Whatever came in while nobody wrote is no writer's. Before the reading,
      // or before anybody first began, it was there already.
      const times = [{ writers: before, at: 0 }, ...changes];
      const quiet = times.flatMap((time, index) => (time.writers.length ? [] : [{ from: time.at, to: times[index + 1]?.at ?? null }]));
      return { id: Number(read?.id ?? 0), newest: newest(workspaceId), covers: Number(changes.at(-1)?.id ?? read?.covers ?? 0), head,
        defaults: read ? JSON.parse(read.default_shas_json) as string[] : [], uncommitted: read?.uncommitted ?? null, leftBy: read ? JSON.parse(read.left_by_json) as CommitMaker[] : [],
        writers: [...new Set([...before, ...changes.slice(0, -1).flatMap((change) => change.writers), ...givenUp.flatMap((row) => JSON.parse(row.writers_json) as CommitMaker[]), ...(givenUp.length ? ["unknown" as const] : [])])],
        now: changes.at(-1)?.writers ?? before, quiet, owed: !read || changes.length > 0 || givenUp.length > 0 };
    },
    newest,
    writersNow(workspaceId, writers, head) {
      const [last] = changesSince(workspaceId, 0).slice(-1);
      if (JSON.stringify(last?.writers ?? []) === JSON.stringify(writers)) return;
      // The computer's own clock, which commits are dated by too.
      db.prepare("INSERT INTO writer_changes (workspace_id, writers_json, head_sha, created_at) VALUES (?, ?, ?, ?)").run(workspaceId, JSON.stringify(writers), head, Date.now());
    },
    written: () => (db.prepare("SELECT workspace_id FROM writer_changes WHERE id IN (SELECT max(id) FROM writer_changes GROUP BY workspace_id) AND writers_json <> '[]'").all() as { workspace_id: string }[]).map((row) => row.workspace_id),
    owed: () => (db.prepare(`SELECT c.workspace_id FROM writer_changes c JOIN workspaces w ON w.id = c.workspace_id AND w.state NOT IN ('removed', 'archived')
      GROUP BY c.workspace_id HAVING max(c.id) > coalesce((SELECT max(h.covers) FROM copy_heads h WHERE h.workspace_id = c.workspace_id AND h.head_sha IS NOT NULL), 0)`).all() as { workspace_id: string }[]).map((row) => row.workspace_id),
    put({ id: workspaceId, projectId, componentId }, writers, state, came) {
      inTransaction(db, () => {
        const covers = state?.covers ?? Number(changesSince(workspaceId, 0).at(-1)?.id ?? 0);
        const { lastInsertRowid: id } = db.prepare("INSERT INTO copy_heads (workspace_id, head_sha, default_shas_json, uncommitted, left_by_json, writers_json, covers, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .run(workspaceId, state?.head ?? null, JSON.stringify(state?.defaults ?? []), state?.uncommitted ?? null, JSON.stringify(state?.leftBy ?? []), JSON.stringify(writers), covers, now());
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
      const open = (workspaceId: string, writers: string) => (changesSince(workspaceId, 0).at(-1)?.writers ?? JSON.parse(writers) as CommitMaker[]).length > 0;
      return heads.map(({ sha, first }) => {
        const held: string[] = [];
        for (const workspaceId of workspaceIds) {
          type Row = { head_sha: string | null; writers_json: string } | undefined;
          const later = next.get(workspaceId, first) as Row;
          const newest = later ?? last.get(workspaceId) as Row;
          // Never read: nobody has worked there since this is recorded.
          if (!newest) continue;
          if (newest.head_sha === null || (!later && open(workspaceId, newest.writers_json))) return { sha, held: null };
          held.push(newest.head_sha);
        }
        return { sha, held };
      });
    },
    recordedFor: (sha) => (db.prepare(`SELECT maker FROM commit_makers WHERE sha = ?1
      UNION SELECT o.maker FROM commit_makers m JOIN commit_makers o ON o.patch = m.patch AND o.sha <> m.sha AND o.began < m.seen WHERE m.sha = ?1`).all(sha) as { maker: CommitMaker }[]).map((row) => row.maker),
    copiesOf: (sha, patch) => (db.prepare("SELECT DISTINCT maker FROM commit_makers WHERE patch = ? AND sha <> ?").all(patch, sha) as { maker: CommitMaker }[]).map((row) => row.maker),
    workOf(workId) {
      const row = db.prepare("SELECT head_sha, commits_json FROM work_ranges WHERE work_id = ?").get(workId) as { head_sha: string; commits_json: string } | undefined;
      return row ? { head: row.head_sha, commits: JSON.parse(row.commits_json) as string[] } : null;
    },
    setWork(workId, work) {
      db.prepare(`INSERT INTO work_ranges (work_id, base_sha, head_sha, commits_json, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (work_id) DO UPDATE SET base_sha = excluded.base_sha, head_sha = excluded.head_sha, commits_json = excluded.commits_json, created_at = excluded.created_at`)
        .run(workId, work.base, work.head, JSON.stringify(work.commits), now());
    },
  };
}
