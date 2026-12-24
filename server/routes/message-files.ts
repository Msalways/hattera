// Files a conversation shared (moved here from server/runtime.ts).
//
// POST /api/threads/:t/messages/:m/file  body { path, entry?, listFolder?, version? }
// GET  /api/threads/:t/messages/:m/file?preview=1&ref=<offset>  an inline image
//   Download one local file only when this exact stored message grants it: a
//   bot must render a Markdown link or carry a generated-image attachment,
//   while a user message must carry the standalone composer tag. The bot
//   branch derives conversation/workspace roots; the user branch is limited
//   to Hattera's private attachment directory. This is deliberately not a
//   general path reader. A link whose file was copied when it was shared
//   (server/file-shares.ts) answers with that copy when the live file is
//   gone or changed, and says which one it sent.
// GET  /api/threads/:t/library                the thread's files (shared/api/library.ts)
// POST /api/threads/:t/library/:id/file       one saved copy, body { version? }
//
// Responses that stream a file carry `x-hattera-file-source: current|saved`,
// `x-hattera-file-saved-at` (ms) for a copy, and `x-hattera-file-current: 1`
// when the live file can still be opened. Refusals carry a stable `code`:
// outside_workspace, missing, copy_removed, too_big, changed, directory.
import type { ServerResponse } from "node:http";

import { FILE_CURRENT_HEADER, FILE_SAVED_AT_HEADER, FILE_SOURCE_HEADER, type LibraryResponse } from "../../shared/api/library.ts";
import type { Message } from "../store.ts";
import { deliveredCopy } from "../bot-attachment.ts";
import type { FileShares, FileVersion, SavedFileEvent, SharedFile } from "../file-shares.ts";
import {
  listMessageFolder,
  messageAttachmentName,
  messageFileDisposition,
  messageFileDownloadName,
  messageFolderEntryName,
  messageImageTargetAt,
  messageReferencesFile,
  openMessageFile,
  openMessageFolderEntry,
  referencedFileName,
} from "../message-file.ts";
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";

export interface MessageFileRouteDeps {
  /** The conversation, or null when no bot or room owns the thread. */
  conversation(threadId: string): { directBotId?: string } | null;
  messages(threadId: string): readonly Message[];
  /** The roots a sender's links in a thread are checked against. */
  rootsFor(senderId: string, threadId: string): string[];
  attachmentsDir: string;
  shares: FileShares;
  /** The thread's recorded file_saved steps that finished. */
  savedFileEvents(threadId: string): SavedFileEvent[] | Promise<SavedFileEvent[]>;
}

const STABLE_CODES = new Set(["outside_workspace", "missing", "copy_removed", "too_big", "changed", "directory"]);

function refusal(error: unknown): { status: number; body: { error: string; code?: string } } {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  const known = typeof status === "number" ? status : 500;
  const stable = typeof code === "string" && STABLE_CODES.has(code) ? code
    : known === 404 ? "missing" : known === 409 ? "changed" : known === 413 ? "too_big" : undefined;
  return { status: known, body: { error: error instanceof Error ? error.message : String(error), ...(stable ? { code: stable } : {}) } };
}

function version(value: unknown): FileVersion | undefined {
  return value === "current" || value === "saved" ? value : undefined;
}

function stream(res: ServerResponse, file: Pick<SharedFile, "handle" | "bytes" | "mime">, headers: Record<string, string>): Promise<void> | void {
  res.writeHead(200, { "content-type": file.mime, "content-length": String(file.bytes), ...headers });
  if (file.bytes === 0) {
    return file.handle.close().then(() => { res.end(); });
  }
  const body = file.handle.createReadStream({ start: 0, end: file.bytes - 1, autoClose: true });
  body.on("error", () => res.destroy());
  res.on("close", () => body.destroy());
  body.pipe(res);
}

const NO_STORE = {
  "cache-control": "private, no-store",
  "cdn-cache-control": "no-store",
  "cloudflare-cdn-cache-control": "no-store",
  pragma: "no-cache",
  vary: "Authorization",
  "x-content-type-options": "nosniff",
};

function sourceHeaders(file: Pick<SharedFile, "source" | "savedAt" | "current">): Record<string, string> {
  return {
    [FILE_SOURCE_HEADER]: file.source,
    ...(file.savedAt !== undefined ? { [FILE_SAVED_AT_HEADER]: String(file.savedAt) } : {}),
    ...(file.current ? { [FILE_CURRENT_HEADER]: "1" } : {}),
  };
}

export function createMessageFileRoutes(deps: MessageFileRouteDeps): RouteHandler {
  const messageFile = async ({ req, res, url, method, json, readBody }: RouteContext, threadId: string, messageId: string) => {
    const streamsMessageImage = method === "GET" && url.searchParams.get("preview") === "1";
    if (method !== "POST" && !streamsMessageImage) return PASS;
    if (method === "POST" && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return json(res, 415, { error: "content-type must be application/json" });
    }
    const conversation = deps.conversation(threadId);
    if (!conversation) return json(res, 404, { error: "no such conversation" });

    const messages = deps.messages(threadId);
    const message = messages.find((candidate) => candidate.id === messageId);
    if (!message) return json(res, 404, { error: "no such message" });
    if (message.shared?.remote) return json(res, 403, { error: "A peer's text cannot grant access to files on this machine." });
    if (message.kind !== "text" || (!message.text && !message.attachments?.length)) {
      return json(res, 403, { error: "that message does not share this file" });
    }
    const messageText = message.text ?? "";
    const body = method === "POST" ? await readBody(req) : null;
    const rawReference = streamsMessageImage ? url.searchParams.get("ref") : null;
    if (streamsMessageImage && (!rawReference || !/^\d+$/.test(rawReference))) {
      return json(res, 400, { error: "ref must identify a rendered image" });
    }
    const href = method === "POST"
      ? (typeof body.path === "string" ? body.path : "")
      : messageImageTargetAt(messageText, Number(rawReference));
    if (!href) return json(res, 400, { error: "path is required" });

    let roots: string[];
    let downloadName: string | undefined;
    // A file the bot attached with attach_file lives in the private
    // attachment store; the message itself is the grant, exactly as a
    // user's attachment tag is for their own uploads.
    const botAttachment = message.role === "bot"
      ? message.attachments?.find((attachment) => attachment.path === href)
      : undefined;
    let senderId: string | undefined;
    if (message.role === "user") {
      downloadName = messageAttachmentName(messageText, href) ?? undefined;
      if (!downloadName) return json(res, 403, { error: "that message does not share this file" });
      roots = [deps.attachmentsDir];
    } else if (botAttachment) {
      // Files and images alike: the stored message is the grant, so the
      // mobile clients can fetch an attached image through this route too.
      downloadName = botAttachment.kind === "file" ? botAttachment.name : undefined;
      roots = [deps.attachmentsDir];
    } else {
      if (!messageReferencesFile(messageText, href)) {
        return json(res, 403, { error: "that bot message does not link to this file" });
      }
      senderId = conversation.directBotId ?? message.from?.botId;
      // The persisted bot-role message is the author record. Membership is
      // intentionally not consulted: removing a bot must not break files it
      // already shared in channel history.
      if (!senderId) return json(res, 403, { error: "the file's bot author could not be verified" });
      roots = deps.rootsFor(senderId, threadId);
    }

    // A link to a folder answers with its files; each one is then fetched
    // by plain name under the same message grant and file checks.
    const folderEntry = method === "POST" && body.entry !== undefined ? messageFolderEntryName(body.entry) : undefined;
    if (folderEntry === null) return json(res, 400, { error: "entry must be one file name" });
    let file: SharedFile;
    try {
      if (folderEntry) {
        file = { ...(await openMessageFolderEntry(href, folderEntry, roots)), source: "current", current: true };
      } else if (senderId) {
        // A bot's link: the live file, or the copy saved when it was shared.
        file = await deps.shares.openLink({ threadId, messageId, href, version: version(body?.version), openLive: () => openMessageFile(href, roots) });
      } else {
        file = { ...(await openMessageFile(href, roots)), source: "current", current: true };
      }
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const status = (error as { status?: unknown } | null)?.status;
      // A reply's file outside the conversation's folders, or gone, that
      // its bot delivered with attach_file this turn: the stored copy is
      // what the reply shows and saves, as a chat link's would be.
      const name = message.role === "bot" && !botAttachment && !folderEntry && (code === "outside_workspace" || code === "missing" || status === 404)
        ? referencedFileName(href)
        : null;
      const copy = name ? deliveredCopy(messages, message, name) : null;
      if (copy) {
        try {
          file = { ...(await openMessageFile(copy.path, [deps.attachmentsDir])), source: "current", current: true };
        } catch (copyError) {
          const answer = refusal(copyError);
          return json(res, answer.status, answer.body);
        }
        downloadName = copy.name;
      } else {
        // Only a client that asks for listings gets one; older clients keep the 400.
        if (body?.listFolder !== true || folderEntry || code !== "directory") {
          const answer = refusal(error);
          return json(res, answer.status, answer.body);
        }
        try {
          const listing = await listMessageFolder(href, roots);
          res.setHeader("x-openmausbot-folder", "1");
          res.setHeader("cache-control", "private, no-store");
          return json(res, 200, listing);
        } catch (listError) {
          const answer = refusal(listError);
          return json(res, answer.status, answer.body);
        }
      }
    }
    if ((streamsMessageImage || botAttachment?.kind === "image") && !file.mime.startsWith("image/")) {
      await file.handle.close();
      return json(res, 415, { error: "only images can be previewed here" });
    }
    return stream(res, file, {
      ...(streamsMessageImage
        ? { "content-disposition": "inline" }
        : { "content-disposition": messageFileDisposition(messageFileDownloadName(downloadName, file.name)) }),
      ...NO_STORE,
      "cache-control": streamsMessageImage ? "private, max-age=3600" : "private, no-store",
      ...(streamsMessageImage ? { "cross-origin-resource-policy": "same-origin", "referrer-policy": "no-referrer" } : {}),
      ...sourceHeaders(file),
    });
  };

  return async (ctx) => {
    const { path, method, res, json, req, readBody } = ctx;
    let m = path.match(/^\/api\/threads\/([\w-]+)\/messages\/([\w-]+)\/file$/);
    if (m) return messageFile(ctx, m[1]!, m[2]!);

    m = path.match(/^\/api\/threads\/([\w-]+)\/library$/);
    if (m && method === "GET") {
      const threadId = m[1]!;
      const conversation = deps.conversation(threadId);
      if (!conversation) return json(res, 404, { error: "no such conversation" });
      const folder = conversation.directBotId ? deps.rootsFor(conversation.directBotId, threadId)[0] ?? null : null;
      const answer: LibraryResponse = {
        files: deps.shares.library({ threadId, folder, events: await deps.savedFileEvents(threadId), messages: deps.messages(threadId) }),
      };
      res.setHeader("cache-control", "private, no-store");
      return json(res, 200, answer);
    }

    m = path.match(/^\/api\/threads\/([\w-]+)\/library\/([\w-]+)\/file$/);
    if (m && method === "POST") {
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
        return json(res, 415, { error: "content-type must be application/json" });
      }
      const threadId = m[1]!;
      if (!deps.conversation(threadId)) return json(res, 404, { error: "no such conversation" });
      const body = await readBody(req);
      let file: SharedFile;
      try {
        file = await deps.shares.openEntry(threadId, m[2]!, version(body?.version));
      } catch (error) {
        const answer = refusal(error);
        return json(res, answer.status, answer.body);
      }
      return stream(res, file, { "content-disposition": messageFileDisposition(file.name), ...NO_STORE, ...sourceHeaders(file) });
    }
    return PASS;
  };
}
