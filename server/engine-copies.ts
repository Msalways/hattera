// Which copy of an engine's CLI Hattera runs: a recorded choice, not a side
// effect of where Hattera installed its own copy.
//
// Hattera's own copies live in its tools folder (engine-install.ts,
// official-engine-install.ts). One runs ahead of every other copy only when
// the choice is recorded here: Hattera installed it because no other copy
// existed ("only-copy"), or the owner chose it ("owner"). Without a record it
// is a fallback, after every other place, so the owner's own copy wins and
// the owner's own updates (npm, `claude update`, brew) are the ones Hattera
// runs. The choice lives in `<data>/tools/engines/copies.json`, by CLI name.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { childEnv, DIRECT, TOOL_HOMES, TOOL_SETTINGS } from "./child-env.ts";
import { DATA_DIR } from "./config.ts";
import { augmentedPath, binaryIdentity, findCliCandidates, locateCli, registerPathDir, splitCliString, unregisterPathDir } from "./env-path.ts";
import { execCli } from "./procs.ts";

/** Why Hattera's own copy runs ahead of the others. */
export type AppCopyReason = "only-copy" | "owner";

export interface AppCopyChoice {
  reason: AppCopyReason;
  at: number;
}

const choicesFile = (baseDir: string) => join(baseDir, "tools", "engines", "copies.json");

function readChoices(baseDir: string): Record<string, AppCopyChoice> {
  try {
    const raw = JSON.parse(readFileSync(choicesFile(baseDir), "utf8")) as Record<string, unknown>;
    const out: Record<string, AppCopyChoice> = {};
    for (const [cli, value] of Object.entries(raw ?? {})) {
      const choice = value as Partial<AppCopyChoice> | null;
      if (choice && (choice.reason === "only-copy" || choice.reason === "owner") && typeof choice.at === "number") out[cli] = { reason: choice.reason, at: choice.at };
    }
    return out;
  } catch {
    return {};
  }
}

function writeChoices(baseDir: string, choices: Record<string, AppCopyChoice>): void {
  const file = choicesFile(baseDir);
  mkdirSync(dirname(file), { recursive: true });
  const temporary = join(dirname(file), `copies-${randomUUID()}.json`);
  writeFileSync(temporary, JSON.stringify(choices, null, 2));
  renameSync(temporary, file);
}

/** The recorded choice to run Hattera's own copy of `cli`, or null. */
export function appCopyChoice(baseDir: string, cli: string): AppCopyChoice | null {
  return readChoices(baseDir)[cli] ?? null;
}

const realOrResolved = (path: string) => {
  try { return realpathSync(path); } catch { return resolve(path); }
};
const inside = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

/** True for a file in Hattera's own tools folder: a copy Hattera installed. */
export function isAppCopy(path: string, baseDir: string = DATA_DIR): boolean {
  const tools = join(baseDir, "tools");
  return inside(resolve(tools), resolve(path)) || inside(realOrResolved(tools), realOrResolved(path));
}

/** True when a bare `cli` setting runs Hattera's own copy. A configured path
 * or wrapper is the owner's pick of a file and never Hattera's to replace. */
export function runsAppCopy(cli: string, baseDir: string = DATA_DIR): boolean {
  const words = splitCliString(cli);
  if (words.length !== 1 || /[/\\]/.test(cli) || /^[a-zA-Z]:/.test(cli)) return false;
  const path = locateCli(cli);
  return path !== null && isAppCopy(path, baseDir);
}

/** The copy of `cli` that is not Hattera's and that a spawn would run, if
 * any: what the owner installed and updates themself. */
export function ownCopyOf(cli: string, baseDir: string = DATA_DIR): string | null {
  const path = locateCli(cli);
  if (!path) return null;
  return runsAppCopy(cli, baseDir) ? null : path;
}

/** Hattera's own directories that hold engine CLIs, per data directory and
 * per role (an npm slot, the legacy npm prefix, an official installer). */
interface AppDir {
  dir: string;
  /** The engine CLIs it holds: its placement follows their choices. */
  clis: readonly string[];
}
const appDirsByBase = new Map<string, Map<string, AppDir>>();

const binaryIn = (dir: string, cli: string): boolean => {
  const names = process.platform === "win32" ? [`${cli}.exe`, `${cli}.cmd`] : [cli];
  return names.some((name) => existsSync(join(dir, name)));
};

function place(baseDir: string, entry: AppDir): void {
  const choices = readChoices(baseDir);
  const chosen = entry.clis.length > 0 && entry.clis.every((cli) => choices[cli]);
  registerPathDir(entry.dir, chosen ? "ahead" : "fallback");
}

/** Put one of Hattera's directories on the engines' PATH where its CLIs'
 * choices say. `role` names what it is; a new directory for the same role (a
 * verified update's slot) replaces the old one. */
export function registerAppDir(baseDir: string, role: string, dir: string, clis: readonly string[]): void {
  let dirs = appDirsByBase.get(baseDir);
  if (!dirs) appDirsByBase.set(baseDir, dirs = new Map());
  const previous = dirs.get(role);
  if (previous && previous.dir !== dir) unregisterPathDir(previous.dir);
  const entry = { dir, clis };
  dirs.set(role, entry);
  place(baseDir, entry);
}

/** Record that Hattera's copy of `cli` runs because no other copy exists,
 * when that is so and nothing is recorded yet; then place its directories.
 * Run after Hattera installs a copy, and at boot for copies installed before
 * choices were recorded: a copy that was the only one keeps running ahead,
 * and one beside an owner's own copy steps behind it. */
export function settleAppCopy(baseDir: string, cli: string): void {
  const dirs = [...(appDirsByBase.get(baseDir)?.values() ?? [])].filter((entry) => entry.clis.includes(cli));
  if (!dirs.some((entry) => binaryIn(entry.dir, cli))) return;
  const choices = readChoices(baseDir);
  if (!choices[cli] && !findCliCandidates(cli).some((path) => !isAppCopy(path, baseDir))) {
    writeChoices(baseDir, { ...choices, [cli]: { reason: "only-copy", at: Date.now() } });
  }
  for (const entry of dirs) place(baseDir, entry);
}

/** Every CLI one of Hattera's directories holds, for the boot pass. */
export function settleAppCopies(baseDir: string): void {
  const clis = new Set([...(appDirsByBase.get(baseDir)?.values() ?? [])].flatMap((entry) => entry.clis));
  for (const cli of clis) settleAppCopy(baseDir, cli);
}

/** The owner's choice: run Hattera's copy of `cli` ("app") or their own
 * ("own", which removes the record so the first other copy wins). */
export function chooseEngineCopy(baseDir: string, cli: string, copy: "app" | "own"): void {
  const choices = readChoices(baseDir);
  if (copy === "app") choices[cli] = { reason: "owner", at: Date.now() };
  else delete choices[cli];
  writeChoices(baseDir, choices);
  for (const entry of appDirsByBase.get(baseDir)?.values() ?? []) if (entry.clis.includes(cli)) place(baseDir, entry);
}

// Versions of every copy found (the detection report lists each with its
// own --version). Probed in the detection pass, never per turn, and keyed by
// the binary's identity so an updated file is probed again.
const PROBE_TIMEOUT_MS = 10_000;
const versions = new Map<string, string | null>();

/** The last --version a copy answered: undefined when not probed yet, null
 * when it gave none. */
export function copyVersion(path: string): string | null | undefined {
  const identity = binaryIdentity(path);
  return identity ? versions.get(identity) : undefined;
}

/** Ask each copy not probed since it last changed for its --version. */
export async function probeCopyVersions(paths: readonly string[]): Promise<void> {
  // To say its version a CLI needs no sign-in, so it gets none (child-env.ts).
  const env = childEnv({ pass: [...DIRECT, ...TOOL_HOMES, ...TOOL_SETTINGS], set: { PATH: augmentedPath(), NO_COLOR: "1" } });
  await Promise.all([...new Set(paths)].map(async (path) => {
    const identity = binaryIdentity(path);
    if (!identity || versions.has(identity)) return;
    const version = await new Promise<string | null>((done) => {
      execCli(path, ["--version"], { env, timeout: PROBE_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 64 * 1024 }, (error, stdout) => {
        done(error ? null : String(stdout).trim().split(/\r?\n/)[0]?.slice(0, 200) || null);
      });
    });
    versions.set(identity, version);
  }));
}
