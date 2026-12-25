// Which file the companion sidecar is forked from, and with which Node flags.
//
// Pure on purpose: companion.mjs imports Electron and so cannot be loaded by
// the test runner, and the packaged/built/source ladder below is exactly the
// kind of decision that breaks silently — dev worked because someone had run
// `pnpm build:companion` months ago, packaged worked because CI stages the
// resources, and the one machine with neither got a toggle that lied.
import path from "node:path";

/** Where to fork the sidecar from, or null when nothing runnable exists.
 *
 * Packaged, only the staged resource counts — a packaged app has no sources.
 * In dev the compiled output is preferred when someone has built it (it is
 * what ships, so running it catches packaging drift), and the TypeScript
 * source is the fallback, run the same way the `companion` script in
 * package.json runs it: Node's own type stripping, no build step required.
 * `execArgv` travels with the entry because the two are one decision — the
 * source entry without the flag is a SyntaxError at fork. */
export function resolveCompanionEntry({ isPackaged, resourcesPath, appPath, exists }) {
  const packaged = path.join(resourcesPath, "companion", "index.js");
  if (isPackaged) return exists(packaged) ? { entry: packaged, execArgv: [] } : null;
  const built = path.join(appPath, "dist-companion", "index.js");
  if (exists(built)) return { entry: built, execArgv: [] };
  const source = path.join(appPath, "companion", "src", "index.ts");
  if (exists(source)) return { entry: source, execArgv: ["--experimental-strip-types"] };
  return null;
}

/** All the companion process gets of the desktop app's environment, by exact
 * name: what a program needs to run at all, where its files are, how the
 * tailscale it asks reaches the network, and its own settings. The app's
 * environment is that of whatever launched it, with every token exported
 * there. A list of its own because Electron's main process cannot load
 * server/child-env.ts in the packaged app. */
export const COMPANION_NAMES = [
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TMPDIR",
  "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATHEXT", "USERPROFILE", "USERNAME", "USERDOMAIN", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "TEMP", "TMP", "PSModulePath",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "no_proxy", "all_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY", "NODE_USE_SYSTEM_CA",
  // An AppImage's own libraries, which its processes load.
  "LD_LIBRARY_PATH",
  "OMB_COMPANION_DIR", "OMB_COMPANION_NAME", "OMB_WEBHOOK_PORT",
];

/** @param {Record<string, string | undefined>} set What the app itself says.
 * @param {Record<string, string | undefined>} source */
export function companionEnvironment(set, source = process.env) {
  const env = {};
  for (const name of COMPANION_NAMES) if (source[name] !== undefined) env[name] = source[name];
  for (const [name, value] of Object.entries(set)) if (value !== undefined) env[name] = value;
  return env;
}
