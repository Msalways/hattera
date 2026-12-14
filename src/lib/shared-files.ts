// Opening a file a conversation shared (UI-18): through the reply that links
// it, or through the Library entry's saved copy. The server checks the grant
// either way (server/routes/message-files.ts) and says which bytes it sent:
// the live file, or the copy saved when the file was shared. Refusals carry a
// stable code, worded here for people, with Retry only where it can help.
import { FILE_CURRENT_HEADER, FILE_SAVED_AT_HEADER, FILE_SOURCE_HEADER } from "../../shared/api/library";
import type { LocaleKey } from "@/locales";

export type SharedFileTarget =
  | { kind: "message"; threadId: string; messageId: string; path: string }
  | { kind: "library"; threadId: string; id: string };

export type SharedFileVersion = "current" | "saved";

export class SharedFileError extends Error {
  readonly status: number;
  readonly code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "SharedFileError";
    this.status = status;
    this.code = code;
  }
}

/** The one way the UI asks for a shared file's bytes (downloads, previews,
 * folder listings), so every caller gets the same grant and the same
 * refusal codes. `extra` carries the folder fields of a message link. */
export async function openSharedFile(target: SharedFileTarget, signal: AbortSignal, version?: SharedFileVersion, extra: Record<string, unknown> = {}, fallbackError?: string): Promise<Response> {
  const url = target.kind === "message"
    ? `/api/threads/${encodeURIComponent(target.threadId)}/messages/${encodeURIComponent(target.messageId)}/file`
    : `/api/threads/${encodeURIComponent(target.threadId)}/library/${encodeURIComponent(target.id)}/file`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...(target.kind === "message" ? { path: target.path } : {}), ...(version ? { version } : {}), ...extra }),
    signal,
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string; code?: string } | null;
    throw new SharedFileError(body?.error || fallbackError || response.statusText, response.status, body?.code);
  }
  return response;
}

export interface SharedFileSource {
  source: SharedFileVersion;
  /** When the copy was saved (a saved copy only). */
  savedAt?: number;
  /** The live file can still be opened. */
  current: boolean;
}

/** Which bytes a response carries. An older server sends no header: those
 * are always the live file. */
export function sharedFileSource(response: Pick<Response, "headers">): SharedFileSource {
  const source = response.headers.get(FILE_SOURCE_HEADER) === "saved" ? "saved" : "current";
  const savedAt = Number(response.headers.get(FILE_SAVED_AT_HEADER));
  return {
    source,
    ...(source === "saved" && Number.isFinite(savedAt) && savedAt > 0 ? { savedAt } : {}),
    current: source === "current" || response.headers.get(FILE_CURRENT_HEADER) === "1",
  };
}

const PROBLEMS: Record<string, { text: LocaleKey; retry: boolean }> = {
  outside_workspace: { text: "files.problem.outside", retry: false },
  missing: { text: "files.problem.missing", retry: false },
  copy_removed: { text: "files.problem.copyRemoved", retry: false },
  too_big: { text: "files.problem.tooBig", retry: false },
  directory: { text: "files.problem.folder", retry: false },
  // the file was swapped while it opened: opening again usually works
  changed: { text: "files.problem.changed", retry: true },
};

/** A refusal in plain words, and whether Retry can help: only for a file
 * that changed while opening, a server error or a dropped connection. */
export function sharedFileProblem(error: unknown): { text: LocaleKey; retry: boolean } {
  if (error instanceof SharedFileError) {
    const known = error.code ? PROBLEMS[error.code] : undefined;
    if (known) return known;
    if (error.status === 404) return PROBLEMS.missing!;
    if (error.status === 413) return PROBLEMS.too_big!;
    if (error.status === 403) return { text: "files.problem.notShared", retry: false };
    return { text: "files.problem.failed", retry: error.status >= 500 || error.status === 409 };
  }
  // fetch rejects for a dropped connection
  return { text: "files.problem.failed", retry: true };
}

/** One spelling per file for matching a path the chat names against a
 * Library entry's key: slashes collapsed, `.` and `..` resolved. Never a
 * prefix match; a relative path matches only itself. */
export function normalizedFilePath(path: string): string {
  const windows = /^[a-z]:[\\/]/i.test(path) || path.startsWith("\\\\");
  const separator = windows ? "\\" : "/";
  const parts = path.split(windows ? /[\\/]+/ : /\/+/);
  const absolute = windows || path.startsWith("/");
  const out: string[] = [];
  parts.forEach((part, index) => {
    if (part === "." || (part === "" && index > 0)) return;
    if (part === ".." && out.length > (absolute ? 1 : 0) && out.at(-1) !== "..") out.pop();
    else out.push(part);
  });
  const joined = out.join(separator);
  return absolute && !windows && !joined.startsWith("/") ? `/${joined}` : joined || (absolute ? separator : ".");
}
