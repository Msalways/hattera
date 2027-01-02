// What a helper sees of the asking bot's folder. The helper's model has no
// tools: it says what it wants to look at, and Hattera reads it here. Nothing
// is ever written, run or fetched, a path leads nowhere outside the folder, and
// a place that holds secrets is not read.
import { open, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

import { redactSecretsInText } from "../../shared/redact-text.mjs";
import { inside, listedIn, type WorkCopyListing } from "../working-files.ts";

export type Look =
  | { read: string; from?: number; lines?: number }
  | { search: string; in?: string }
  | { list: string };

export interface LookFolder {
  /** The folder the asking bot works in. */
  path: string;
  /** Git's view of it when it is a work copy of Hattera's. */
  workCopy?: WorkCopyListing | null;
  /** Places never read: keys, sign-ins, Hattera's own data. */
  secret: readonly string[];
}

const READ_LINES = 400;
const READ_CHARS = 14_000;
const READ_FILE_MAX = 4 * 1024 * 1024;
const SEARCH_FILE_MAX = 512 * 1024;
const SEARCH_FILES_MAX = 6_000;
const SEARCH_HITS = 60;
const SEARCH_MS = 8_000;
const LINE_CHARS = 240;
const LIST_MAX = 250;

/** Files that hold keys or sign-ins by their name, wherever they are. */
const SECRET_NAME = /^(\.env(?!\.(example|sample|template|dist)$)(\..*)?|\.npmrc|\.netrc|\.pgpass|\.htpasswd|id_(rsa|dsa|ecdsa|ed25519)|credentials(\.json)?|.*\.(pem|key|p12|pfx|keystore|jks|kdbx))$/i;
const SECRET_FOLDER = new Set([".git", ".ssh", ".aws", ".gnupg", ".kube", ".docker"]);

/** Whether a path inside the folder is one a helper does not read. */
export function secretPath(path: string): boolean {
  const parts = path.split(/[/\\]/).filter(Boolean);
  return parts.some((part) => SECRET_FOLDER.has(part.toLowerCase())) || SECRET_NAME.test(parts.at(-1) ?? "");
}

const under = (place: string, path: string) => place === path || inside(place, path);

/** The real path behind what the helper named, or why it is not read. */
async function resolved(folder: LookFolder, root: string, named: string): Promise<{ real: string; shown: string } | string> {
  const asked = named.trim();
  const full = isAbsolute(asked) ? asked : join(root, asked);
  let real: string;
  try {
    real = await realpath(full);
  } catch {
    return `there is no ${asked || "such path"} in the folder`;
  }
  if (real !== root && !inside(root, real)) return `${asked} is outside the folder, which is all you can look at`;
  const shown = relative(root, real).split(sep).join("/") || ".";
  if (secretPath(shown) || secretPath(asked) || folder.secret.some((place) => under(place, real))) return `${asked} may hold keys or sign-ins, so it is not read`;
  return { real, shown };
}

async function textOf(path: string, most: number): Promise<string | null> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, most));
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, bytesRead);
    return bytes.subarray(0, 8_192).includes(0) ? null : bytes.toString("utf8");
  } finally {
    await file.close();
  }
}

async function read(folder: LookFolder, root: string, look: Extract<Look, { read: string }>): Promise<string> {
  const at = await resolved(folder, root, look.read);
  if (typeof at === "string") return at;
  const info = await stat(at.real);
  if (info.isDirectory()) return `${at.shown} is a folder; list it instead`;
  if (!info.isFile()) return `${at.shown} is not a file`;
  const text = await textOf(at.real, READ_FILE_MAX);
  if (text === null) return `${at.shown} is not text, so it cannot be read`;
  const lines = text.split(/\r?\n/);
  const from = Math.min(Math.max(1, Math.trunc(look.from ?? 1)), lines.length);
  const asked = lines.slice(from - 1, from - 1 + Math.min(READ_LINES, Math.max(1, Math.trunc(look.lines ?? READ_LINES))));
  const shown: string[] = [];
  let used = 0;
  for (const [index, line] of asked.entries()) {
    const numbered = `${from + index}: ${line}`;
    used += numbered.length + 1;
    if (used > READ_CHARS) {
      // One line longer than the whole allowance is still shown, cut.
      if (!shown.length) shown.push(`${numbered.slice(0, READ_CHARS)} (line cut)`);
      break;
    }
    shown.push(numbered);
  }
  const last = from + shown.length - 1;
  const more = last < lines.length ? ` (lines ${from} to ${last} of ${lines.length}; ask again with from ${last + 1} for more)` : from > 1 ? ` (from line ${from})` : "";
  const cut = info.size > READ_FILE_MAX ? " Only its first 4 MB can be read." : "";
  return `${at.shown}${more}:${cut}\n${shown.join("\n")}`;
}

async function search(folder: LookFolder, root: string, look: Extract<Look, { search: string }>, signal?: AbortSignal): Promise<string> {
  const wanted = look.search.trim().toLowerCase();
  if (!wanted) return "a search needs words";
  const where = (look.in ?? "").trim().replace(/^\.\/|^\/+|\/+$/g, "");
  // "*.ts" means files that end so; anything else is a folder or a file.
  const ending = where.startsWith("*") ? where.replace(/^\*+\/?\*?/, "").toLowerCase() : null;
  const paths = (await listedIn(root, { ...(signal ? { signal } : {}), workCopy: folder.workCopy ?? null }))
    .filter((path) => !secretPath(path))
    .filter((path) => ending !== null ? path.toLowerCase().endsWith(ending) : !where || where === "." || path === where || path.startsWith(`${where}/`));
  const hits: string[] = [];
  const until = Date.now() + SEARCH_MS;
  let looked = 0;
  for (const path of paths) {
    signal?.throwIfAborted();
    if (hits.length >= SEARCH_HITS || looked >= SEARCH_FILES_MAX || Date.now() > until) break;
    looked++;
    let text: string | null = null;
    try {
      const real = await realpath(join(root, path));
      if (!inside(root, real) || secretPath(relative(root, real)) || folder.secret.some((place) => under(place, real))) continue;
      const info = await stat(real);
      if (!info.isFile() || info.size > SEARCH_FILE_MAX) continue;
      text = await textOf(real, SEARCH_FILE_MAX);
    } catch { /* gone or unreadable: the rest is still searched */ }
    if (!text?.toLowerCase().includes(wanted)) continue;
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      if (!line.toLowerCase().includes(wanted)) continue;
      hits.push(`${path}:${index + 1}: ${line.trim().slice(0, LINE_CHARS)}`);
      if (hits.length >= SEARCH_HITS) break;
    }
  }
  const all = looked >= paths.length && hits.length < SEARCH_HITS;
  const scope = where ? ` in ${where}` : "";
  const cut = all ? "" : ` Not everything was searched or shown (${looked} of ${paths.length} files): search for something narrower, or in one folder.`;
  return hits.length ? `"${look.search}"${scope}:${cut}\n${hits.join("\n")}` : `"${look.search}"${scope}: nothing found in ${looked} files.${cut}`;
}

async function list(folder: LookFolder, root: string, look: Extract<Look, { list: string }>): Promise<string> {
  const at = await resolved(folder, root, look.list || ".");
  if (typeof at === "string") return at;
  if (!(await stat(at.real)).isDirectory()) return `${at.shown} is a file; read it instead`;
  const entries = (await readdir(at.real, { withFileTypes: true }))
    .filter((entry) => !secretPath(at.shown === "." ? entry.name : `${at.shown}/${entry.name}`))
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name)).sort();
  const cut = entries.length > LIST_MAX ? ` (first ${LIST_MAX} of ${entries.length})` : "";
  return `${at.shown}${cut}:\n${entries.slice(0, LIST_MAX).join("\n") || "(empty)"}`;
}

/** What one look shows, always as text: what cannot be seen says why. */
export async function lookAt(given: LookFolder | null, look: Look, signal?: AbortSignal): Promise<string> {
  if (!given) return "this conversation works in no folder, so there is nothing to look at";
  let root: string;
  try {
    root = await realpath(given.path);
  } catch {
    return "the folder is gone";
  }
  // One place can be written in several ways (a link, a short name on
  // Windows), so they are told by the same call as what is looked at.
  const folder = { ...given, secret: await Promise.all(given.secret.map((place) => realpath(place).catch(() => place))) };
  try {
    const shown = "read" in look ? await read(folder, root, look) : "search" in look ? await search(folder, root, look, signal) : await list(folder, root, look);
    return redactSecretsInText(shown);
  } catch (error) {
    signal?.throwIfAborted();
    return `that could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown reason"})`;
  }
}

/** A look in a few words, for the screen and the list of what was seen. */
export function lookWords(look: Look): string {
  if ("read" in look) return `read ${look.read}${look.from && look.from > 1 ? ` from line ${look.from}` : ""}`;
  if ("search" in look) return `searched "${look.search.slice(0, 80)}"${look.in ? ` in ${look.in}` : ""}`;
  return `listed ${look.list || "."}`;
}
