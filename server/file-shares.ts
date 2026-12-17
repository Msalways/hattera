// What a conversation shared as files, and which bytes a request gets.
//
// Three jobs, each behind the same grant the file route already enforced:
//   - captureMessageLinks / captureSavedFile copy a file into the snapshot
//     store (server/file-snapshots.ts) when a bot reply links it or a
//     file_saved event records it, but only after openMessageFile opened it
//     under the roots that message's links are checked against. A file the
//     route would refuse is never copied, so a copy can never carry a file
//     outside the bot's roots.
//   - openShared picks the live file or the saved copy for a request that
//     already holds a grant (a message link, or a Library entry's id).
//   - library lists the thread's files from what outlives a reload: the
//     saved copies, the persisted file_saved events and the replies' links.
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";

import type { LibraryEntry } from "../shared/api/library.ts";
import type { WireMessage } from "../shared/wire.ts";
import type { FileSnapshot, FileSnapshotStore } from "./file-snapshots.ts";
import { absoluteReferencedPath, messageLinkTargets, openMessageFile, sameReferencedPath, type OpenedMessageFile } from "./message-file.ts";
import { isRuntimeEvent, readRecentLines } from "./thread-events.ts";

/** Links copied per reply: a reply listing a whole folder's files keeps the first few. */
export const LINKS_COPIED_PER_MESSAGE = 20;
export const LIBRARY_MAX_ENTRIES = 200;

export type FileVersion = "current" | "saved";

/** Bytes to stream, and what they are. `source` says whether they are the
 * live file now or the copy saved when it was shared; `current` whether the
 * live file can still be opened (to offer it when a copy was shown). */
export interface SharedFile {
  handle: FileHandle;
  bytes: number;
  name: string;
  mime: string;
  source: FileVersion;
  savedAt?: number;
  current: boolean;
}

/** A refusal with a stable code the client words for people. */
export function shareError(status: number, code: string, message: string): Error & { status: number; code: string } {
  return Object.assign(new Error(message), { status, code });
}

const CODE_BY_STATUS: Record<number, string> = { 404: "missing", 409: "changed", 413: "too_big" };

/** The stable code for an openMessageFile refusal. */
export function openErrorCode(error: unknown): string | undefined {
  const { code, status } = (error ?? {}) as { code?: unknown; status?: unknown };
  if (typeof code === "string") return code;
  return typeof status === "number" ? CODE_BY_STATUS[status] : undefined;
}

export interface FileSharesDeps {
  snapshots: FileSnapshotStore;
  /** The roots a sender's links in a thread are checked against (runtime.ts). */
  rootsFor(senderId: string, threadId: string): string[];
  warn?(message: string): void;
}

/** A recorded tool step that saved a file (from events/<thread>.ndjson). */
export interface SavedFileEvent {
  eventId: string;
  path: string;
  at: number;
  turnId?: string;
}

function baseName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

/** Recorded steps read back per Library request; older ones are listed only
 * through the copies they left. */
export const SAVED_EVENTS_READ = 4_000;

/** The finished file_saved steps in a thread's event log
 * (events/<thread>.ndjson, written by server/harness/bus.ts). */
export function readSavedFileEvents(eventsDir: string, threadId: string, limit = SAVED_EVENTS_READ): SavedFileEvent[] {
  if (!/^[\w-]+$/.test(threadId)) return [];
  const { lines } = readRecentLines(join(eventsDir, `${threadId}.ndjson`), limit, isRuntimeEvent);
  const started = new Map<string, SavedFileEvent>();
  const done: SavedFileEvent[] = [];
  for (const event of lines) {
    if (event.type === "item.started" && event.itemType === "tool" && event.tool?.type === "file_saved" && event.itemId) {
      started.set(event.itemId, { eventId: event.itemId, path: event.tool.path, at: Date.parse(event.createdAt) || 0, ...(event.turnId ? { turnId: event.turnId } : {}) });
    } else if (event.type === "item.completed" && event.itemType === "tool" && event.itemId) {
      const step = started.get(event.itemId);
      started.delete(event.itemId);
      if (step && event.ok) done.push(step);
    }
  }
  return done;
}

export function createFileShares(deps: FileSharesDeps) {
  const warn = deps.warn ?? ((message: string) => console.warn(message));

  const copy = async (input: { threadId: string; botId: string; href: string; source: "link" | "saved"; messageId?: string; eventId?: string; turnId?: string }) => {
    let file: OpenedMessageFile;
    try {
      file = await openMessageFile(input.href, deps.rootsFor(input.botId, input.threadId));
    } catch {
      // Not a file the route would open (missing, a folder, outside the
      // roots, too big): nothing is copied, exactly as nothing is served.
      return null;
    }
    try {
      return await deps.snapshots.capture({ ...input, path: file.path, file });
    } catch (error) {
      warn(`file copy for ${input.threadId} not kept: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    } finally {
      await file.handle.close().catch(() => undefined);
    }
  };

  /** The newest copy taken for this message's link to `href`. */
  const linkSnapshot = (threadId: string, messageId: string, href: string): FileSnapshot | undefined =>
    deps.snapshots.forThread(threadId).filter((record) =>
      record.source === "link" && record.messageId === messageId && record.href !== undefined && sameReferencedPath(record.href, href)).at(-1);

  const fromSnapshot = async (record: FileSnapshot, current: boolean): Promise<SharedFile> => {
    if (record.evictedAt) throw shareError(404, "copy_removed", "the saved copy was removed to free space");
    const handle = await deps.snapshots.open(record);
    if (!handle) throw shareError(404, "missing", "the linked file is unavailable");
    return { handle, bytes: record.bytes, name: record.name, mime: record.mime, source: "saved", savedAt: record.savedAt, current };
  };

  /** Live when it is the same file that was shared (or `version` asks for
   * it); the saved copy when the live file changed, is gone or now
   * resolves outside the roots. `openLive` is the caller's grant-checked
   * open of the live file. */
  const pick = async (record: FileSnapshot | undefined, version: FileVersion | undefined, openLive: () => Promise<OpenedMessageFile>): Promise<SharedFile> => {
    let live: OpenedMessageFile | undefined;
    let failure: unknown;
    try {
      live = await openLive();
    } catch (error) {
      failure = error;
    }
    if (live) {
      const stat = await live.handle.stat();
      const unchanged = !record || (stat.size === record.bytes && stat.mtimeMs === record.mtimeMs);
      if (unchanged || version === "current" || !record || record.evictedAt) {
        return { handle: live.handle, bytes: live.bytes, name: live.name, mime: live.mime, source: "current", current: true };
      }
      await live.handle.close().catch(() => undefined);
      return fromSnapshot(record, true);
    }
    const code = openErrorCode(failure);
    // A copy stands in only for a file that is gone or moved out of reach;
    // a folder, a bad link or an oversized file is the live answer.
    if (record && version !== "current" && (code === "missing" || code === "outside_workspace" || code === "changed")) {
      return fromSnapshot(record, false);
    }
    throw failure;
  };

  return {
    /** Copy the files a bot reply links, as the route would open them. */
    async captureMessageLinks(threadId: string, senderId: string, message: Pick<WireMessage, "id" | "text" | "turnId">): Promise<void> {
      const targets = messageLinkTargets(message.text ?? "").slice(0, LINKS_COPIED_PER_MESSAGE);
      for (const href of targets) {
        await copy({ threadId, botId: senderId, href, source: "link", messageId: message.id, ...(message.turnId ? { turnId: message.turnId } : {}) });
      }
    },

    /** Copy a file a file_saved step recorded, if it is inside the roots. */
    async captureSavedFile(threadId: string, botId: string, event: { id: string; path: string; turnId?: string }): Promise<void> {
      await copy({ threadId, botId, href: event.path, source: "saved", eventId: event.id, ...(event.turnId ? { turnId: event.turnId } : {}) });
    },

    /** For a message link the route already authorized. */
    openLink(input: { threadId: string; messageId: string; href: string; version?: FileVersion; openLive: () => Promise<OpenedMessageFile> }): Promise<SharedFile> {
      return pick(linkSnapshot(input.threadId, input.messageId, input.href), input.version, input.openLive);
    },

    /** For a Library entry: the copy's own id is the grant; the live file is
     * opened only under the roots the bot's links in this thread have now. */
    async openEntry(threadId: string, id: string, version?: FileVersion): Promise<SharedFile> {
      const record = deps.snapshots.find(threadId, id);
      if (!record || record.threadId !== threadId) throw shareError(404, "missing", "no such saved file");
      return pick(record, version, () => openMessageFile(record.path, deps.rootsFor(record.botId, threadId)));
    },

    /** The thread's files, newest first, one entry per file. */
    library(input: {
      threadId: string;
      /** Where relative paths in this thread resolve (its working folder). */
      folder: string | null;
      events: readonly SavedFileEvent[];
      messages: readonly WireMessage[];
    }): LibraryEntry[] {
      const entries = new Map<string, LibraryEntry>();
      const entryFor = (path: string | null, fallbackKey: string, spelled: string): LibraryEntry => {
        const key = path ?? fallbackKey;
        let entry = entries.get(key);
        if (!entry) {
          entry = { key, path: path ?? spelled, name: baseName(path ?? spelled), at: 0, saved: false };
          entries.set(key, entry);
        }
        return entry;
      };
      for (const event of input.events) {
        const entry = entryFor(absoluteReferencedPath(event.path, input.folder), `event:${event.eventId}`, event.path);
        entry.saved = true;
        entry.at = Math.max(entry.at, event.at);
      }
      for (const message of input.messages) {
        if (message.role !== "bot" || message.kind !== "text" || message.shared?.remote || !message.text) continue;
        for (const href of messageLinkTargets(message.text)) {
          const entry = entryFor(absoluteReferencedPath(href, input.folder), `link:${message.id}:${href}`, href);
          entry.at = Math.max(entry.at, message.at);
          if (!entry.link || message.at >= entry.at) entry.link = { messageId: message.id, href };
        }
      }
      for (const record of deps.snapshots.forThread(input.threadId)) {
        // Keyed as the link or step that shared it spelled the file, so it
        // lands on that entry; the canonical path it was read from otherwise.
        const entry = entryFor((record.href ? absoluteReferencedPath(record.href, input.folder) : null) ?? record.path, `snapshot:${record.id}`, record.path);
        if (record.source === "saved") entry.saved = true;
        entry.at = Math.max(entry.at, record.savedAt);
        const better = !entry.snapshot || (entry.snapshot.evicted && !record.evictedAt) ||
          (Boolean(entry.snapshot.evicted) === Boolean(record.evictedAt) && record.savedAt >= entry.snapshot.savedAt);
        if (better) entry.snapshot = { id: record.id, savedAt: record.savedAt, bytes: record.bytes, evicted: Boolean(record.evictedAt) };
      }
      return [...entries.values()].sort((a, b) => b.at - a.at).slice(0, LIBRARY_MAX_ENTRIES);
    },
  };
}

export type FileShares = ReturnType<typeof createFileShares>;
