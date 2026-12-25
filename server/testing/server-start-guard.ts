// No test starts a Hattera server, the CLI, the companion, the desktop app or
// a browser on a person's own computer (scripts/testing/may-start-servers.mjs
// says when it may, and what this guard is and is not for).
//
// It sits under node:child_process, not in the launchers: more than a hundred
// test files spawn the server themselves, so there is no launcher to guard,
// and a file's name does not say whether it starts one.
//
// How it reaches every import. It changes the one real child_process module
// instead of standing in front of it with vi.mock:
//   - every asynchronous start (spawn, exec, execFile, fork, their promisified
//     forms, cluster) ends in ChildProcess.prototype.spawn, so even a function
//     somebody took out of the module earlier passes through here;
//   - the synchronous three are replaced on the module object, and
//     syncBuiltinESMExports() carries that to `import { spawnSync }`.
// A test's own vi.mock("node:child_process") therefore cannot take the guard
// away: what importOriginal and importActual hand it is the guarded module.
//
// Known ways round it, all of them listed in docs/ci.md: a child that starts a
// server itself (only the launchers and scripts that carry the assertion are
// recognised), a worker thread, node-pty, a container, a server imported into
// the test's own process, and setting the variables on purpose.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";

import { assertMayStartServer, guardState, LAUNCHERS, mayStartServers, NOT_RUN_LOG } from "../../scripts/testing/may-start-servers.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");

export const SERVER = "a Hattera server";
export const CLI = "the Hattera CLI";
export const COMPANION = "the Hattera companion";
export const DESKTOP = "the desktop app (Electron)";
export const BROWSER = "a browser";
export const VERIFY_SCRIPT = "a verification script that starts a server or a browser";

type Env = Record<string, string | undefined>;
export interface Command { file: string; args?: readonly string[]; cwd?: string; env?: Env }

const NODE = /^(node|nodejs|bun|deno|tsx|ts-node)$/;
const SHELL = /^(sh|bash|zsh|dash|ksh|cmd|powershell|pwsh)$/;
/** Programs that run the command given in their arguments. */
const WRAPPER = /^(env|sudo|nohup|nice|time|timeout|setsid|stdbuf|caffeinate|xvfb-run|dbus-run-session|sandbox-exec|bwrap|npx|bunx|corepack|npm|pnpm|yarn|volta|mise|asdf|fnm|nvm|nodenv)$/;
const PACKAGE_MANAGER = /^(npm|pnpm|yarn)$/;
const OPENER = /^(open|xdg-open|start|explorer)$/;
const BROWSERS = /^(google[ -]chrome.*|chrome|chrome-headless-shell|headless_shell|chromium.*|microsoft-?\s?edge.*|msedge|firefox.*|brave.*|safari|webkit|agent-browser.*)$/;
const ELECTRON = /^(electron|hattera(-desktop)?)$/;
/** Node options that take their value as the next argument. */
const NODE_VALUE = new Set(["--import", "--require", "-r", "--loader", "--experimental-loader", "--env-file", "--conditions", "-C", "--input-type", "--title", "--stack-trace-limit"]);
const NODE_PRELOAD = new Set(["--import", "--require", "-r"]);
const NODE_CODE = new Set(["-e", "--eval", "-p", "--print", "-pe"]);

/** A preload under which a process cannot listen on any port or start another
 * server: the real entry, run only to see it turn down bad input, starts
 * nothing. `node --import <this>`, this very file and no other. */
export const CANNOT_SERVE = pathToFileURL(join(ROOT, "server/testing/cannot-serve.mjs")).href;

const plain = (path: string) => path.replaceAll("\\", "/");
const programName = (path: string) => basename(plain(path)).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "");

function real(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

function text(path: string): string {
  try { return readFileSync(path, "utf8"); } catch { return ""; }
}

/** The file a bare command name means, or the name itself. */
function onPath(file: string, env: Env): string {
  if (/[\\/]/.test(file)) return file;
  for (const folder of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    for (const suffix of process.platform === "win32" ? ["", ".exe", ".cmd"] : [""]) {
      const candidate = join(folder, file + suffix);
      if (folder && existsSync(candidate)) return candidate;
    }
  }
  return file;
}

/** A script a test wrote into its temporary folder under a real program's
 * name: a stand-in for the browser or the CLI, not the thing itself. */
function standIn(path: string): boolean {
  const file = real(path);
  return isAbsolute(file) && file.startsWith(real(tmpdir()) + sep) && (/\.(cmd|bat)$/i.test(file) || text(file).startsWith("#!"));
}

/** The launcher this code calls, and so what it starts. A child that would
 * only refuse itself is refused here: its test would wait for it in vain. */
const launcherStarts = (code: string): string | undefined => Object.entries(LAUNCHERS).find(([name]) => new RegExp(`\\b${name}\\(`).test(code))?.[1];

/** What running this JavaScript file starts. */
function moduleStarts(file: string, args: readonly string[], cwd: string): string | undefined {
  let path = file;
  if (path.startsWith("file:")) try { path = fileURLToPath(path); } catch { return undefined; }
  const absolute = real(resolve(cwd, path));
  const name = plain(absolute);
  if (/\/(dist-)?server\/(index|runtime)\.[cm]?[jt]s$/.test(name) || /\/(dist-)?server\/desktop-entry\.[cm]?js$/.test(name)) return SERVER;
  if (/\/(dist-)?server\/hattera\.[cm]?[jt]s$/.test(name)) return CLI;
  if (name.endsWith("/companion/src/index.ts") || /\/(dist-companion|companion)\/index\.[cm]?js$/.test(name)) return COMPANION;
  if (name.endsWith("/node_modules/electron/cli.js")) return DESKTOP;
  if (name.endsWith("/scripts/control-hattera.ts")) return args[0] === "launch" ? SERVER : args[0] === "ui" && args[1] === "launch" ? "a Hattera server and a browser" : undefined;
  // The npm package's bin is one import of the CLI.
  if (name.endsWith("/cli.js") && /dist-server\/hattera\.js/.test(text(absolute))) return CLI;
  // A script that refuses by itself says so in its own text; refusing it here
  // too turns a failed child into a counted refusal.
  if (/\/scripts\/.+\.[cm]?[jt]s$/.test(name)) {
    const script = text(absolute);
    return /^\s*(if \(.*\) )?assertMayStartServer\(["']/m.test(script) ? VERIFY_SCRIPT : launcherStarts(script);
  }
  return undefined;
}

/** What code passed as text starts: only an entry it names itself. */
function codeStarts(code: string): string | undefined {
  if (/(dist-)?server\/(index|runtime)\.[cm]?[jt]s|server\/desktop-entry\.m?js/.test(code)) return SERVER;
  if (/(dist-)?server\/hattera\.[cm]?[jt]s/.test(code)) return CLI;
  return launcherStarts(code);
}

function nodeStarts(args: readonly string[], cwd: string): string | undefined {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const [option, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (NODE_CODE.has(option)) return codeStarts(inline ?? args[index + 1] ?? "");
    if (arg === "run" && index === 0) continue; // bun run, deno run
    if (!arg.startsWith("-")) return moduleStarts(arg, args.slice(index + 1), cwd);
    if (NODE_VALUE.has(option)) {
      const value = inline ?? args[++index] ?? "";
      if (option === "--import" && value === CANNOT_SERVE) return undefined;
      const found = NODE_PRELOAD.has(option) && /[\\/]/.test(value) ? moduleStarts(value, [], cwd) : undefined;
      if (found) return found;
    }
  }
  return undefined;
}

/** The commands in a shell line, each split into words. Enough for the lines
 * tests write; it expands no variable and reads no script file. */
function shellCommands(line: string): string[][] {
  return line.split(/&&|\|\||[;|&\n()]/).map((part) =>
    [...part.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|((?:[^\s"'\\]|\\.)+)/g)].map((word) => word[1] ?? word[2] ?? word[3]!.replace(/\\(.)/g, process.platform === "win32" ? "\\$1" : "$1")))
    .map((words) => {
      const first = words.findIndex((word) => !/^[A-Za-z_]\w*=/.test(word) && word !== "exec");
      return first < 0 ? [] : words.slice(first);
    }).filter((words) => words.length);
}

function shellLine(args: readonly string[]): string | undefined {
  const flag = args.findIndex((arg) => /^-[a-z]*c$/i.test(arg) || /^\/c$/i.test(arg) || /^-command$/i.test(arg));
  if (flag < 0) return undefined;
  const line = args.slice(flag + 1).join(" ");
  // Node wraps the whole line in quotes for cmd.exe, and only there.
  return args[flag] === "/c" ? line.replace(/^"(.*)"$/s, "$1") : line;
}

/** What this command starts that a test may not, or undefined. Decided by
 * what is started, never by the test that starts it. */
export function recogniseStart({ file, args = [], cwd = process.cwd(), env = process.env }: Command, depth = 0): string | undefined {
  if (depth > 5 || !file) return undefined;
  const program = real(onPath(file, env));
  const names = [programName(program), programName(file)];
  const is = (pattern: RegExp) => names.some((name) => pattern.test(name));
  const again = (words: readonly string[]) => words.length ? recogniseStart({ file: words[0]!, args: words.slice(1), cwd, env }, depth + 1) : undefined;

  // A link to node under another name is node, and so is a version manager's
  // shim called node, whatever file it links to: judged by what it runs.
  if (is(NODE) || program === real(process.execPath)) return nodeStarts(args, cwd);
  if (is(ELECTRON) || /\/Hattera\.app\/Contents\/MacOS\//.test(plain(program))) {
    // Electron asked to be plain Node opens no window: judge its script.
    if (env.ELECTRON_RUN_AS_NODE) return nodeStarts(args, cwd);
    return standIn(program) ? undefined : names[1] === "hattera" ? CLI : DESKTOP;
  }
  if (is(/^(omb|openmausbot)$/)) return standIn(program) ? undefined : CLI;
  if (is(BROWSERS)) return standIn(program) ? undefined : BROWSER;
  if (is(OPENER) && !standIn(program) && args.some((arg) => /^https?:/i.test(arg) || BROWSERS.test(programName(arg)))) return BROWSER;
  if (is(SHELL)) {
    const line = shellLine(args);
    if (line === undefined) return undefined;
    for (const words of shellCommands(line)) {
      const found = again(words);
      if (found) return found;
    }
    return undefined;
  }
  if (is(WRAPPER)) {
    if (is(PACKAGE_MANAGER)) {
      const name = args.find((arg) => !arg.startsWith("-") && arg !== "run" && arg !== "exec");
      const script = name && args.includes("exec") === false ? packageScripts(cwd)[name] : undefined;
      if (script) return shellCommands(script).map(again).find(Boolean);
    }
    // The wrapped command starts at the first argument that is a program this
    // function knows; its own options come before it.
    for (let index = 0; index < args.length; index++) {
      const name = programName(args[index]!);
      if ([NODE, SHELL, WRAPPER, ELECTRON, BROWSERS, OPENER, /^(omb|openmausbot)$/].some((known) => known.test(name))) return again(args.slice(index));
    }
    return undefined;
  }
  // An executable script, started by its own path.
  return /[\\/]/.test(program) ? moduleStarts(program, args, cwd) : undefined;
}

function packageScripts(cwd: string): Record<string, string> {
  try { return JSON.parse(text(join(cwd, "package.json")) || text(join(ROOT, "package.json"))).scripts ?? {}; } catch { return {}; }
}

function refuse(command: Command): void {
  if (guardState().installed?.open) return;
  const what = recogniseStart(command);
  if (what) assertMayStartServer(what);
}

interface SpawnCall { file?: string; args?: string[]; cwd?: string | URL; envPairs?: string[] }

const cwdOf = (cwd: unknown): string => cwd instanceof URL ? fileURLToPath(cwd) : typeof cwd === "string" ? cwd : process.cwd();

/** Called first by the test setup (server/testing/setup.ts), before any test
 * module loads. The answer is read once, here. */
export function installServerStartGuard(testFile?: string, open = mayStartServers()): void {
  const state = guardState();
  const before = state.installed;
  state.installed = { open, testFile };
  // The note of `pnpm test` is the reporter's to write, not a test's child's.
  delete process.env[NOT_RUN_LOG];
  if (before) return; // a second test file in this process: already in place

  const module = createRequire(import.meta.url)("node:child_process") as typeof import("node:child_process");
  const processes = (module.ChildProcess as unknown as { prototype: { spawn(call: SpawnCall): unknown } }).prototype;
  const start = processes.spawn;
  processes.spawn = function (call) {
    refuse({
      file: call.file ?? "", args: call.args?.slice(1), cwd: cwdOf(call.cwd),
      env: call.envPairs && Object.fromEntries(call.envPairs.map((pair) => [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)])),
    });
    return start.call(this, call);
  };

  type Options = { cwd?: string | URL; env?: Env; shell?: boolean | string } | undefined;
  const { spawnSync, execFileSync, execSync } = module;
  const shell = ["sh", "-c"]; // only how the line is read here, not what runs it
  const check = (file: string, rest: unknown[]) => {
    const args = Array.isArray(rest[0]) ? rest[0].map(String) : [];
    const options = (Array.isArray(rest[0]) ? rest[1] : rest[0] ?? rest[1]) as Options;
    const place = { cwd: cwdOf(options?.cwd), env: options?.env };
    refuse(options?.shell ? { file: shell[0]!, args: [shell[1]!, [file, ...args].join(" ")], ...place } : { file, args, ...place });
  };
  Object.assign(module, {
    spawnSync(file: string, ...rest: unknown[]) { check(file, rest); return Reflect.apply(spawnSync, module, [file, ...rest]); },
    execFileSync(file: string, ...rest: unknown[]) { check(file, rest); return Reflect.apply(execFileSync, module, [file, ...rest]); },
    execSync(line: string, options?: Options) { refuse({ file: shell[0]!, args: [shell[1]!, line], cwd: cwdOf(options?.cwd), env: options?.env }); return Reflect.apply(execSync, module, [line, options]); },
  });
  syncBuiltinESMExports();
}
