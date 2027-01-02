// Bring your setup, piece 1: reads the places in tools.ts into the one shape
// of found.ts. It only reads, within fixed limits: no file over TEXT_MAX, no
// more than ITEMS_MAX things per tool, no folder deeper than DEPTH_MAX. What
// a limit leaves out is named in `problems` or `skipped`, never dropped
// silently. A file that may hold keys is never opened, and of a connection
// only the name is taken.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { SKILL_FILE_MAX_BYTES } from "../../shared/skill-md.ts";
import type { FoundFile, FoundItem, FoundScope, FoundSetup, FoundTool, SkipReason } from "./found.ts";
import { listOf, oneLine, readHead } from "./frontmatter.ts";
import { TOOL_PLACES, type Place, type ToolPlaces } from "./tools.ts";

export const TEXT_MAX = SKILL_FILE_MAX_BYTES;
/** Settings files carry other state too, so they may be larger. */
const SETTINGS_MAX = 32 * 1024 * 1024;
export const ITEMS_MAX = 2_000;
export const SKILL_FILES_MAX = 200;
export const SKILL_BYTES_MAX = 5 * 1024 * 1024;
const DEPTH_MAX = 6;
const NESTED_DEPTH = 3;
const NESTED_DIRS_MAX = 2_000;
const IMPORT_DEPTH = 4;

/** Folders that hold other people's work or a tool's own state. */
const PASSED = new Set(["node_modules", ".git", ".pgit", ".hg", ".svn", "dist", "build", "out", "target", "vendor", ".venv", "venv", "__pycache__", ".next", ".cache", ".system"]);
/** Files named for what must not be taken. */
const KEY_FILE = /^(?:\.env(?:\..+)?|\.netrc|\.npmrc|\.pypirc|credentials?(?:\..+)?|auth\.json|secrets?(?:\..+)?|id_(?:rsa|dsa|ecdsa|ed25519)|.+\.(?:pem|key|p12|pfx|keystore|jks))$/i;
const TEXT_ENDING = new Set([".md", ".mdc", ".markdown", ".txt"]);

export interface FindOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Project folders to read too; those the tools know of are only named. */
  projects?: readonly string[];
  /** Only these tools; every one when left out. */
  only?: readonly string[];
  tools?: readonly ToolPlaces[];
}

interface Run {
  tool: FoundTool;
  /** Real path of each file taken, with the item it became. */
  taken: Map<string, FoundItem>;
}

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const slashed = (path: string) => path.split(sep).join("/");
const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

async function textAt(run: Run, path: string, max = TEXT_MAX): Promise<string | null> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return null;
    if (info.size > max) {
      run.tool.problems.push({ path, why: "too-large" });
      return null;
    }
    return await readFile(path, "utf8");
  } catch (error) {
    if (!missing(error)) run.tool.problems.push({ path, why: "unreadable" });
    return null;
  }
}

async function entriesOf(run: Run, dir: string) {
  try {
    return (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1);
  } catch (error) {
    if (!missing(error)) run.tool.problems.push({ path: dir, why: "unreadable" });
    return [];
  }
}

const isFolder = (path: string) => stat(path).then((info) => info.isDirectory(), () => false);

/** Adds what was read, or, when the very same file is already there (a link,
 * or a place two tools share), only names the other tool. */
async function add(run: Run, item: Omit<FoundItem, "id" | "tool" | "hash" | "alsoIn"> & { hashed?: string }): Promise<void> {
  const real = item.kind === "connection" ? `${item.path}#${item.name}` : await realpath(item.path).catch(() => item.path);
  const held = run.taken.get(real);
  if (held) {
    if (held.tool !== run.tool.id && !held.alsoIn.includes(run.tool.id)) held.alsoIn.push(run.tool.id);
    return;
  }
  if (run.tool.items.length >= ITEMS_MAX) {
    if (!run.tool.problems.some((problem) => problem.why === "too-many")) run.tool.problems.push({ path: dirname(item.path), why: "too-many" });
    return;
  }
  const { hashed, ...rest } = item;
  const scope = item.scope.kind === "project" ? item.scope.path : "";
  const found: FoundItem = {
    ...rest, tool: run.tool.id, alsoIn: [],
    id: sha([run.tool.id, item.kind, scope, item.path, item.kind === "connection" ? item.name : ""].join("\0")).slice(0, 24),
    hash: sha(hashed ?? item.text),
  };
  run.taken.set(real, found);
  run.tool.items.push(found);
}

const plain = { files: [], skipped: [], appliesTo: [] as string[], description: "" };

/** `@path` on its own, as tools that support it read it: another text file,
 * placed after the one that names it. Never anything but a text file. */
async function importsOf(run: Run, path: string, body: string, scope: FoundScope, home: string, depth = 0): Promise<void> {
  if (depth >= IMPORT_DEPTH) return;
  const outsideCode = body.replace(/^(```|~~~)[\s\S]*?^\1/gm, "").replace(/`[^`\n]*`/g, "");
  for (const match of outsideCode.matchAll(/(?:^|\s)@((?:~\/|\.{0,2}\/)?[^\s@]+)/g)) {
    const named = match[1]!.replace(/[.,;:)]+$/, "");
    if (!TEXT_ENDING.has(extname(named).toLowerCase()) || KEY_FILE.test(basename(named))) continue;
    const target = named.startsWith("~/") ? join(home, named.slice(2)) : isAbsolute(named) ? named : resolve(dirname(path), named);
    const text = await textAt(run, target);
    if (text === null) continue;
    const before = run.taken.size;
    const head = readHead(text);
    await add(run, { ...plain, kind: "instructions", scope, path: target, name: basename(target), text: head.body, hashed: text });
    if (run.taken.size > before) await importsOf(run, target, head.body, scope, home, depth + 1);
  }
}

async function readOne(run: Run, place: Place, path: string, name: string, scope: FoundScope, home: string, about: string[] = []): Promise<void> {
  const raw = await textAt(run, path);
  if (raw === null || !raw.trim()) return;
  const head = extname(path) === ".toml" ? tomlPrompt(raw) : readHead(raw);
  if (!head.body) return;
  const applies = [...about, ...listOf(head.fields.globs ?? head.fields.paths ?? head.fields.applyTo)].filter((glob) => glob !== "**" && glob !== "**/*");
  await add(run, {
    ...plain, kind: place.kind, scope, path, name: oneLine(head.fields.name) || name, description: oneLine(head.fields.description), text: head.body, hashed: raw,
    appliesTo: [...new Set(applies)],
  });
  if (place.imports) await importsOf(run, path, head.body, scope, home);
}

/** A saved prompt kept as TOML: its `description` and its `prompt`. */
function tomlPrompt(raw: string): { fields: Record<string, unknown>; body: string } {
  const value = (key: string) => {
    const long = new RegExp(`^${key}\\s*=\\s*("""|''')\\r?\\n?([\\s\\S]*?)\\1`, "m").exec(raw);
    if (long) return long[2]!;
    const short = new RegExp(`^${key}\\s*=\\s*(?:"((?:[^"\\\\\\n]|\\\\.)*)"|'([^'\\n]*)')`, "m").exec(raw);
    if (!short) return "";
    if (short[2] !== undefined) return short[2];
    try { return JSON.parse(`"${short[1]!}"`) as string; } catch { return short[1]!; }
  };
  return { fields: { description: value("description") }, body: value("prompt").trim() };
}

async function readFolder(run: Run, place: Place, dir: string, scope: FoundScope, home: string, prefix = "", depth = 0): Promise<void> {
  for (const entry of await entriesOf(run, dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() || (entry.isSymbolicLink() && await isFolder(path))) {
      // A linked folder is read, but not the links below it: no circles.
      if (!PASSED.has(entry.name) && depth < DEPTH_MAX && !(entry.isSymbolicLink() && depth > 0)) await readFolder(run, place, path, scope, home, `${prefix}${entry.name}/`, depth + 1);
      continue;
    }
    const ending = place.ext!.find((ext) => entry.name.toLowerCase().endsWith(ext));
    if (!ending || KEY_FILE.test(entry.name) || /^readme\./i.test(entry.name)) continue;
    await readOne(run, place, path, `${prefix}${entry.name.slice(0, -ending.length)}`, scope, home);
  }
}

async function readSkills(run: Run, dir: string, scope: FoundScope, depth = 0): Promise<void> {
  for (const entry of await entriesOf(run, dir)) {
    const folder = join(dir, entry.name);
    if (PASSED.has(entry.name) || !(entry.isDirectory() || (entry.isSymbolicLink() && await isFolder(folder)))) continue;
    const path = join(folder, "SKILL.md");
    const raw = await textAt(run, path);
    if (raw === null) {
      if (depth < 2 && !entry.isSymbolicLink()) await readSkills(run, folder, scope, depth + 1);
      continue;
    }
    const head = readHead(raw);
    if (!head.body) continue;
    const { files, skipped, hashed } = await skillFiles(run, folder);
    await add(run, {
      kind: "skill", scope, path, name: oneLine(head.fields.name) || entry.name, description: oneLine(head.fields.description), text: head.body,
      appliesTo: listOf(head.fields.paths ?? head.fields.globs), files, skipped, hashed: [raw, ...hashed].join("\0"),
    });
  }
}

/** A skill's other files: scripts and things to read. A link that leaves the
 * skill's folder is not followed. */
async function skillFiles(run: Run, folder: string): Promise<{ files: FoundFile[]; skipped: FoundItem["skipped"]; hashed: string[] }> {
  const root = await realpath(folder).catch(() => folder);
  const files: FoundFile[] = [];
  const skipped: FoundItem["skipped"] = [];
  const hashed: string[] = [];
  let total = 0;
  const skip = (path: string, why: SkipReason) => skipped.push({ path, why });
  const walk = async (dir: string, depth: number): Promise<void> => {
    for (const entry of await entriesOf(run, dir)) {
      const path = join(dir, entry.name);
      const name = slashed(relative(root, path));
      if (name === "SKILL.md" || entry.name === ".DS_Store" || PASSED.has(entry.name)) continue;
      if (KEY_FILE.test(entry.name)) { skip(name, "may-hold-keys"); continue; }
      const real = await realpath(path).catch(() => null);
      if (real === null) { skip(name, "unreadable"); continue; }
      if (real !== root && !real.startsWith(root + sep)) { skip(name, "outside-folder"); continue; }
      const info = await lstat(real);
      if (info.isDirectory()) {
        if (entry.isSymbolicLink() || depth >= DEPTH_MAX) skip(name, "too-many");
        else await walk(path, depth + 1);
        continue;
      }
      if (!info.isFile()) continue;
      if (files.length >= SKILL_FILES_MAX) { skip(name, "too-many"); continue; }
      if (total + info.size > SKILL_BYTES_MAX) { skip(name, "too-large"); continue; }
      try {
        hashed.push(`${name}:${sha(await readFile(real))}`);
      } catch {
        skip(name, "unreadable");
        continue;
      }
      total += info.size;
      const executable = process.platform === "win32" ? /\.(?:sh|py|js|mjs|ps1|cmd|bat)$/i.test(name) : (info.mode & 0o111) !== 0;
      files.push({ path: name, source: real, bytes: info.size, executable });
    }
  };
  await walk(root, 0);
  return { files, skipped, hashed };
}

/** The names under `key` in a settings file. Nothing else of it is kept:
 * these files often hold keys. */
async function namesUnder(run: Run, path: string, key: readonly string[]): Promise<string[]> {
  const raw = await textAt(run, path, SETTINGS_MAX);
  if (raw === null) return [];
  if (extname(path) === ".toml") {
    const head = key.map((part) => part.replace(/[^\w-]/g, "")).join("\\.");
    const names = [...raw.matchAll(new RegExp(`^\\[${head}\\.(?:"([^"\\n]+)"|'([^'\\n]+)'|([\\w-]+))`, "gm"))].map((match) => match[1] ?? match[2] ?? match[3]!);
    return [...new Set(names)];
  }
  try {
    let value: unknown = JSON.parse(raw);
    for (const part of key) value = value && typeof value === "object" ? (value as Record<string, unknown>)[part] : undefined;
    return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : [];
  } catch {
    run.tool.problems.push({ path, why: "unreadable" });
    return [];
  }
}

/** The folder a tool named by turning every other character into "-". The
 * name alone does not say which; the folders that exist do. On Windows the
 * name starts with the drive: `C:\Users` is `C--Users`. */
export async function folderOfName(name: string, root = resolve(sep), listed = new Map<string, Promise<string[]>>()): Promise<string | null> {
  const dashed = (value: string) => value.replace(/[^A-Za-z0-9]/g, "-");
  const list = (dir: string) => {
    if (!listed.has(dir)) listed.set(dir, readdir(dir).catch(() => []));
    return listed.get(dir)!;
  };
  let seen = 0;
  const walk = async (dir: string, rest: string): Promise<string | null> => {
    if (rest === "") return dir;
    if (!rest.startsWith("-") || (seen += 1) > 500) return null;
    const names = (await list(dir)).filter((entry) => {
      const as = dashed(entry);
      return rest.startsWith(as, 1) && (rest.length === as.length + 1 || rest[as.length + 1] === "-");
    }).sort((a, b) => b.length - a.length);
    for (const entry of names) {
      const path = join(dir, entry);
      if (!await isFolder(path)) continue;
      const found = await walk(path, rest.slice(dashed(entry).length + 1));
      if (found) return found;
    }
    return null;
  };
  const drive = sep === "\\" ? /^([A-Za-z])-(?=-)/.exec(name) : null;
  return drive ? walk(`${drive[1]!.toUpperCase()}:${sep}`, name.slice(drive[0].length)) : walk(root, name);
}

async function readProjectNotes(run: Run, place: Place, dir: string, home: string, wanted: ReadonlySet<string> | null): Promise<string[]> {
  const known: string[] = [];
  // Many of these names share their first folders: each is listed once.
  const listed = new Map<string, Promise<string[]>>();
  for (const entry of await entriesOf(run, dir)) {
    if (!entry.isDirectory()) continue;
    const notes = join(dir, entry.name, "memory");
    if (!await isFolder(notes)) continue;
    const folder = await folderOfName(entry.name, undefined, listed);
    // Notes of a folder that is gone belong to no project any more: named, not taken.
    if (!folder) {
      run.tool.problems.push({ path: notes, why: "folder-gone" });
      continue;
    }
    known.push(folder);
    if (wanted && !wanted.has(folder)) continue;
    for (const file of await entriesOf(run, notes)) {
      // The index only repeats the notes' titles.
      if (!file.isFile() || !file.name.endsWith(".md") || file.name === "MEMORY.md") continue;
      await readOne(run, place, join(notes, file.name), file.name.slice(0, -3), { kind: "project", path: folder }, home);
    }
  }
  return known;
}

async function readPlace(run: Run, place: Place, base: string, scope: FoundScope, home: string): Promise<void> {
  const path = resolve(base, place.at);
  if (place.shape === "file") {
    await readOne(run, place, path, basename(path), scope, home);
    if (place.nested && scope.kind === "project") await readNested(run, place, base, scope, home);
  } else if (place.shape === "folder") await readFolder(run, place, path, scope, home);
  else if (place.shape === "skills") await readSkills(run, path, scope);
  else if (place.shape === "connections") {
    for (const name of await namesUnder(run, path, place.key!)) await add(run, { ...plain, kind: "connection", scope, path, name, text: "" });
  }
}

/** The same file in a project's subfolders, each about its own folder. */
async function readNested(run: Run, place: Place, root: string, scope: FoundScope, home: string): Promise<void> {
  let level = [root];
  let seen = 0;
  for (let depth = 0; depth < NESTED_DEPTH; depth += 1) {
    const next: string[] = [];
    for (const dir of level) {
      for (const entry of await entriesOf(run, dir)) {
        if (!entry.isDirectory() || entry.name.startsWith(".") || PASSED.has(entry.name)) continue;
        if ((seen += 1) > NESTED_DIRS_MAX) {
          run.tool.problems.push({ path: root, why: "too-many" });
          return;
        }
        const folder = join(dir, entry.name);
        next.push(folder);
        const path = join(folder, place.at);
        if (await access(path, constants.R_OK).then(() => true, () => false)) {
          const about = slashed(relative(root, folder));
          await readOne(run, place, path, `${about}/${place.at}`, scope, home, [`${about}/**`]);
        }
      }
    }
    level = next;
  }
}

/** Everything the tools on this computer keep for the person, and the
 * projects they were used in. Reads the projects given, and no others. */
export async function findSetup(options: FindOptions = {}): Promise<FoundSetup> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const projects = [...new Set((options.projects ?? []).map((path) => resolve(path)))];
  const taken: Run["taken"] = new Map();
  const known = new Set<string>();
  const tools: FoundTool[] = [];
  for (const places of options.tools ?? TOOL_PLACES) {
    if (options.only && !options.only.includes(places.id)) continue;
    const run: Run = { tool: { id: places.id, label: places.label, items: [], problems: [] }, taken };
    const base = places.home(env, home);
    for (const place of places.global) {
      if (place.shape === "project-notes") {
        for (const folder of await readProjectNotes(run, place, resolve(base, place.at), home, options.projects ? new Set(projects) : null)) known.add(folder);
      } else await readPlace(run, place, base, { kind: "everywhere" }, home);
    }
    for (const path of projects) for (const place of places.project) await readPlace(run, place, path, { kind: "project", path }, home);
    for (const { at, key } of places.projects ?? []) {
      for (const path of await namesUnder(run, resolve(base, at), key)) if (isAbsolute(path) && await isFolder(path)) known.add(resolve(path));
    }
    if (run.tool.items.length || run.tool.problems.length) tools.push(run.tool);
  }
  known.delete(resolve(home));
  return { tools, projects: [...known].sort() };
}
