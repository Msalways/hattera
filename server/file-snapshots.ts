// Saved copies of the files a bot shared, so a link keeps opening after the
// file moved, was renamed, deleted or cleaned up (owner plan A.1).
//
// When a bot reply links a file, or a file_saved event records one, and the
// file passes the very checks the file route makes (server/message-file.ts
// openMessageFile under the message's roots), its bytes are copied here:
//
//   DATA_DIR/file-snapshots/blobs/<sha256>      the bytes, content-addressed
//   DATA_DIR/file-snapshots/threads/<id>.json   one record per copy taken
//
// A record names the thread, the message or event that shared the file, the
// canonical path it was read from and when. The route serves a record's
// bytes only to a request that already holds the same grant the live file
// needs (the message link itself, or the thread's own Library entry), so a
// copy never becomes a path a bot can ask for: it is keyed by an id this
// module minted, never by a path the request spells.
//
// Store policy (written down, and shown in the UI when it bites):
//   - one copy is at most SNAPSHOT_FILE_MAX_BYTES; a larger file is not
//     copied and opens only while the live file is there;
//   - all copies together are at most SNAPSHOT_STORE_MAX_BYTES; past it the
//     least recently saved copies are removed first, whatever links them.
//     Their records stay, marked `evictedAt`, so the panel says the copy was
//     removed to free space instead of a bare "unavailable";
//   - a thread's records go when the thread is deleted; a copy no record
//     names any more is removed in the same pass.
import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";

import { writeFileAtomic } from "./atomic.ts";
import type { OpenedMessageFile } from "./message-file.ts";

export const SNAPSHOT_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const SNAPSHOT_STORE_MAX_BYTES = 512 * 1024 * 1024;

const SHA256 = /^[0-9a-f]{64}$/;
const THREAD_ID = /^[\w-]{1,128}$/;
const SNAPSHOT_ID = /^[\w-]{1,64}$/;

export type SnapshotSource = "link" | "saved";

export interface FileSnapshot {
  id: string;
  threadId: string;
  botId: string;
  source: SnapshotSource;
  /** The bot message whose link was checked (source "link"). */
  messageId?: string;
  /** The file as the link or the saving step spelled it. */
  href?: string;
  /** The tool event that recorded it (source "saved"). */
  eventId?: string;
  turnId?: string;
  /** Canonical absolute path the bytes were read from. */
  path: string;
  name: string;
  mime: string;
  bytes: number;
  sha256: string;
  /** The live file's identity when copied: unchanged means it may be served live. */
  mtimeMs: number;
  savedAt: number;
  /** Set when the copy was removed to keep the store under its limit. */
  evictedAt?: number;
}

export interface CaptureInput {
  threadId: string;
  botId: string;
  source: SnapshotSource;
  messageId?: string;
  href?: string;
  eventId?: string;
  turnId?: string;
  /** An open, already authorized file (openMessageFile). Not closed here. */
  file: OpenedMessageFile;
  /** Canonical path of `file`. */
  path: string;
}

export interface SnapshotStoreOptions {
  dir: string;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  now?: () => number;
}

export type FileSnapshotStore = ReturnType<typeof createFileSnapshotStore>;

export function createFileSnapshotStore(options: SnapshotStoreOptions) {
  const blobs = join(options.dir, "blobs");
  const threads = join(options.dir, "threads");
  const maxFile = options.maxFileBytes ?? SNAPSHOT_FILE_MAX_BYTES;
  const maxTotal = options.maxTotalBytes ?? SNAPSHOT_STORE_MAX_BYTES;
  const now = options.now ?? Date.now;
  // Every write goes through one queue: copies are rare, and one order makes
  // a record and the eviction that may follow it impossible to interleave.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(task: () => Promise<T> | T): Promise<T> => {
    const run = queue.then(task);
    queue = run.catch(() => undefined);
    return run;
  };

  const ensureDirs = () => {
    mkdirSync(blobs, { recursive: true, mode: 0o700 });
    mkdirSync(threads, { recursive: true, mode: 0o700 });
  };
  const indexFile = (threadId: string) => {
    if (!THREAD_ID.test(threadId)) throw new Error("invalid thread id");
    return join(threads, `${threadId}.json`);
  };
  const read = (threadId: string): FileSnapshot[] => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(indexFile(threadId), "utf8"));
      return Array.isArray(parsed) ? parsed.filter(isSnapshot) : [];
    } catch {
      return [];
    }
  };
  const write = (threadId: string, records: readonly FileSnapshot[]) => {
    ensureDirs();
    writeFileAtomic(indexFile(threadId), JSON.stringify(records), { mode: 0o600 });
  };
  const threadIds = (): string[] => {
    try {
      return readdirSync(threads).filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -5)).filter((id) => THREAD_ID.test(id));
    } catch {
      return [];
    }
  };

  /** Copy the open file's bytes into the blob store; its sha256. */
  const copyBlob = async (file: OpenedMessageFile): Promise<{ sha256: string; bytes: number }> => {
    ensureDirs();
    const temp = join(blobs, `.${randomUUID()}.tmp`);
    const hash = createHash("sha256");
    let bytes = 0;
    try {
      await pipeline(
        file.handle.createReadStream({ start: 0, autoClose: false }),
        new Transform({
          transform(chunk: Buffer, _encoding, done) {
            bytes += chunk.length;
            // A file that grew past the limit while being read is not kept.
            if (bytes > maxFile) return done(Object.assign(new Error("file grew past the copy limit"), { code: "too_big" }));
            hash.update(chunk);
            done(null, chunk);
          },
        }),
        createWriteStream(temp, { mode: 0o600, flags: "wx" }),
      );
      const sha256 = hash.digest("hex");
      const target = join(blobs, sha256);
      if (existsSync(target)) unlinkSync(temp);
      else renameSync(temp, target);
      return { sha256, bytes };
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
  };

  /** Remove the least recently saved copies until the store fits, and any
   * copy no record names. Records keep their place, marked evicted. */
  const enforce = (exists?: (threadId: string) => boolean) => {
    const all = new Map<string, FileSnapshot[]>();
    for (const threadId of threadIds()) {
      if (exists && !exists(threadId)) {
        rmSync(indexFile(threadId), { force: true });
        continue;
      }
      all.set(threadId, read(threadId));
    }
    // Newest use per blob decides its age.
    const lastUse = new Map<string, number>();
    for (const records of all.values()) {
      for (const record of records) {
        if (record.evictedAt) continue;
        lastUse.set(record.sha256, Math.max(lastUse.get(record.sha256) ?? 0, record.savedAt));
      }
    }
    let names: string[] = [];
    try {
      names = readdirSync(blobs);
    } catch {
      return;
    }
    const sizes = new Map<string, number>();
    for (const name of names) {
      if (!SHA256.test(name)) continue;
      if (!lastUse.has(name)) {
        rmSync(join(blobs, name), { force: true });
        continue;
      }
      try {
        sizes.set(name, statSync(join(blobs, name)).size);
      } catch {
        // gone already
      }
    }
    let total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
    if (total <= maxTotal) return;
    const evicted = new Set<string>();
    for (const [sha] of [...lastUse].filter(([sha]) => sizes.has(sha)).sort((a, b) => a[1] - b[1])) {
      if (total <= maxTotal) break;
      rmSync(join(blobs, sha), { force: true });
      total -= sizes.get(sha)!;
      evicted.add(sha);
    }
    const at = now();
    for (const [threadId, records] of all) {
      let changed = false;
      const next = records.map((record) => {
        if (record.evictedAt || !evicted.has(record.sha256)) return record;
        changed = true;
        return { ...record, evictedAt: at };
      });
      if (changed) write(threadId, next);
    }
  };

  return {
    /** Take a copy of an authorized open file. Null when it is too big to
     * keep; the existing record when this exact share was copied before. */
    capture(input: CaptureInput): Promise<FileSnapshot | null> {
      return serial(async () => {
        if (input.file.bytes > maxFile) return null;
        const stat = await input.file.handle.stat();
        const records = read(input.threadId);
        const same = records.find((record) => !record.evictedAt && record.source === input.source &&
          record.path === input.path && record.bytes === stat.size && record.mtimeMs === stat.mtimeMs &&
          (input.source === "link" ? record.messageId === input.messageId && record.href === input.href : true));
        if (same) return same;
        let blob: { sha256: string; bytes: number };
        try {
          blob = await copyBlob(input.file);
        } catch (error) {
          if ((error as { code?: unknown }).code === "too_big") return null;
          throw error;
        }
        const record: FileSnapshot = {
          id: randomUUID(),
          threadId: input.threadId,
          botId: input.botId,
          source: input.source,
          ...(input.messageId ? { messageId: input.messageId } : {}),
          ...(input.href ? { href: input.href } : {}),
          ...(input.eventId ? { eventId: input.eventId } : {}),
          ...(input.turnId ? { turnId: input.turnId } : {}),
          path: input.path,
          name: input.file.name,
          mime: input.file.mime,
          bytes: blob.bytes,
          sha256: blob.sha256,
          mtimeMs: stat.mtimeMs,
          savedAt: now(),
        };
        write(input.threadId, [...records, record]);
        enforce();
        return read(input.threadId).find((candidate) => candidate.id === record.id) ?? null;
      });
    },

    /** Every record of a thread, oldest first (evicted ones included). */
    forThread(threadId: string): FileSnapshot[] {
      return THREAD_ID.test(threadId) ? read(threadId) : [];
    },

    find(threadId: string, id: string): FileSnapshot | undefined {
      if (!THREAD_ID.test(threadId) || !SNAPSHOT_ID.test(id)) return undefined;
      return read(threadId).find((record) => record.id === id);
    },

    /** Open a record's bytes, or null when the copy is gone. */
    async open(record: FileSnapshot): Promise<FileHandle | null> {
      if (record.evictedAt || !SHA256.test(record.sha256)) return null;
      let handle: FileHandle;
      try {
        handle = await open(join(blobs, record.sha256), constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0));
      } catch {
        return null;
      }
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== record.bytes) {
        await handle.close().catch(() => undefined);
        return null;
      }
      return handle;
    },

    /** Forget a deleted thread's records and the copies only it named. */
    dropThread(threadId: string): Promise<void> {
      return serial(() => {
        if (!THREAD_ID.test(threadId)) return;
        rmSync(indexFile(threadId), { force: true });
        enforce();
      });
    },

    /** Drop records of threads that no longer exist, then fit the limit. */
    prune(exists: (threadId: string) => boolean): Promise<void> {
      return serial(() => enforce(exists));
    },

    /** Settle queued writes (tests, shutdown). */
    idle(): Promise<void> {
      return serial(() => undefined);
    },
  };
}

function isSnapshot(value: unknown): value is FileSnapshot {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return typeof record.id === "string" && typeof record.threadId === "string" && typeof record.botId === "string" &&
    (record.source === "link" || record.source === "saved") && typeof record.path === "string" &&
    typeof record.name === "string" && typeof record.mime === "string" && typeof record.bytes === "number" &&
    typeof record.sha256 === "string" && SHA256.test(record.sha256) && typeof record.mtimeMs === "number" &&
    typeof record.savedAt === "number";
}
