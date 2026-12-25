// No test and no verification script starts a Hattera server, the CLI, the
// companion, the desktop app or a browser on a person's computer by accident.
// The guard is server/testing/server-start-guard.ts and
// scripts/testing/may-start-servers.mjs; this keeps it whole.
//
//   node scripts/check-server-starts.mjs
//
// It fails when
//   1. a file names the switch that opens the guard, or pretends to be GitHub
//      Actions, which opens it too (docs are read by people and may name it);
//   2. a test file mocks node:child_process and also starts a server. The mock
//      is handed the guarded module, but a server behind a mock is a test
//      nobody can follow, and one spread the wrong way would hide the start;
//   3. a script, or a helper in a test folder, starts one of these itself and
//      does not carry the assertion itself: calling a launcher somewhere else
//      in the file is not asking;
//   4. a vitest config leaves out the test setup, the runner or the summary;
//   5. a test imports the server into its own process, where importing it is
//      starting it and no child process is there to refuse.
//
// It reads text, every file but prose and binaries. A start one import away it
// does not see; the guard under child_process does. Nor does it see a variable
// whose name is put together while running, or whether the assertion in a file
// comes before every start in it. docs/ci.md lists what is left.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { LAUNCHERS } from "./testing/may-start-servers.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

const SKIPPED = new Set(["node_modules", ".git", ".pgit", ".omb-scratch", "dist", "dist-server", "dist-companion", "dist-electron", "dist-native", "release", "output", "third_party", "vendor"]);
const CODE = /\.[cm]?[jt]sx?$/;
const TEST = /\.(?:test|node-test)\.[cm]?[jt]sx?$/;
/** Never opened: prose for people, and what holds no text. */
const NOT_READ = /\.(?:mdx?|png|jpe?g|gif|webp|avif|ico|icns|svg|woff2?|ttf|otf|mp[34]|m4a|wav|ogg|webm|mov|pdf|zip|t?gz|zst|br|wasm|node|exe|dll|dylib|so|car|glb|bin|db|sqlite)$/i;

/** The only files that may name the switch, and why. */
export const NAMES_THE_SWITCH = {
  "scripts/testing/may-start-servers.mjs": "reads it",
  "scripts/check-server-starts.mjs": "looks for it",
  "scripts/check-server-starts.test.mjs": "tests this check on made-up files",
  "scripts/run-tests.test.mjs": "takes it out of the environment of its stand-in steps",
  "server/testing/server-start-guard.test.ts": "opens the guard once, for a stub that only writes a line",
};

/** Tests that pretend to be GitHub Actions, and why that opens nothing. */
export const PRETENDS_GITHUB = {
  "scripts/testing/duration-sequencer.test.ts": "stubs the variable for the sequencer it calls in its own process; the guard read its answer before any test ran",
};

/** Text that shows a script starts something itself. */
const STARTS = [
  [/server\/(?:index|hattera|runtime)\.[jt]s["'`]|"server", "(?:index|hattera)\.ts"|dist-server\/(?:index|hattera)\.js["'`]|desktop-entry\.mjs["'`]/, "a Hattera server"],
  [/"companion", "src", "index\.ts"|companion\/src\/index\.ts["'`]|dist-companion\/index\.js["'`]/, "the companion"],
  [/utilityProcess\.fork\(|OMB_SMOKE_EXECUTABLE|(?:from|require\(|import\(|\)\()\s*["']electron["']/, "the desktop app (Electron)"],
  [/--remote-debugging-port|\bchromium\.launch\(|\bfirefox\.launch\(/, "a browser"],
];

/** Scripts that match a pattern above and start nothing, and why. */
export const NOT_STARTING = {
  "scripts/bundle-server.mjs": "builds dist-server",
  "scripts/build-npm-package.mjs": "packs dist-server",
  "scripts/check-hattera-brand.mjs": "reads the CLI's source",
  "scripts/check-child-env.mjs": "reads source to see how child processes are started; it names the server's files and starts nothing",
  "scripts/check-electron.mjs": "syntax-checks files with Electron as plain Node, which opens no window",
  "scripts/ci-scope.mjs": "picks the tests a change touches",
  "scripts/patch-appimage-updater.mjs": "edits the text of the vendored updater",
  "electron/server-child-launch.node-test.mjs": "runs the desktop bootstrap over a stub it writes in the server's place",
  "deploy/render/start.mjs": "starts the real server on a hosted machine",
  "electron/fixtures/browser-closed-shadow.cjs": "a page to run inside Electron; it starts nothing itself, and nothing in the repository runs it",
  "electron/fixtures/updater-handoff.cjs": "the page electron/updater-handoff.electron.test.mjs opens, whose spawn the guard refuses",
  "scripts/verify-linux-package.mjs": "checks that the package's files exist",
  "scripts/testing/collaboration-container-start.mjs": "runs inside the container that verify-collaboration-containers.ts starts, which carries the assertion",
  "scripts/testing/approval-preview-preload.cjs": "the preload of a window smoke-approval-modes.cjs opens, which carries the assertion",
  "scripts/testing/approval-ui-smoke.cjs": "a step of smoke-approval-modes.cjs, which carries the assertion",
  "scripts/testing/model-switch-ui-smoke.cjs": "a step of smoke-approval-modes.cjs, which carries the assertion",
  "scripts/testing/sidebar-attention-ui-smoke.cjs": "a step of smoke-approval-modes.cjs, which carries the assertion",
  "scripts/testing/skill-approval-ui-smoke.cjs": "a step of smoke-approval-modes.cjs, which carries the assertion",
};

const GUARD_CONFIG = ["server/testing/setup.ts", "scripts/testing/ci-retry-runner.ts", "serverStartRefusals()", "ignoreRefusals"];
/** Vitest configs that run no Hattera test, and why. */
export const OTHER_CONFIGS = {
  "cloudflare/composio-broker/vitest.config.ts": "a Cloudflare worker's tests, inside the workers runtime",
  "cloudflare/control-plane/vitest.config.ts": "a Cloudflare worker's tests, inside the workers runtime",
};

function walk(base, dir = "") {
  return readdirSync(join(base, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return SKIPPED.has(entry.name) ? [] : walk(base, path);
    return entry.isFile() && !NOT_READ.test(path) ? [path] : [];
  });
}

/** Code without its comments, so prose about a server is not a start. */
function withoutComments(path, text) {
  if (!/\/[/*]/.test(text)) return text;
  const kind = path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, kind);
  const comments = new Map();
  const visit = (node) => {
    for (const range of [...ts.getLeadingCommentRanges(text, node.pos) ?? [], ...ts.getTrailingCommentRanges(text, node.end) ?? []]) comments.set(range.pos, range.end);
    ts.forEachChild(node, visit);
  };
  visit(source);
  let out = text;
  for (const [from, to] of comments) out = out.slice(0, from) + out.slice(from, to).replace(/[^\n]/g, " ") + out.slice(to);
  return out;
}

/** Where a test file mocks child_process: a real call, not one written inside
 * a string that a test writes to disk. */
function childProcessMock(path, text) {
  if (!/[mM]ock\(\s*(?:import\(\s*)?["'](?:node:)?child_process/.test(text)) return undefined;
  let at;
  const visit = (node) => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ["mock", "doMock"].includes(node.expression.name.text)) {
      const [first] = node.arguments;
      const name = first && ts.isCallExpression(first) ? first.arguments[0] : first; // vi.mock(import("..."))
      if (name && ts.isStringLiteralLike(name) && /^(?:node:)?child_process$/.test(name.text)) at ??= node.getStart(source);
    }
    ts.forEachChild(node, visit);
  };
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  visit(source);
  return at;
}

const lineOf = (text, index) => text.slice(0, index).split("\n").length;
const calls = (code, names) => names.find((name) => new RegExp(`\\b${name}\\(`).test(code));
const VALUE_IMPORT = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^"';]*?\sfrom\s*)?["'](\.[^"']+)["']|\bimport\(\s*["'](\.[^"']+)["']\s*\)/g;

export function checkServerStarts(base) {
  const messages = [];
  const files = walk(base);
  const read = (path) => readFileSync(join(base, path), "utf8");
  const code = new Map();
  const codeOf = (path) => {
    if (!code.has(path)) code.set(path, withoutComments(path, read(path)));
    return code.get(path);
  };

  for (const path of files) {
    const text = read(path);
    if (!(path in NAMES_THE_SWITCH)) {
      const named = /HATTERA_ALLOW_TEST_SERVERS|\bALLOW_SERVERS\b/.exec(text);
      if (named && path !== "scripts/testing/may-start-servers.d.mts") messages.push(`${path}:${lineOf(text, named.index)}: names the switch that opens the server-start guard. Only a person sets it, for one command they type; no file does.`);
      const pretends = /GITHUB_ACTIONS["'`\]]*\s*(?:=(?!=)|:|,)\s*["'`]?(?:true|1)\b/.exec(text);
      if (pretends && !(path in PRETENDS_GITHUB)) messages.push(`${path}:${lineOf(text, pretends.index)}: sets GITHUB_ACTIONS, which opens the server-start guard. Only GitHub sets it.`);
    }

    if (!CODE.test(path)) continue;
    if (TEST.test(path)) {
      const mock = childProcessMock(path, text);
      const start = mock !== undefined && (calls(codeOf(path), [...Object.keys(LAUNCHERS), "launchLocalWeb"]) ?? /["'`/](?:index|hattera|control-hattera)\.ts["'`]/.exec(codeOf(path))?.[0]);
      if (start) messages.push(`${path}:${lineOf(text, mock)}: mocks child_process and starts a server (${start}). Give the server what the test needs through its environment or a prelude (server/testing/obstruct-attachments.mjs), and leave child_process alone.`);
    }

    // Test helpers live in the first folders; server/, electron/ and
    // companion/ outside them are the product, which starts itself.
    const script = (/^(?:scripts|evals|server\/testing|companion\/test|electron\/fixtures|deploy)\//.test(path) && !TEST.test(path)) || /\.node-test\.[cm]?js$/.test(path);
    if (script) {
      const starts = STARTS.find(([pattern]) => pattern.test(codeOf(path)));
      if (path in NOT_STARTING) {
        if (!starts) messages.push(`${path}: is listed in NOT_STARTING but names nothing that starts. Remove the entry.`);
      } else if (starts && !calls(codeOf(path), ["assertMayStartServer", "skipUnlessAllowed"])) {
        messages.push(`${path}: starts ${starts[1]} without asking. Add assertMayStartServer("${starts[1]}") from scripts/testing/may-start-servers.mjs before anything runs, or list it in NOT_STARTING with the reason it starts nothing.`);
      }
    }

    const config = /(?:^|[/.-])config\.[cm]?[jt]s$/.test(path) && /["']vitest\/config["']|vitest-pool-workers|\btest\s*:\s*\{|\bsetupFiles\b/.test(codeOf(path));
    if (config && !(path in OTHER_CONFIGS)) {
      const missing = GUARD_CONFIG.filter((part) => !codeOf(path).includes(part));
      if (missing.length) messages.push(`${path}: a vitest config without ${missing.join(", ")}. Its tests could start servers unrefused or uncounted.`);
    }
  }

  if (existsSync(join(base, "server/testing/setup.ts")) && !calls(codeOf("server/testing/setup.ts"), ["installServerStartGuard"])) {
    messages.push("server/testing/setup.ts: does not install the server-start guard.");
  }
  for (const [list, name] of [[NAMES_THE_SWITCH, "NAMES_THE_SWITCH"], [PRETENDS_GITHUB, "PRETENDS_GITHUB"], [NOT_STARTING, "NOT_STARTING"], [OTHER_CONFIGS, "OTHER_CONFIGS"]]) {
    if (base === root) for (const path of Object.keys(list)) if (!existsSync(join(base, path))) messages.push(`${path}: listed in ${name} but does not exist. Remove the entry.`);
  }

  // 5: the first test found on each way in, by following imports.
  const known = new Set(files);
  const importsOf = new Map();
  const imports = (path) => {
    if (!importsOf.has(path)) importsOf.set(path, [...read(path).matchAll(VALUE_IMPORT)].map((match) => posix.join(posix.dirname(path), match[1] ?? match[2])).filter((target) => known.has(target)));
    return importsOf.get(path);
  };
  const SERVERS = new Set(["server/index.ts", "server/runtime.ts"]);
  for (const test of files.filter((path) => TEST.test(path))) {
    const from = new Map([[test, undefined]]);
    for (const path of from.keys()) {
      if (SERVERS.has(path)) {
        const way = [];
        for (let step = path; step; step = from.get(step)) way.unshift(step);
        messages.push(`${test}: imports the server into the test's own process (${way.join(" > ")}). Importing it starts it. Move what the test needs out of ${path}.`);
        break;
      }
      for (const next of imports(path)) if (!from.has(next)) from.set(next, path);
    }
  }
  return { ok: messages.length === 0, messages, files: files.length };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkServerStarts(root);
  if (!result.ok) {
    for (const message of result.messages) console.error(message);
    process.exit(1);
  }
  console.log(`No file opens the server-start guard and no script goes round it (${result.files} files read).`);
}
