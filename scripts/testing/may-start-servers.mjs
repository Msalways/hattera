// Whether this run may start a Hattera server, the CLI, the companion, the
// desktop app or a browser, and the one-line assertion that refuses it.
// docs/ci.md, "Tests and scripts that start a server".
//
// What it is for: ACCIDENTS. A test run that happened to include a file which
// starts a server, or a verify script typed by habit, started real servers on
// the owner's own computer three times. It is not a security boundary: anyone
// who sets the variables below on purpose gets their servers. That case is
// covered by the instructions people and agents work under, and by
// scripts/check-server-starts.mjs, which fails when any file here sets the
// switch.
//
// Closed by default, and opened by exactly two things:
//   - GitHub Actions: CI=true AND GITHUB_ACTIONS=true, which it sets itself;
//   - a person, for one command: HATTERA_ALLOW_TEST_SERVERS=1.
//
// Ask at the last moment before a start, after the input is checked: a test
// that only checks how bad input is refused starts nothing and must run.
//
// Do NOT move this into server/index.ts behind isTestCopy()
// (server/test-copy.ts). That is true for every server whose HOME is not the
// account's own, so a real install run with a custom HOME would refuse to
// start. The guard belongs to what starts a test copy, never to the server.
//
// Plain JavaScript with no imports: .ts, .mjs and Electron's .cjs scripts all
// load it.

/** The one switch a person may set. */
export const ALLOW_SERVERS = "HATTERA_ALLOW_TEST_SERVERS";
export const REFUSED_CODE = "HATTERA_SERVER_START_REFUSED";
/** Set by `pnpm test` (run-tests.mjs) for its steps: the file each of them
 * adds what it did not run to, for the one note at the very end. */
export const NOT_RUN_LOG = "HATTERA_NOT_RUN_LOG";

/** Functions that start one of these and carry the assertion themselves, and
 * what they start. */
export const LAUNCHERS = {
  launchVerificationServer: "a Hattera server",
  startSpineHarness: "a Hattera server",
  createCollaborationFixture: "a Hattera server",
  launchUi: "a Hattera server and a browser",
  launchTeamComputersPreview: "a Hattera server and a browser",
  launchCdpBrowser: "a browser",
  ensureUiBrowser: "a browser",
  verifyBrowserRecovery: "a browser",
};

/** @param {Record<string, string | undefined>} env */
export function mayStartServers(env = process.env) {
  return env[ALLOW_SERVERS] === "1" || (env.CI === "true" && env.GITHUB_ACTIONS === "true");
}

/** One line for the start of a run whose guard a person opened, so a switch
 * forgotten in a shell profile is seen; nothing on GitHub or when closed.
 * @param {Record<string, string | undefined>} env */
export function openNotice(env = process.env) {
  if (env[ALLOW_SERVERS] !== "1" || (env.CI === "true" && env.GITHUB_ACTIONS === "true")) return "";
  return `${ALLOW_SERVERS}=1 is set: this run may start Hattera servers, the desktop app and browsers on this computer. To close it: unset ${ALLOW_SERVERS}, and remove it from your shell profile if it is there.`;
}

const STATE = Symbol.for("hattera.serverStartGuard");

/** Shared by everything in one test process: the guard, the runner and the
 * test's own modules load this file separately. `installed` holds the answer
 * the run began with, so a test that changes CI for its own purposes neither
 * opens nor closes the guard.
 * @returns {{ installed?: { open: boolean, testFile?: string }, running: Set<object>, scope?: object, refusals: Array<{ what: string, during: object[] }> }} */
export function guardState() {
  return globalThis[STATE] ??= { running: new Set(), refusals: [] };
}

/** Add to the closing note of `pnpm test`; nothing outside it.
 * @param {object[]} entries */
export function recordNotRun(entries, env = process.env) {
  const log = env[NOT_RUN_LOG];
  if (!log) return false;
  process.getBuiltinModule("node:fs").appendFileSync(log, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  return true;
}

const scriptName = () => (process.argv[1] ?? "this script").split(/[\\/]/).slice(-2).join("/");

/** Refuse, unless this run may start servers. `what` completes "starts ...",
 * for example "a Hattera server".
 * @param {string} what */
export function assertMayStartServer(what) {
  const state = guardState();
  if (state.installed ? state.installed.open : mayStartServers()) return;
  // A step of `pnpm test` on a person's computer: it says so in one line, is
  // counted in the closing note, and does not break the chain. With CI set a
  // closed guard is a failure, here as everywhere.
  if (!state.installed && !process.env.CI && recordNotRun([{ what, step: scriptName() }])) {
    console.log(`${scriptName()} did not run: it starts ${what}.`);
    process.exit(0);
  }
  // The running tests, or else the suite whose hooks run or the file loading.
  const during = state.running.size ? [...state.running] : state.scope ? [state.scope] : [];
  state.refusals.push({ what, during });
  const who = during.map(taskName).filter(Boolean).join(", ") || state.installed?.testFile;
  const error = new Error(`Refused to start ${what}${who ? ` for the test "${who}"` : ""}. Tests and verification scripts start no server, desktop app or browser unless the run is allowed to. That opens by itself only on GitHub Actions; a person opens it for one command with ${ALLOW_SERVERS}=1. See docs/ci.md, "Tests and scripts that start a server".`);
  error.name = "ServerStartRefused";
  error.code = REFUSED_CODE;
  throw error;
}

/** For a `node --test` file, which has no guard under it: false when the test
 * may run, or the reason to skip it. With CI set a closed guard throws.
 * @param {string} what @param {string} file */
export function skipUnlessAllowed(what, file) {
  if (mayStartServers()) return false;
  if (process.env.CI) assertMayStartServer(what);
  recordNotRun([{ what, tests: 1, file }]);
  return `did not run: it starts ${what}`;
}

function taskName(task) {
  const names = [];
  for (let node = task; node; node = node.suite ?? (node.file !== node ? node.file : undefined)) if (node.name) names.unshift(node.name);
  return names.join(" > ");
}
