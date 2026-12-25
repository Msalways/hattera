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

/** @param {Record<string, string | undefined>} env */
export function mayStartServers(env = process.env) {
  return env[ALLOW_SERVERS] === "1" || (env.CI === "true" && env.GITHUB_ACTIONS === "true");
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

/** Refuse, unless this run may start servers. `what` completes "starts ...",
 * for example "a Hattera server".
 * @param {string} what */
export function assertMayStartServer(what) {
  const state = guardState();
  if (state.installed ? state.installed.open : mayStartServers()) return;
  // The running tests, or else the suite whose hooks run or the file loading.
  const during = state.running.size ? [...state.running] : state.scope ? [state.scope] : [];
  state.refusals.push({ what, during });
  const who = during.map(taskName).filter(Boolean).join(", ") || state.installed?.testFile;
  const error = new Error(`Refused to start ${what}${who ? ` for the test "${who}"` : ""}. Tests and verification scripts do not start servers, the desktop app or browsers on a person's own computer; they run on CI. See docs/ci.md, "Tests and scripts that start a server".`);
  error.name = "ServerStartRefused";
  error.code = REFUSED_CODE;
  throw error;
}

function taskName(task) {
  const names = [];
  for (let node = task; node; node = node.suite ?? (node.file !== node ? node.file : undefined)) if (node.name) names.unshift(node.name);
  return names.join(" > ");
}
