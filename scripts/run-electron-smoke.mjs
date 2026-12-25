// Runs a smoke script inside Electron, after asking whether this computer may
// open Electron at all: once `electron <script>` is typed, Electron is already
// running and the script can only leave again.
//
//   node scripts/run-electron-smoke.mjs [--xvfb] [electron options] <script> [arguments]
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { assertMayStartServer } from "./testing/may-start-servers.mjs";

const xvfb = process.argv[2] === "--xvfb";
const args = process.argv.slice(xvfb ? 3 : 2);
if (!args.some((arg) => /\.[cm]js$/.test(arg))) {
  console.error("Usage: node scripts/run-electron-smoke.mjs [--xvfb] [electron options] <script> [arguments]");
  process.exit(2);
}
assertMayStartServer("the desktop app (Electron)");

const electron = createRequire(import.meta.url)("electron");
const [command, ...rest] = xvfb ? ["xvfb-run", "-a", electron, ...args] : [electron, ...args];
const result = spawnSync(command, rest, { stdio: "inherit" });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
