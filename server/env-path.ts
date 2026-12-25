// PATH augmentation for GUI launches — the fix for "CLI not found" when
// the app is opened from Finder (issues #8, #12).
//
// A macOS app launched from Finder inherits a bare PATH
// (/usr/bin:/bin:...): no ~/.local/bin (the claude installer default),
// no /opt/homebrew/bin, and no nvm/volta/asdf shims — those only exist
// in interactive shells. The terminal sees the CLIs; the packaged app
// doesn't. So every spawn of an agent CLI goes through augmentedPath():
// the inherited PATH, plus the well-known install locations that exist
// on this machine, plus (async, best-effort) whatever PATH the user's
// real login shell reports.
import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync, statSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, extname, isAbsolute, join } from "node:path";

import { childEnv, DIRECT } from "./child-env.ts";
import type { DetectionPlace, DetectionPlaceKind, DetectionReport } from "../shared/routing.ts";

/** A folder the PATH scan searches, and the install method it belongs to.
 * `searchable: false` stands for a version manager with nothing installed:
 * it is reported, never put on PATH. */
interface KnownPlace {
  dir: string;
  label: string;
  searchable: boolean;
}

/** Every version's bin folder under a version manager's root, newest first so
 * a CLI installed under the latest node wins; the root itself, unsearchable,
 * when it holds no version. */
function versionBinPlaces(root: string, binOf: (version: string) => string, label: string): KnownPlace[] {
  try {
    const versions = readdirSync(root)
      .filter((v) => v.startsWith("v"))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    if (versions.length) return versions.map((v) => ({ dir: binOf(v), label: `${label} (node ${v})`, searchable: true }));
  } catch {
    // no such folder: reported below
  }
  return [{ dir: root, label, searchable: false }];
}

/** nvm keeps every node version's bin dir separately. */
function nvmPlaces(home: string): KnownPlace[] {
  const base = join(home, ".nvm", "versions", "node");
  return versionBinPlaces(base, (v) => join(base, v, "bin"), "nvm");
}

/** fnm keeps each node version under <root>/node-versions/<v>/installation,
 * the root being $FNM_DIR, else its XDG folder, its macOS folder, or the
 * older ~/.fnm. The `default` alias points at one of those versions. */
function fnmPlaces(home: string): KnownPlace[] {
  const fromEnv = sealedFixture() ? undefined : process.env.FNM_DIR;
  const roots = fromEnv ? [fromEnv] : [
    join(home, ".local", "share", "fnm"),
    ...(process.platform === "darwin" ? [join(home, "Library", "Application Support", "fnm")] : []),
    join(home, ".fnm"),
  ];
  return roots.flatMap((root) => {
    const versions = join(root, "node-versions");
    const alias = join(root, "aliases", "default", "bin");
    return [
      ...(existsSync(alias) ? [{ dir: alias, label: "fnm (default alias)", searchable: true }] : []),
      ...versionBinPlaces(versions, (v) => join(versions, v, "installation", "bin"), "fnm"),
    ];
  });
}

/** pnpm links global binaries straight into $PNPM_HOME; without it, into
 * its per-platform default. A sealed fixture keeps to its own home. */
function pnpmPlace(home: string): KnownPlace {
  const fromEnv = sealedFixture() ? undefined : process.env.PNPM_HOME;
  if (fromEnv) return { dir: fromEnv, label: "pnpm global ($PNPM_HOME)", searchable: true };
  const dir = process.platform === "darwin" ? join(home, "Library", "pnpm") : join(home, ".local", "share", "pnpm");
  return { dir, label: "pnpm global", searchable: true };
}

/** The name of the empty folder a test's sealed PATH starts with
 * (server/testing/sealed-path.ts). A server a test starts carries the PATH
 * it was given even when it was handed a fresh environment, so the PATH
 * itself says the process is a sealed test fixture. */
export const SEALED_PATH_MARKER = ".omb-sealed-path";

/** A sealed test fixture finds CLIs only where it was granted them: its own
 * PATH, OMB_EXTRA_PATH, app-managed dirs, and install dirs under its own
 * temporary home. The machine-wide install dirs and the login shell's PATH
 * would hand it this computer's real CLIs — a Homebrew `codex` made the
 * fixture's ChatGPT plan engine "available" on a developer Mac (#2035).
 * Set by OMB_TEST_SEALED_PATH, or by a PATH the test sealed. */
function sealedFixture(): boolean {
  return process.env.OMB_TEST_SEALED_PATH === "1"
    || (process.env.PATH ?? "").split(delimiter).some((dir) => basename(dir) === SEALED_PATH_MARKER);
}

function knownPlaces(): KnownPlace[] {
  const home = homedir();
  const place = (dir: string, label: string): KnownPlace => ({ dir, label, searchable: true });
  return [
    place(join(home, ".local", "bin"), "claude installer"),
    place(join(home, ".npm-global", "bin"), "npm prefix ~/.npm-global"),
    place(join(home, ".kimi-code", "bin"), "kimi-code installer"),
    place(join(home, ".grok", "bin"), "x.ai installer"),
    place(join(home, ".opencode", "bin"), "opencode installer"),
    place(join(home, ".claude", "local"), "claude local install"),
    // Machine-wide rather than under the (possibly temporary) home.
    ...(sealedFixture() ? [] : [
      place("/opt/homebrew/bin", "Homebrew (Apple silicon)"),
      place("/usr/local/bin", "Homebrew (Intel) or a classic install"),
    ]),
    place(join(home, ".volta", "bin"), "Volta"),
    place(join(home, ".bun", "bin"), "Bun"),
    place(join(home, ".asdf", "shims"), "asdf"),
    place(join(home, ".local", "share", "mise", "shims"), "mise"),
    place(join(home, ".deno", "bin"), "Deno"),
    place(join(home, "bin"), "~/bin"),
    pnpmPlace(home),
    ...nvmPlaces(home),
    ...fnmPlaces(home),
  ];
}

/** Windows equivalents of knownPlaces. A GUI app inherits the user PATH at
 * launch, but only at launch: a CLI installed while the app is running is
 * invisible until it restarts, because Windows never pushes PATH changes
 * into a live process. Scanning the standard install locations recovers
 * those without a restart — `~/.grok/bin` (the x.ai installer) and
 * `%APPDATA%\npm` (global npm shims), plus `%LOCALAPPDATA%\agy\bin` and
 * `%LOCALAPPDATA%\cursor-agent`, cover every engine we ship an install
 * command for. */
function windowsKnownPlaces(): KnownPlace[] {
  const home = homedir();
  const appData = process.env.APPDATA ?? join(home, "AppData", "Roaming");
  const localAppData = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
  const place = (dir: string, label: string): KnownPlace => ({ dir, label, searchable: true });
  return [
    place(join(appData, "npm"), "npm global"), // npm -g shims: claude, codex
    place(join(home, ".kimi-code", "bin"), "kimi-code installer"), // recover Kimi installs after a GUI launch too
    place(join(home, ".grok", "bin"), "x.ai installer"),
    place(join(localAppData, "agy", "bin"), "Antigravity installer"),
    // Cursor installer: cursor-agent.* and its `agent` copies (MOCA-272)
    place(join(localAppData, "cursor-agent"), "Cursor installer"),
    place(join(home, ".local", "bin"), "claude native installer"),
    place(join(home, ".claude", "local"), "claude local install"),
    place(join(home, "bin"), "Factory droid installer"), // %USERPROFILE%\bin
    place(join(home, ".bun", "bin"), "Bun"),
    place(join(home, ".deno", "bin"), "Deno"),
    place(join(home, "go", "bin"), "Go"),
    place(join(process.env.ProgramFiles ?? "C:\\Program Files", "Docker", "Docker", "resources", "bin"), "Docker Desktop installer"),
    ...(process.env.PNPM_HOME && !sealedFixture() ? [place(process.env.PNPM_HOME, "pnpm global ($PNPM_HOME)")] : []),
  ];
}

const platformKnownPlaces = (): KnownPlace[] => (process.platform === "win32" ? windowsKnownPlaces() : knownPlaces());

let cached: string | null = null;
let probed = false;
let loginShellPath: string | null = null;

// Directories the app manages itself (the copies of engines it installed).
// Where each goes is the recorded choice of which copy runs
// (engine-copies.ts), never a side effect of having installed one: "ahead"
// of everything for a copy Hattera runs on purpose, "fallback" after every
// other place, so an owner's own copy on PATH wins over it.
export type AppDirPlacement = "ahead" | "fallback";
const registeredDirs: { dir: string; placement: AppDirPlacement }[] = [];

/** Put an app-managed directory on the engines' PATH, or move it. The most
 * recently registered directory comes first within its placement. */
export function registerPathDir(dir: string, placement: AppDirPlacement): void {
  const existing = registeredDirs.findIndex((entry) => entry.dir === dir);
  if (existing !== -1 && registeredDirs[existing]!.placement === placement) return;
  if (existing !== -1) registeredDirs.splice(existing, 1);
  registeredDirs.unshift({ dir, placement });
  resetPathCache();
}

/** Take an app-managed directory off the engines' PATH (a removed slot). */
export function unregisterPathDir(dir: string): void {
  const existing = registeredDirs.findIndex((entry) => entry.dir === dir);
  if (existing === -1) return;
  registeredDirs.splice(existing, 1);
  resetPathCache();
}

/** Drop the memoized PATH so the next augmentedPath() rescans. Called when
 * the app re-probes engines, so "check again" can find something installed
 * since launch instead of answering from the PATH we booted with. `probed`
 * must reset too: the login-shell probe merges rc-file PATH entries (e.g.
 * ~/.kimi-code/bin exported from .zshrc) into the cache asynchronously,
 * and without resetting it a rescan would rebuild the cache without those
 * entries and never re-probe — "check again" would permanently lose
 * anything only the login shell's rc file knows about. */
export function resetPathCache(): void {
  cached = null;
  probed = false;
}

/** One folder in the order a bare CLI name is looked up. */
interface SearchedFolder {
  dir: string;
  kind: Exclude<DetectionPlaceKind, "set-by-you" | "login-shell">;
  label: string;
  searchable: boolean;
}

/** Every folder a spawn searches, in PATH order, each with where it came
 * from. Folders that do not exist are kept here (the detection report shows
 * them); augmentedPath() drops the app's and the well-known ones that do not. */
function searchOrder(): SearchedFolder[] {
  const folders = (dirs: readonly string[], kind: SearchedFolder["kind"], label: string) =>
    dirs.filter(Boolean).map((dir): SearchedFolder => ({ dir, kind, label, searchable: true }));
  return [
    ...folders(appDirs("ahead"), "app", "installed by Hattera, chosen to run"),
    ...folders(process.env.OMB_EXTRA_PATH ? process.env.OMB_EXTRA_PATH.split(delimiter) : [], "path", "OMB_EXTRA_PATH"),
    ...folders(process.env.PATH ? process.env.PATH.split(delimiter) : [], "path", "the app's PATH"),
    // Keep the last successful login-shell result while a rescan starts a
    // fresh asynchronous probe. Otherwise resetPathCache() would make
    // rc-only CLIs disappear again for the response that triggered it.
    ...folders(loginShellPath ? loginShellPath.split(delimiter) : [], "path", "your login shell's PATH"),
    ...folders(loginShellDirs, "path", "found by your login shell"),
    // Both platforms scan their standard install locations; only the
    // login-shell probe below stays unix-only, since Windows has no
    // equivalent rc file to source.
    ...platformKnownPlaces().map((place): SearchedFolder => ({ ...place, kind: "known" })),
    // Last: a copy Hattera installed runs only when no other place has one,
    // unless it was chosen above.
    ...folders(appDirs("fallback"), "app", "installed by Hattera"),
  ];
}

const appDirs = (placement: AppDirPlacement) => registeredDirs.filter((entry) => entry.placement === placement).map((entry) => entry.dir);

/** Current best PATH, synchronously. Cheap after the first call. */
export function augmentedPath(): string {
  if (cached === null) {
    cached = mergePaths(searchOrder()
      .filter((folder) => folder.searchable && (folder.kind === "path" || existsSync(folder.dir)))
      .map((folder) => folder.dir));
  }
  // belt-and-braces: fold in the login shell's PATH once, in the
  // background — catches anything the known-dirs list doesn't (custom
  // rc exports). Never blocks a spawn; the next one benefits.
  if (!probed && !process.env.VITEST && !sealedFixture() && process.platform !== "win32") {
    probed = true;
    probeLoginShellPath();
  }
  return cached;
}

/** The folders of the same discovery that a project's own command (setup, a
 * check) may be found in, after the ones its login shell names: what the
 * server was started with, what an interactive shell adds (nvm in .zshrc),
 * and the usual places. In the order a CLI is looked up.
 *
 * Left out: Hattera's own copies of engines, which are not a project's
 * tools; a relative folder, which the command would look for inside the work
 * copy; and a package runner's `node_modules/.bin`, which `pnpm` and `npx` put
 * in front when they start the server, and which is in a project's folder. */
export function projectToolPath(): string {
  // Starts the look into the interactive shell, once. Its answer is read from
  // searchOrder, where it comes before the usual places, so the node version
  // the owner's shell picks wins over another that is only installed.
  augmentedPath();
  return mergePaths(searchOrder()
    .filter(({ dir, kind, searchable }) => searchable && kind !== "app" && isAbsolute(dir) && !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir) && existsSync(dir))
    .map(({ dir }) => dir));
}

function mergePaths(parts: string[]): string {
  return [...new Set(parts.filter(Boolean))].join(delimiter);
}

function probeLoginShellPath(): void {
  const shell = process.env.SHELL || "/bin/zsh";
  // -l -i: nvm and friends live in .zshrc/.bashrc, which only interactive
  // shells read. A marker isolates $PATH from any rc-file noise.
  execFile(
    shell,
    ["-l", "-i", "-c", 'printf "__OMB_PATH__%s" "$PATH"'],
    { timeout: 5000, env: childEnv({ pass: DIRECT }) },
    (err, stdout) => {
      if (err || !stdout) return;
      const m = /__OMB_PATH__([^\n]*)/.exec(stdout);
      if (!m || !m[1]) return;
      loginShellPath = m[1];
      cached = mergePaths([...(cached ?? "").split(delimiter), ...m[1].split(delimiter)]);
    },
  );
}

// Engine detection (P1-18) ─────────────────────────────────────────────
// A detection pass reports every place an engine's binary was looked for
// and what each gave. The login shell is asked by name (`command -v`) once
// per pass, with a timeout, and only for names no other place found: it can
// be slow, so it never runs per turn.

/** How long a detection pass waits for the login shell. */
export const LOGIN_SHELL_LOOKUP_TIMEOUT_MS = 5000;

/** What the last login-shell lookup answered. */
export interface LoginShellLookup {
  shell: string;
  at: number;
  outcome: "answered" | "timed-out" | "failed" | "skipped";
  /** Why it did not answer; null when it did. */
  reason: string | null;
  timeoutMs: number;
  /** Each name asked, with the absolute path `command -v` gave, or null. */
  found: Record<string, string | null>;
}

let loginShellLookup: LoginShellLookup | null = null;
/** Folders only the login shell's `command -v` knew; on PATH from then on. */
const loginShellDirs: string[] = [];

const LOOKUP_NAME = /^[\w.+-]+$/;

/** Ask the owner's login shell where each name is (`command -v`), once, with
 * a timeout. What it finds goes on the augmented PATH, so a turn runs the
 * binary the report names. */
export async function lookUpInLoginShell(names: readonly string[], timeoutMs = LOGIN_SHELL_LOOKUP_TIMEOUT_MS): Promise<LoginShellLookup> {
  const shell = process.env.SHELL || "/bin/zsh";
  const asked = [...new Set(names.filter((name) => LOOKUP_NAME.test(name)))];
  const done = (outcome: LoginShellLookup["outcome"], reason: string | null, found: Record<string, string | null> = {}): LoginShellLookup => {
    loginShellLookup = { shell, at: Date.now(), outcome, reason, timeoutMs, found };
    return loginShellLookup;
  };
  if (process.platform === "win32") return done("skipped", "Windows has no login shell to ask.");
  if (sealedFixture()) return done("skipped", "A sealed test fixture does not ask this computer's login shell.");
  if (!asked.length) return done("skipped", "Nothing to look up.");
  const stdout = await new Promise<{ out: string } | { timedOut: boolean; message: string }>((resolve) => {
    // -l -i, as probeLoginShellPath: version managers set PATH in rc files
    // only interactive shells read. Names arrive as positional arguments,
    // never inside the script text.
    execFile(
      shell,
      ["-l", "-i", "-c", 'for n in "$@"; do printf "__OMB_CMD__%s=%s\\n" "$n" "$(command -v -- "$n" 2>/dev/null)"; done', "hattera", ...asked],
      { timeout: timeoutMs, env: childEnv({ pass: DIRECT }) },
      (err, out) => {
        const failure = err as (NodeJS.ErrnoException & { killed?: boolean }) | null;
        if (failure && failure.killed) resolve({ timedOut: true, message: "" });
        else if (failure && !out) resolve({ timedOut: false, message: failure.message });
        else resolve({ out: String(out) });
      },
    );
  });
  if (!("out" in stdout)) {
    return stdout.timedOut
      ? done("timed-out", `Your login shell (${shell}) did not answer within ${timeoutMs / 1000} seconds.`)
      : done("failed", `Your login shell (${shell}) could not be asked: ${stdout.message}`);
  }
  const found: Record<string, string | null> = Object.fromEntries(asked.map((name) => [name, null]));
  for (const match of stdout.out.matchAll(/__OMB_CMD__([\w.+-]+)=([^\n]*)/g)) {
    const [, name, path] = match;
    // An alias or a function is not a binary Hattera can spawn.
    if (name! in found && path!.startsWith("/") && isFile(path!)) found[name!] = path!;
  }
  let added = false;
  for (const path of Object.values(found)) {
    const dir = path && dirname(path);
    if (dir && !loginShellDirs.includes(dir)) {
      loginShellDirs.push(dir);
      added = true;
    }
  }
  if (added) cached = null;
  return done("answered", null, found);
}

/** The last login-shell lookup, if a detection pass has run one. */
export function lastLoginShellLookup(): LoginShellLookup | null {
  return loginShellLookup;
}

const isPathish = (cli: string) => /[/\\]/.test(cli) || /^[a-zA-Z]:/.test(cli);

/** The command word a `cli` setting runs: an existing file with spaces as
 * itself, else the first token (wrapper strings carry fixed arguments). */
function commandWord(cli: string): string {
  const trimmed = cli.trim();
  if (trimmed.includes(" ") && existsSync(trimmed)) return trimmed;
  return splitCliString(trimmed)[0] ?? trimmed;
}

/** The binary `name` in one folder, PATHEXT-aware, or null. */
function binaryIn(dir: string, name: string): string | null {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  for (const ext of exts) {
    const p = join(dir, name + ext);
    if (existsSync(p)) return p;
  }
  return null;
}

/** The absolute path a spawn of `cli` would run, or null when nothing is
 * there. Used to name the binary in a failed version check. */
export function locateCli(cli: string): string | null {
  const word = commandWord(cli);
  if (!word) return null;
  if (isPathish(word)) return isFile(word) ? word : null;
  return findCliCandidates(word)[0] ?? null;
}

/** What a spawn of `cli` runs, as a file: its real path, modification time
 * and size. An update that replaces the binary at the same path changes it,
 * so a process started before the update is told apart from the binary
 * there now. Null when nothing is there. */
export function binaryIdentity(cli: string): string | null {
  const path = locateCli(cli);
  if (!path) return null;
  try {
    const real = realpathSync(path);
    const stat = statSync(real);
    return `${real}\u0000${stat.mtimeMs}\u0000${stat.size}`;
  } catch {
    return null;
  }
}

/** Every place a detection pass searched for `cli`, in the order a spawn
 * searches them, with what each gave. `setByYou`: the owner pointed Hattera
 * at this binary (Set CLI), so it leads the report. */
export function detectCli(cli: string, options: { setByYou?: boolean } = {}): Pick<DetectionReport, "places" | "chosen"> & { name: string } {
  const word = commandWord(cli);
  const places: DetectionPlace[] = [];
  if (options.setByYou && isPathish(word)) {
    // An explicit path is run as it is: nothing else is searched.
    const found = isFile(word);
    places.push({ kind: "set-by-you", place: word, label: "set by you", result: found ? "found" : "not-found", path: found ? word : null,
      reason: found ? null : "No file at this path." });
    return { places, chosen: found ? word : null, name: word };
  }
  const seen = new Set<string>();
  for (const folder of searchOrder()) {
    if (seen.has(folder.dir)) continue;
    seen.add(folder.dir);
    const exists = folder.searchable && existsSync(folder.dir);
    const path = exists ? binaryIn(folder.dir, word) : null;
    places.push({
      kind: folder.kind,
      place: folder.dir,
      label: folder.label,
      result: path ? "found" : exists ? "not-found" : "no-folder",
      path,
      reason: path ? null : exists ? `No ${word} here.` : folder.searchable ? "This folder does not exist." : "Nothing is installed here.",
    });
  }
  const chosen = places.find((place) => place.path)?.path ?? null;
  for (const place of places) {
    if (place.path && place.path !== chosen) place.reason = `Found, but ${chosen} comes first.`;
  }
  if (process.platform !== "win32") places.push(loginShellPlace(word, chosen));
  if (options.setByYou) {
    places.unshift({ kind: "set-by-you", place: cli, label: "set by you", result: chosen ? "found" : "not-found", path: chosen,
      reason: chosen ? null : `No ${word} in any place below.` });
  }
  return { places, chosen, name: word };
}

function loginShellPlace(name: string, chosen: string | null): DetectionPlace {
  const lookup = loginShellLookup;
  const base = { kind: "login-shell" as const, place: lookup?.shell ?? (process.env.SHELL || "/bin/zsh"), label: "your login shell (command -v)" };
  if (!lookup || !(name in lookup.found) && lookup.outcome === "answered") {
    return { ...base, result: "skipped", path: null,
      reason: chosen ? "Not asked: an earlier place has it." : "Not asked yet; the next detection pass asks it." };
  }
  if (lookup.outcome !== "answered") {
    return { ...base, result: lookup.outcome === "timed-out" ? "timed-out" : lookup.outcome === "failed" ? "not-found" : "skipped", path: null, reason: lookup.reason };
  }
  const path = lookup.found[name] ?? null;
  return { ...base, result: path ? "found" : "not-found", path,
    reason: path ? (path === chosen ? null : `Found, but ${chosen} comes first.`) : `command -v ${name} found nothing.` };
}

/** Test hook — the cache is process-wide otherwise. */
export function resetPathCacheForTests(): void {
  cached = null;
  probed = false;
  loginShellPath = null;
  loginShellLookup = null;
  loginShellDirs.length = 0;
  registeredDirs.length = 0;
}

/** The user's home directory as this platform defines it. Windows keeps the
 * real profile in USERPROFILE; a HOME that leaks in from a POSIX-flavored
 * shell is not where Windows CLIs keep their state, so USERPROFILE wins there
 * and HOME wins everywhere else. */
export function userHome(env: Record<string, string | undefined> = process.env): string {
  return process.platform === "win32"
    ? env.USERPROFILE || env.HOME || homedir()
    : env.HOME || env.USERPROFILE || homedir();
}

/** `<user home>/.<name>` — the per-harness state directory every CLI keeps
 * (`.qwen`, `.grok`, `.codex`…), Windows-correct everywhere. */
export function harnessHome(name: string, env: Record<string, string | undefined> = process.env): string {
  return join(userHome(env), `.${name}`);
}

/** Every `name` binary on the augmented PATH as absolute paths, in PATH
 * order (first = what a bare name would run). Used by the Engines panel's
 * "detected" dropdown and the /api/cli-candidates endpoint. A path-ish
 * name is echoed back as-is — it already IS a location. */
export function findCliCandidates(name: string): string[] {
  if (!name || /[\n\r]/.test(name)) return [];
  if (/[/\\]/.test(name) || /^[a-zA-Z]:/.test(name)) return [name];
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  const out: string[] = [];
  for (const dir of augmentedPath().split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, name + ext);
      if (existsSync(p)) {
        out.push(p);
        break;
      }
    }
  }
  return out;
}

// Windows CLI resolution ───────────────────────────────────────────────
// PATH alone is not enough on Windows. libuv ignores PATHEXT, so
// spawn("claude") never finds claude.cmd — and since Node's
// CVE-2024-27980 fix, spawning a .cmd without shell:true throws
// synchronously anyway. shell:true is not an option here: the drivers
// pass raw JSON in argv (claude's --mcp-config), which cmd would mangle.
// Windows also has no #! support, so a node-shebang script (every fake
// CLI in server/testing) is unspawnable as itself.
//
// So resolve the real file ourselves, PATHEXT-aware, and turn what we
// find into a spawn that needs no shell: npm's .cmd shims are parsed
// down to the .exe or node script they wrap, and shebang scripts become
// `node <script>`. An unknown shim is deliberately left unspawnable instead
// of crossing the repository's no-shell security boundary.

export interface ResolvedSpawn {
  command: string;
  args: string[];
}

/** Split a `cli` string into [command, ...fixedArgs] on unquoted whitespace —
 * a mini tokenizer, never a shell. Quotes group segments (paths with spaces,
 * fixed args with spaces); no escapes, no substitution, nothing evaluated. */
export function splitCliString(cli: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (const ch of cli.trim()) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) out.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function isFile(p: string): boolean {
  try {
    // Windows can stat a shim behind an inaccessible directory junction
    // while existsSync/readFileSync and CreateProcess still fail on it.
    // Discovery uses existsSync too; execution must choose the same copy.
    return existsSync(p) && (statSync(p, { throwIfNoEntry: false })?.isFile() ?? false);
  } catch {
    return false;
  }
}

/** PATHEXT-aware `which`. A path-ish cli is probed where it points. */
function whichWin(cli: string, env?: NodeJS.ProcessEnv): string | null {
  const exts = ((env ?? process.env).PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  // an extensionless name is not runnable on Windows, so PATHEXT wins over
  // the bare file — npm installs both `claude` (a sh script) and `claude.cmd`
  const probe = (base: string) => {
    const order = extname(base) ? [base, ...exts.map((e) => base + e)] : [...exts.map((e) => base + e), base];
    return order.find(isFile) ?? null;
  };
  if (/[\\/]/.test(cli) || /^[a-zA-Z]:/.test(cli)) return probe(cli);
  const path = env ? (env.PATH ?? env.Path ?? "") : augmentedPath();
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const hit = probe(join(dir, cli));
    if (hit) return hit;
  }
  return null;
}

/** node.exe to run a script with: the one npm's shim would pick, else PATH,
 * else this executable only when it really is Node. In a packaged app,
 * process.execPath is Electron and must never be mistaken for node.exe. */
function nodeExe(near: string, env?: NodeJS.ProcessEnv): string | null {
  const local = join(near, "node.exe");
  if (isFile(local)) return local;
  // Ask for the executable explicitly so a custom PATHEXT ordering cannot
  // make a stray node.cmd hide the real node.exe beside it.
  const onPath = whichWin("node.exe", env);
  if (onPath && extname(onPath).toLowerCase() === ".exe") return onPath;
  return (process.versions as Record<string, string | undefined>).electron ? null : process.execPath;
}

/** npm/pnpm .cmd shims all spell their target as "%dp0%\..." (or
 * "%~dp0\..."). Whatever of those exists on disk is what the shim runs. */
function parseCmdShim(shim: string, env?: NodeJS.ProcessEnv): ResolvedSpawn | null {
  let text: string;
  try {
    text = readFileSync(shim, "utf8");
  } catch {
    return null;
  }
  const dir = dirname(shim);
  // Hermes' Windows installer normally publishes hermes.exe, but its
  // documented fallback is a Python .cmd launcher. Resolve that exact
  // generated form without cmd.exe, whose line limit can break the wrapper.
  if (basename(shim).toLowerCase() === "hermes.cmd") {
    const line = text.split(/\r?\n/).map((entry) => entry.trim()).find((entry) => entry.startsWith('"'));
    const match = line && /^"([^"\r\n]+[\\/]python\.exe)" -I -c "(import base64; exec\(base64\.b64decode\('[A-Za-z0-9+/=]+'\)\))" %\*$/i.exec(line);
    if (match && isFile(match[1]!)) return { command: match[1]!, args: ["-I", "-c", match[2]!] };
  }
  // npm's own npm.cmd / npx.cmd, installed beside node.exe, name their entry
  // in a variable next to a helper script that is not the CLI:
  // SET "NPX_CLI_JS=%~dp0\node_modules\npm\bin\npx-cli.js". The launcher's
  // switch to a globally upgraded npm is not followed; this node's npm runs.
  const npmEntry = /^SET "NP[MX]_CLI_JS=%~dp0\\([^"]+)"/im.exec(text);
  const targets = [...(npmEntry ? [npmEntry] : []), ...text.matchAll(/"%~?dp0%?\\?([^"]+)"/g)]
    .map((m) => join(dir, m[1]))
    .filter((p) => isFile(p) && basename(p).toLowerCase() !== "node.exe");
  const script = targets.find((p) => /\.[cm]?js$/i.test(p));
  if (script) {
    const node = nodeExe(dir, env);
    if (node) return { command: node, args: [script] };
  }
  const exe = targets.find((p) => extname(p).toLowerCase() === ".exe");
  return exe ? { command: exe, args: [] } : null;
}

/** `#!/usr/bin/env node` → `node <script>`. Only node: nothing else has a
 * meaningful Windows equivalent worth guessing at. */
function parseNodeShebang(file: string, env?: NodeJS.ProcessEnv): ResolvedSpawn | null {
  let head = "";
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(128);
    const n = readSync(fd, buf, 0, buf.length, 0);
    head = buf.subarray(0, n).toString("utf8").split("\n", 1)[0];
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        /* best-effort descriptor cleanup */
      }
    }
  }
  if (!/^#!.*\bnode(\.exe)?\b/.test(head)) return null;
  const node = nodeExe(dirname(file), env);
  return node ? { command: node, args: [file] } : null;
}

/**
 * How to actually spawn `cli` with `args` on this platform. Identity
 * everywhere but win32 — POSIX already resolves PATH and #! itself.
 */
/** Resolve a single command word (no tokenizer) — the platform spawn rules. */
function resolveWord(cli: string, args: string[], env?: NodeJS.ProcessEnv): ResolvedSpawn {
  if (process.platform !== "win32") return { command: cli, args };
  const file = whichWin(cli, env);
  // not found: hand back the name so spawn reports its own ENOENT
  if (!file) return { command: cli, args };
  const ext = extname(file).toLowerCase();
  if (ext === ".cmd" || ext === ".bat") {
    const direct = parseCmdShim(file, env);
    return direct ? { command: direct.command, args: [...direct.args, ...args] } : { command: file, args };
  }
  if (ext === ".exe" || ext === ".com") return { command: file, args };
  const viaNode = parseNodeShebang(file, env);
  return viaNode ? { command: viaNode.command, args: [...viaNode.args, ...args] } : { command: file, args };
}

export function resolveCliSpawn(cli: string, args: string[], env?: NodeJS.ProcessEnv): ResolvedSpawn {
  // An EXISTING FILE wins over the tokenizer: paths with spaces come from
  // our own candidate list unquoted ("/Applications/My Tools/claude"), and
  // splitting those would shred them. Only a bare word (no spaces) or an
  // explicitly-quoted/wrapper string reaches the split below.
  const trimmed = cli.trim();
  if (trimmed.includes(" ") && existsSync(trimmed)) return resolveWord(trimmed, args, env);
  // A `cli` value may carry fixed leading arguments — wrapper scripts like
  // `/usr/local/bin/ag claude agp` are one string in the Engines panel. ONE
  // tokenizer pass, then resolve the head directly (never re-tokenized: a
  // quoted token may itself contain spaces, so feeding it back through the
  // splitter would shred it). Fixed args go BEFORE invocation args — a
  // wrapper's subcommand must lead (`ag claude agp --help`), or the wrapper
  // swallows the flag itself.
  const split = splitCliString(cli);
  if (split.length > 1 || split[0] !== trimmed) {
    const [head, ...fixed] = split;
    // empty input → hand the raw string to spawn so IT reports the ENOENT
    if (!head) return { command: cli, args };
    return resolveWord(head, [...fixed, ...args], env);
  }
  return resolveWord(cli, args, env);
}
