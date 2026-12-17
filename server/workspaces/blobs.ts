// Content-addressed blobs for evidence (P2-22): a command's full output is
// one file under the data folder, named by its sha256, indexed in `blobs`.
// The same content is stored once. A blob's file is written to a temporary
// name and renamed, so a crash leaves no half file under the real name.
//
// Retention (Q60's default, `prune`): a blob goes when it is older than
// `maxAgeMs` (30 days), or, per project, oldest first while the project's
// stored blobs pass `maxBytesPerProject` (5 GB). Never one that evidence of
// a run still going names. Its row stays, with `pruned_at`, so evidence
// rows (append-only) keep pointing at a known blob.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { ulid } from "../hdb/ulid.ts";

export const BLOB_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
export const BLOB_MAX_BYTES_PER_PROJECT = 5 * 1024 ** 3;

export interface Blob {
  sha256: string;
  size: number;
  createdAt: number;
  prunedAt: number | null;
}

export interface BlobStore {
  /** Stores the content (once per sha256) and returns its blob. */
  put(content: Buffer | string): Blob;
  get(sha256: string): Blob | null;
  /** The content, or null when the blob was pruned or never stored. */
  read(sha256: string): Buffer | null;
  /** Removes blob files by retention; returns the pruned blobs' sha256. */
  prune(options: { liveRun(runId: string): boolean; maxAgeMs?: number; maxBytesPerProject?: number }): string[];
}

interface BlobRow {
  sha256: string;
  size: number;
  created_at: number;
  pruned_at: number | null;
}

const toBlob = (row: BlobRow): Blob => ({ sha256: row.sha256, size: Number(row.size), createdAt: Number(row.created_at), prunedAt: row.pruned_at === null ? null : Number(row.pruned_at) });

export function createBlobStore(hdb: { db: DatabaseSync }, dir: string, now: () => number = Date.now): BlobStore {
  const { db } = hdb;
  const pathOf = (sha256: string) => join(dir, sha256.slice(0, 2), sha256);
  const get = (sha256: string): Blob | null => {
    const row = db.prepare("SELECT * FROM blobs WHERE sha256 = ?").get(sha256) as BlobRow | undefined;
    return row ? toBlob(row) : null;
  };

  return {
    put(content) {
      const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : content;
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const path = pathOf(sha256);
      if (!existsSync(path)) {
        mkdirSync(join(dir, sha256.slice(0, 2)), { recursive: true });
        const temporary = `${path}.${ulid()}.part`;
        writeFileSync(temporary, bytes, { mode: 0o600 });
        renameSync(temporary, path);
      }
      const at = now();
      // A blob pruned earlier and stored again is live again.
      db.prepare(`INSERT INTO blobs (sha256, size, created_at, pruned_at) VALUES (?, ?, ?, NULL)
        ON CONFLICT (sha256) DO UPDATE SET pruned_at = NULL, created_at = CASE WHEN blobs.pruned_at IS NULL THEN blobs.created_at ELSE excluded.created_at END`)
        .run(sha256, bytes.length, at);
      return get(sha256)!;
    },
    get,
    read(sha256) {
      const blob = get(sha256);
      if (!blob || blob.prunedAt !== null) return null;
      const path = pathOf(sha256);
      return existsSync(path) ? readFileSync(path) : null;
    },
    prune(options) {
      const at = now();
      const maxAge = options.maxAgeMs ?? BLOB_MAX_AGE_MS;
      const maxBytes = options.maxBytesPerProject ?? BLOB_MAX_BYTES_PER_PROJECT;
      const stored = (db.prepare("SELECT * FROM blobs WHERE pruned_at IS NULL ORDER BY created_at, sha256").all() as unknown as BlobRow[]).map(toBlob);
      const users = db.prepare("SELECT DISTINCT run_id, project_id FROM evidence WHERE blob_sha = ?");
      const held = new Set<string>();
      const projectsOf = new Map<string, string[]>();
      for (const blob of stored) {
        const rows = users.all(blob.sha256) as { run_id: string | null; project_id: string }[];
        if (rows.some((row) => row.run_id !== null && options.liveRun(row.run_id))) held.add(blob.sha256);
        projectsOf.set(blob.sha256, [...new Set(rows.map((row) => row.project_id))]);
      }
      const pruned = new Set<string>();
      for (const blob of stored) if (!held.has(blob.sha256) && at - blob.createdAt >= maxAge) pruned.add(blob.sha256);
      // Per project, oldest first, until what is left fits.
      const projects = new Set([...projectsOf.values()].flat());
      for (const project of projects) {
        const own = stored.filter((blob) => projectsOf.get(blob.sha256)!.includes(project));
        let total = own.filter((blob) => !pruned.has(blob.sha256)).reduce((sum, blob) => sum + blob.size, 0);
        for (const blob of own) {
          if (total <= maxBytes) break;
          if (pruned.has(blob.sha256) || held.has(blob.sha256)) continue;
          pruned.add(blob.sha256);
          total -= blob.size;
        }
      }
      for (const sha256 of pruned) {
        rmSync(pathOf(sha256), { force: true });
        db.prepare("UPDATE blobs SET pruned_at = ? WHERE sha256 = ?").run(at, sha256);
      }
      return [...pruned];
    },
  };
}
