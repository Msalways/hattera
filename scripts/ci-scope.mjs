import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function selectCiScope(files) {
  let runtime = false;
  if (!Array.isArray(files) || files.length === 0) return { runtime: true };
  for (const file of files) {
    if (typeof file !== "string" || file.split("/").some((part) => !part || part === "." || part === "..")) {
      return { runtime: true };
    }
    if (/^(?:[^/]+\.md|docs\/.+\.md|\.github\/FUNDING\.yml)$/.test(file)) continue;
    runtime = true;
  }
  return { runtime };
}

/** True when two package.json texts differ only in the top-level "version"
 * (the release bump, prepare-release.yml). Anything else that changed, a
 * reordered key included, or text that is not a JSON object, is false. */
export function versionOnlyPackageJson(before, after) {
  let a, b;
  try {
    a = JSON.parse(before);
    b = JSON.parse(after);
  } catch {
    return false;
  }
  const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  if (!isObject(a) || !isObject(b)) return false;
  if (typeof a.version !== "string" || typeof b.version !== "string" || a.version === b.version) return false;
  const { version: _before, ...restBefore } = a;
  const { version: _after, ...restAfter } = b;
  return JSON.stringify(restBefore) === JSON.stringify(restAfter);
}

/** A push's own diff (before..after) needs no runtime jobs when it is docs
 * only or only bumps package.json's version. `show(rev, path)` reads a file. */
export function selectPushScope(files, show) {
  const scope = selectCiScope(files);
  if (scope.runtime && files.length === 1 && files[0] === "package.json") {
    try {
      if (versionOnlyPackageJson(show("before", "package.json"), show("after", "package.json"))) return { runtime: false };
    } catch { /* unreadable: run everything */ }
  }
  return scope;
}

// ── Stacked PRs: only the tests related to the change ────────────────────
// A PR whose base is another PR's branch runs `vitest related` over its own
// changed paths instead of the whole suite (docs/ci.md, "Stacked PRs"). The
// full suite still runs before anything reaches main: on the PR into main,
// in the merge queue, on main itself, and on a manual run.

// Paths that change how tests run, or what every test imports, so a change
// to any of them runs the full suite even on a stacked PR.
const FULL_SUITE_PATHS = [
  /(?:^|\/)package\.json$/,
  /^(?:pnpm-lock\.yaml|pnpm-workspace\.yaml|\.npmrc|\.nvmrc|\.node-version)$/,
  /(?:^|\/)(?:vite|vitest)\.(?:config|workspace)\.[^/]+$/,
  /(?:^|\/)tsconfig[^/]*\.json$/,
  // test setup, fixtures, fakes, the shard sequencer and the retry runner
  /(?:^|\/)testing\//,
  /^\.github\//,
  /^scripts\/ci-scope\.mjs$/,
];
// What the import graph can follow: JS/TS modules, and the locale catalogs
// the renderer imports. Anything else a test may read from disk unseen.
const GRAPH_MODULE = /\.[cm]?[jt]sx?$/;
const IMPORTED_DATA = /^src\/locales\/[^/]+\.json$/;
const DOCS = /^(?:[^/]+\.md|docs\/.+\.md|\.github\/FUNDING\.yml)$/;
const TEST_FILE = /\.test\.[cm]?[jt]sx?$/;
// The spawned harness server's code. Many e2e files start it as a child
// process (`node server/index.ts`), which vitest's import graph cannot see.
const SERVER_ROOTS = ["server/index.ts", "enterprise/server/index.ts"];
const SERVER_TREE = /^(?:server|shared|enterprise)\//;
const SPAWNS_SERVER = "server/index\\.ts|[\"'`]index\\.ts[\"'`]";
// Windows caps one environment variable, and a command line, at 32,767
// characters; a longer list runs the full suite instead.
const RELATED_MAX_CHARS = 24_000;

/** Every repo file the harness server reaches through relative imports from
 * its entry points. The server runs under node's type stripping, so each of
 * those imports names its file. A dynamically computed path is not followed,
 * which is why any change under server/, shared/ or enterprise/ counts too. */
export function serverClosure(read, roots = SERVER_ROOTS) {
  const SPEC = /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']|\brequire\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g;
  const seen = new Set();
  const stack = [...roots];
  while (stack.length) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    const text = read(file);
    if (text === undefined) continue;
    seen.add(file);
    for (const match of text.matchAll(SPEC)) {
      const target = posix.normalize(posix.join(posix.dirname(file), match[1] ?? match[2]));
      if (!target.startsWith("../")) stack.push(target);
    }
  }
  return seen;
}

/** A newline, tab or other control character in a path. */
const hasControlCharacter = (text) => [...text].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);

/** Which vitest files a pull request runs. `full` unless the PR is stacked
 * (its base is not main) and every changed path is one the import graph can
 * follow; then `changed`, with the paths for `vitest related`. Tests that
 * spawn the harness server are added when the change reaches the server.
 *
 * - `stacked`: the PR's base is another branch, not main.
 * - `exists(path)`: the path is in the checked-out PR.
 * - `serverFiles()`: the set `serverClosure` returns.
 * - `spawners()`: test files and test helpers that start the server. */
export function selectVitestScope(files, { stacked, exists, serverFiles, spawners }) {
  const full = (reason) => ({ scope: "full", related: [], reason });
  if (!stacked) return full("the pull request targets main");
  if (!Array.isArray(files) || files.length === 0) return full("no changed paths");
  const related = [];
  for (const file of files) {
    if (typeof file !== "string" || !file || file.startsWith("-") || hasControlCharacter(file)
      || file.split("/").some((part) => !part || part === "." || part === "..")) {
      return full(`unexpected path ${JSON.stringify(file)}`);
    }
    if (DOCS.test(file)) continue;
    if (FULL_SUITE_PATHS.some((pattern) => pattern.test(file))) return full(`${file} changes how every test runs`);
    if (!GRAPH_MODULE.test(file) && !IMPORTED_DATA.test(file)) return full(`${file} is not a module the import graph can follow`);
    if (!exists(file)) return full(`${file} was deleted or renamed, so nothing imports it any more`);
    related.push(file);
  }
  if (related.length === 0) return full("no changed module");
  const server = serverFiles();
  if (related.some((file) => !TEST_FILE.test(file) && (SERVER_TREE.test(file) || server.has(file)))) {
    related.push(...spawners().filter((file) => !SERVER_ROOTS.includes(file)));
  }
  const unique = [...new Set(related)].sort();
  if (JSON.stringify(unique).length > RELATED_MAX_CHARS) return full(`${unique.length} related paths are too many to pass to vitest`);
  return { scope: "changed", related: unique, reason: "a stacked pull request" };
}

// macOS runners are the scarce ones (five at a time for the whole account),
// and only a couple of test blocks are macOS-only, so a PR runs the suite on
// Linux and Windows. Main pushes, merge groups and manual runs add macOS.
// The macOS jobs (CI's macOS smokes, the end-to-end workflow's macOS leg) run
// on every PR into main but not on a stacked PR: with seventy-odd stacked PRs
// open, each asking for two macOS jobs, the queue ran four hours deep and
// GitHub gave up on queued jobs ("not acquired by Runner ... after multiple
// attempts"), so every PR's CI ended red with no macOS log at all. A stacked
// change still meets macOS on its way to main: on the PR into main (a
// retargeted PR gets a full run, ci-retarget.yml), the merge queue and main.
const ALL_OS = ["macos-latest", "ubuntu-latest", "windows-latest"];
const PR_OS = ["ubuntu-latest", "windows-latest"];
const SHA = /^[a-f\d]{40}(?:[a-f\d]{24})?$/i;

const git = (args) => execFileSync("git", args, { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] });

function changedFiles(range) {
  // Disabling rename detection retains both old and new paths, including deletions.
  const diff = git(["diff", "--name-only", "--no-renames", "-z", range, "--"]);
  if (!diff || !diff.endsWith("\0")) throw new Error("Empty or invalid changed-path output");
  return diff.slice(0, -1).split("\0");
}

/** Did the commit before this push get a green CI run of its own? Main keeps
 * one run going and one waiting, and a push replaces the waiting run: if the
 * previous commit's run was replaced, its changes were never tested, so this
 * push must run everything even when its own diff is docs or a version. */
async function previousCommitGreen(sha) {
  const { GH_TOKEN, GITHUB_REPOSITORY, GITHUB_API_URL = "https://api.github.com" } = process.env;
  if (!GH_TOKEN || !GITHUB_REPOSITORY) throw new Error("GH_TOKEN and GITHUB_REPOSITORY are needed to read the previous commit's CI");
  const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/workflows/ci.yml/runs?head_sha=${sha}&per_page=100`, {
    headers: { authorization: `Bearer ${GH_TOKEN}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} reading CI runs`);
  const { workflow_runs: runs } = await response.json();
  return runs.some((run) => ["push", "merge_group", "workflow_dispatch"].includes(run.event)
    && run.status === "completed" && run.conclusion === "success");
}

/** The spawner list and server closure for `selectVitestScope`, read from
 * the checked-out tree. */
function repoReaders() {
  const read = (file) => {
    try {
      return statSync(file).isFile() ? readFileSync(file, "utf8") : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    exists: (file) => existsSync(file),
    serverFiles: () => serverClosure(read),
    spawners: () => {
      // git grep exits 1 when nothing matches
      try {
        const out = git(["grep", "-lzE", SPAWNS_SERVER, "--", "*.test.*", "**/testing/**"]);
        return out.split("\0").filter(Boolean);
      } catch (error) {
        if (error.status === 1) return [];
        throw error;
      }
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let scope = { runtime: true };
  let vitestOs = ALL_OS;
  let vitest = { scope: "full", related: [], reason: `a ${process.env.GITHUB_EVENT_NAME || "local"} run` };
  let macos = true;
  if (process.env.GITHUB_EVENT_NAME === "pull_request") {
    try {
      const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
      const pr = payload.pull_request;
      const base = pr?.base?.sha;
      const head = pr?.head?.sha;
      if (![base, head].every((sha) => typeof sha === "string" && SHA.test(sha))) {
        throw new Error("Missing or invalid pull request commit SHAs");
      }
      const files = changedFiles(`${base}...${head}`);
      scope = selectCiScope(files);
      vitestOs = PR_OS;
      // A PR into main always runs the full suite; one stacked on another
      // PR's branch may run only the tests related to its own change.
      const baseRef = pr.base.ref;
      const mainBranch = payload.repository?.default_branch || "main";
      const stacked = typeof baseRef === "string" && baseRef !== "main" && baseRef !== mainBranch;
      macos = !stacked;
      try {
        vitest = selectVitestScope(files, { stacked, ...repoReaders() });
      } catch (error) {
        vitest = { scope: "full", related: [], reason: `related tests could not be selected: ${error.message}` };
      }
    } catch (error) {
      console.warn(`CI scope: using all checks because the pull request diff is unavailable: ${error.message}`);
    }
  } else if (process.env.GITHUB_EVENT_NAME === "push") {
    // A push to main is scoped by its own commits (before..after): a docs-only
    // merge or the release's version bump skips the runtime jobs. The release
    // gate never counts such a run as tested (scripts/release-ci.mjs).
    try {
      const { before, after } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
      if (![before, after].every((sha) => typeof sha === "string" && SHA.test(sha)) || /^0+$/.test(before)) {
        throw new Error("Missing or invalid push commit SHAs");
      }
      const revs = { before, after };
      const selected = selectPushScope(changedFiles(`${before}..${after}`), (rev, path) => git(["show", `${revs[rev]}:${path}`]));
      if (!selected.runtime && !(await previousCommitGreen(before))) {
        console.warn(`CI scope: using all checks because ${before} has no green CI run of its own`);
      } else {
        scope = selected;
      }
    } catch (error) {
      console.warn(`CI scope: using all checks because the push diff is unavailable: ${error.message}`);
    }
  }
  if (!macos) console.log("CI scope: no macOS jobs on a stacked pull request; the PR into main, the merge queue and main run them");
  if (vitest.scope === "changed") {
    console.log(`CI scope: vitest runs only the tests related to ${vitest.related.length} path(s), for ${vitest.reason}:`);
    for (const file of vitest.related) console.log(`  ${file}`);
  } else {
    console.log(`CI scope: vitest runs the full suite (${vitest.reason})`);
  }
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `runtime=${scope.runtime}\nvitest_os=${JSON.stringify(vitestOs)}\n`
    + `vitest_scope=${vitest.scope}\nvitest_related=${JSON.stringify(vitest.related)}\nmacos=${macos}\n`,
  );
}
