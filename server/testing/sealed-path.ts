// No test reaches an engine CLI installed on this computer. Every built-in
// engine resolves its default command (`claude`, `codex`, ...) through PATH
// and a few known install folders, and node's own folder often holds them
// too (an npm global install puts `claude` beside `node`). So the PATH a test
// and the servers it starts get keeps every folder as it is, except that a
// folder holding an engine CLI is replaced by a mirror of it without those
// files. Engine discovery is kept to that PATH and the test's own home by
// OMB_TEST_SEALED_PATH (server/env-path.ts). Tests run engines only through
// the fakes in server/testing, by path.
//
// A sealed PATH starts with an empty folder named SEALED_PATH_MARKER, so a
// server started with a fresh environment that still carries the PATH it
// was given keeps its discovery sealed too.
import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";

import { SEALED_PATH_MARKER } from "../env-path.ts";

/** Every command a built-in engine runs by default: the default `cli` of
 * each driver in server/drivers/builtIn.ts (sealed-path.test.ts keeps this
 * list complete). */
export const ENGINE_CLI_NAMES: readonly string[] = [
  "agy", "claude", "cline", "codex", "cursor-agent", "droid", "gemini", "grok", "hermes", "kimi", "opencode", "pi", "qwen",
];

const WINDOWS_EXTENSIONS = [".cmd", ".exe", ".bat", ".ps1", ".com"];

/** Whether a folder entry is an engine's command (any Windows launcher of it
 * too). */
export function isEngineCli(entry: string, platform: NodeJS.Platform = process.platform): boolean {
  let name = platform === "win32" ? entry.toLowerCase() : entry;
  if (platform === "win32") {
    const extension = WINDOWS_EXTENSIONS.find((candidate) => name.endsWith(candidate));
    if (extension) name = name.slice(0, -extension.length);
  }
  return ENGINE_CLI_NAMES.includes(name);
}

let processRoot: string | null = null;
const mirrors = new Map<string, string>();

/** Where this process's mirrors go: a temporary folder removed when it
 * exits. */
function processMirrorRoot(): string {
  if (!processRoot) {
    processRoot = mkdtempSync(join(tmpdir(), "omb-sealed-path-"));
    const made = processRoot;
    process.once("exit", () => { try { rmSync(made, { recursive: true, force: true }); } catch { /* left for the OS */ } });
  }
  return processRoot;
}

/** `dir`, or a mirror of it without its engine CLIs when it has any. The
 * mirror goes under `under` when given (a fixture's own folder, for a server
 * that outlives this process), else under a folder this process removes as
 * it exits. */
export function sealedDir(dir: string, under?: string): string {
  const cacheKey = JSON.stringify([under ?? null, dir]);
  const known = mirrors.get(cacheKey);
  if (known) return known;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    mirrors.set(cacheKey, dir);
    return dir;
  }
  if (!entries.some((entry) => isEngineCli(entry))) {
    mirrors.set(cacheKey, dir);
    return dir;
  }
  const mirror = join(under ?? processMirrorRoot(), `path-${mirrors.size}`);
  rmSync(mirror, { recursive: true, force: true });
  mkdirSync(mirror, { recursive: true });
  for (const entry of entries) {
    if (isEngineCli(entry)) continue;
    const target = join(dir, entry);
    try {
      symlinkSync(target, join(mirror, entry));
    } catch {
      // Windows without the symlink right: a hard link of the file serves.
      try { linkSync(target, join(mirror, entry)); } catch { /* not mirrored */ }
    }
  }
  mirrors.set(cacheKey, mirror);
  return mirror;
}

/** The empty marker folder a sealed PATH starts with. */
function marker(under?: string): string {
  const dir = join(under ?? processMirrorRoot(), SEALED_PATH_MARKER);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A PATH whose folders hold no engine CLI, marked as sealed. */
export function sealedPath(path: string | undefined, under?: string): string {
  const dirs = (path ?? "").split(delimiter).filter(Boolean).filter((dir) => !dir.endsWith(SEALED_PATH_MARKER));
  return [marker(under), ...dirs.map((dir) => sealedDir(dir, under))].join(delimiter);
}

/** A sealed PATH holding only node's own folder, without the engine CLIs a
 * global npm install may have put beside it: what a fixture server needs so
 * the fakes' `#!/usr/bin/env node` shebang resolves. */
export function sealedNodePath(under?: string): string {
  return sealedPath(dirname(process.execPath), under);
}

/** A folder holding only node itself, for a test that grants a PATH of its
 * own stand-ins plus node for their `#!/usr/bin/env node` shebang. */
export function nodeOnlyDir(): string {
  const dir = join(processMirrorRoot(), "node-only");
  const node = join(dir, basename(process.execPath));
  try {
    mkdirSync(dir, { recursive: true });
    try { symlinkSync(process.execPath, node); } catch { linkSync(process.execPath, node); }
  } catch {
    // Already made by an earlier call.
  }
  return dir;
}
