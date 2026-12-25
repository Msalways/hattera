// What a confined command may read in the closed places (hidden-places.ts):
// the tools the owner's commands use, found from what the owner's own login
// shell says, and the folders the owner adds for a project.
//
// - The login shell runs here, not in the sandbox: its startup files are the
//   owner's, closed to a command, and need not be opened to it. Only PATH and
//   the variables that name a tool's home are taken from it. Whatever else a
//   startup file exports, keys among it, a confined command does not get.
// - A folder on PATH is readable, and when it is a tool's `bin`, the tool
//   around it: node finds npm next to its bin. Not when that would be the
//   home folder or a place shared by many (`~/.local`), nor when a secret
//   place is in it.
// - Apple's developer tools, wherever the system says they are
//   (apple-tools.ts).
// - Tools and downloaded packages in their usual places in the home folder,
//   by name. Places that also hold a login are named by their harmless parts.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

import { childEnv, DIRECT } from "../child-env.ts";
import { applePlaces, askForCommon, askWith } from "./apple-tools.ts";
import { within } from "./confine.ts";
import { secretPlaces } from "./hidden-places.ts";
import { canonicalPath } from "./real-path.ts";
import { PACKAGES_NAMES } from "./tool-config-files.ts";

const run = promisify(execFile);
const SHELL_TIMEOUT_MS = 20_000;

/** Variables that name a tool's home or its cache: passed on, and what they
 * name is readable. */
const TOOL_VARIABLES = [
  "NVM_DIR", "FNM_DIR", "FNM_MULTISHELL_PATH", "VOLTA_HOME", "ASDF_DIR", "ASDF_DATA_DIR", "MISE_DATA_DIR", "PNPM_HOME", "BUN_INSTALL", "DENO_DIR", "COREPACK_HOME", "PLAYWRIGHT_BROWSERS_PATH",
  "PYENV_ROOT", "RBENV_ROOT", "GEM_HOME", "GOROOT", "GOMODCACHE", "RUSTUP_HOME", "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT", "PUB_CACHE", "DOTNET_ROOT", "NUGET_PACKAGES", "VIRTUAL_ENV", "CONDA_PREFIX",
  "HOMEBREW_PREFIX", "HOMEBREW_CELLAR", "HOMEBREW_REPOSITORY",
] as const;
/** Passed on only: what they name holds more than the tool. */
const NAMED_ONLY = [
  "GOPATH", "CARGO_HOME", "SDKMAN_DIR",
  // Which of Apple's tools are in use; apple-tools.ts finds where they are.
  "DEVELOPER_DIR", "SDKROOT", "TOOLCHAINS",
] as const;

/** Tools and packages in the home folder, where they usually are. */
const USUAL_PLACES = [
  ".nvm", ".volta", ".fnm", ".local/share/fnm", ".asdf", ".local/share/mise", ".nodenv", ".pyenv", ".rbenv", ".rvm", ".goenv", ".jenv", ".sdkman/candidates",
  ".bun", ".deno", ".npm-global", "Library/pnpm", ".local/share/pnpm", ".yarn", ".cargo/bin", ".cargo/registry", ".cargo/git", ".cargo/config.toml", ".cargo/env", ".rustup", "go/pkg", "go/bin",
  ".m2/repository", ".m2/wrapper", ".gradle/caches", ".gradle/wrapper", ".gem/ruby", ".cocoapods/repos", ".pub-cache/hosted", ".pub-cache/bin", ".composer/vendor", ".dotnet", ".nuget/packages", ".local/pipx", ".local/share/uv",
  "Library/Android/sdk", "Library/Java", "Library/Python",
  // Of the caches only those of package managers and browsers for tests.
  ".cache/node", ".cache/pnpm", ".cache/yarn", ".cache/pip", ".cache/uv", ".cache/go-build", ".cache/ms-playwright", ".cache/puppeteer", ".cache/Cypress", ".cache/electron", ".cache/deno", ".cache/prisma",
  "Library/Caches/node", "Library/Caches/pnpm", "Library/Caches/Yarn", "Library/Caches/pip", "Library/Caches/uv", "Library/Caches/go-build", "Library/Caches/ms-playwright", "Library/Caches/Cypress", "Library/Caches/electron",
  "Library/Caches/deno", "Library/Caches/Homebrew/downloads",
];

/** Shared by many tools and by what is not one. */
const SHARED = [".local", ".config", ".cache", "Library", "Documents", "Desktop"];

export interface Toolchain {
  /** PATH and the tools' variables, as the owner's login shell has them. */
  env: Record<string, string>;
  /** Real paths, all there. */
  readable: string[];
  /** On a Mac, the file with what xcrun has found (apple-tools.ts); it need
   * not be there. A run gets a copy. */
  xcrunCache?: string;
}

/** The variables of interest in what `env` printed. */
export function shellVariables(printed: string): Record<string, string> {
  const wanted = new Set<string>(["PATH", ...TOOL_VARIABLES, ...NAMED_ONLY]);
  const found: Record<string, string> = {};
  for (const line of printed.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0 && at < line.length - 1 && wanted.has(line.slice(0, at))) found[line.slice(0, at)] = line.slice(at + 1);
  }
  return found;
}

/** Whether a place may be opened: it is there, it is not the home folder,
 * around it, or shared by many, and no secret place is in it. */
function openable(home: string, there: (path: string) => boolean): (path: string) => boolean {
  const root = canonicalPath(home);
  const secret = secretPlaces(home);
  const clear = (path: string) => !secret.some((place) => within(place, path) || within(path, place));
  const tooWide = (path: string) => within(root, path) || SHARED.some((name) => path === join(root, name));
  return (path) => isAbsolute(path) && there(path) && !tooWide(path) && clear(path);
}

/** What these variables and this home folder make readable. */
export function readablePlaces(env: Readonly<Record<string, string>>, home: string, there: (path: string) => boolean = existsSync): string[] {
  const root = canonicalPath(home);
  const fine = openable(home, there);
  const places: string[] = [];
  for (const entry of (env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const folder = canonicalPath(entry);
    const tool = dirname(folder);
    if (["bin", "sbin", "shims"].includes(basename(folder)) && dirname(dirname(tool)) !== dirname(tool) && fine(tool)) places.push(tool);
    else if (fine(folder)) places.push(folder);
  }
  for (const name of TOOL_VARIABLES) if (env[name] !== undefined && isAbsolute(env[name])) places.push(canonicalPath(env[name]));
  for (const name of USUAL_PLACES) places.push(canonicalPath(join(root, name)));
  const all = [...new Set(places.filter(fine))];
  return all.filter((path) => !all.some((other) => other !== path && within(path, other)));
}

/** Asks the owner's login shell, in the home folder: never where a worker's
 * files are. */
export async function toolchain(shell: string, base: NodeJS.ProcessEnv, home: string, xcrunCache: string): Promise<Toolchain> {
  let printed: string;
  try {
    printed = (await run(shell, ["-l", "-c", "exec /usr/bin/env"], { cwd: home, env: base, timeout: SHELL_TIMEOUT_MS, maxBuffer: 1024 * 1024 })).stdout;
  } catch (error) {
    throw new Error(`the login shell ${shell} did not say where the owner's tools are: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
  }
  const env = shellVariables(printed);
  const own = readablePlaces(env, home);
  if (process.platform !== "darwin") return { env, readable: own };
  const apple = { ...base, ...env };
  const readable = [...own, ...(await appleTools(apple, home, xcrunCache))];
  // The rest is not waited for: a run that starts meanwhile has what is found
  // by then, and the file is there for the next start of Hattera. Nothing
  // depends on it, so a lookup that cannot even be started ends here and not
  // as a rejection no one holds, which would end the server.
  askForCommon(askWith(apple, home, xcrunCache)).catch(() => undefined);
  return { env, readable, xcrunCache };
}

/** Apple's developer tools on this Mac; what xcrun finds is kept in
 * `xcrunCache`. */
export async function appleTools(env: NodeJS.ProcessEnv, home: string, xcrunCache: string): Promise<string[]> {
  return (await applePlaces(askWith(env, home, xcrunCache))).filter(openable(home, existsSync));
}

/** Why the owner cannot open this folder to a project's commands, or its
 * path. `~/` is the home folder. */
export function addedPlace(text: string, home: string, dataDir: string): { path: string } | { problem: string } {
  const typed = text.trim();
  const path = typed.startsWith("~/") ? join(home, typed.slice(2)) : typed;
  if (!isAbsolute(path)) return { problem: `${JSON.stringify(typed)} is not a full path` };
  const real = canonicalPath(path);
  if (!existsSync(real)) return { problem: `${typed} is not there` };
  if (within(canonicalPath(home), real)) return { problem: `${typed} is the whole home folder, or around it; name the folder that is needed` };
  const secret = secretPlaces(home, [dataDir]).find((place) => within(place, real) || within(real, place));
  if (secret !== undefined) return { problem: `${typed} has keys, sign-ins or private data in it (${secret}), which stay closed` };
  return { path: real };
}

/** What of the project's main folder its commands may read: its git folder,
 * without which no git command works in a work copy, and folders of installed
 * packages that the work copy has links to. The link says which, but opens
 * nothing else: it is a worker's to make. */
export async function projectPlaces(folder: string, project: { folder: string; gitDirName: string }): Promise<string[]> {
  const root = canonicalPath(project.folder);
  const names = PACKAGES_NAMES.flatMap((name) => ["-o", "-name", name]).slice(1);
  const { stdout } = await run("/usr/bin/find", [folder, "-mindepth", "1", "(", ...names, ")", "-prune", "-type", "l", "-print0"], { timeout: 5 * 60 * 1000, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", env: childEnv({ pass: DIRECT }) });
  const linked = stdout.split("\0").filter(Boolean).map((path) => canonicalPath(path)).filter((path) => path !== root && within(path, root) && (PACKAGES_NAMES as readonly string[]).includes(basename(path)));
  return [...new Set([canonicalPath(join(project.folder, project.gitDirName)), ...linked])];
}
