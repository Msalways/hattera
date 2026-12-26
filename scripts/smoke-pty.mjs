// CI smoke for the Terminal tab's staged pty module (scripts/prepare-pty.mjs).
// Run after `pnpm build:pty` on a CI runner, under Node and under Electron's
// Node (ELECTRON_RUN_AS_NODE=1), which runs the packaged server:
//
//   node scripts/smoke-pty.mjs
//   ELECTRON_RUN_AS_NODE=1 electron scripts/smoke-pty.mjs
//
// It copies this host's staged tree out of the repository, so nothing can
// resolve from the checkout's node_modules, loads node-pty from the copy
// the way server/terminal/pty.ts does, and runs one short command in a pty
// in a temporary folder with an empty environment. On macOS it also checks
// that the spawn-helper is executable and that both Mach-O files carry a
// valid signature. It starts a real process, so it is for CI runners only.
//
// The copy is loaded in a child process (same runtime: process.execPath, with
// ELECTRON_RUN_AS_NODE inherited) and removed by this one once the child has
// exited: Windows keeps a loaded native module's files locked until its
// process ends, so the process that loaded pty.node cannot delete the copy
// (EPERM on every Windows run).
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { releaseExitedPty } from "../shared/exited-pty.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const arch = process.platform === "win32" ? "x64" : process.arch;
const target = `${process.platform}-${arch}`;
const staged = join(root, "dist-native", "pty", target);
const runtime = process.versions.electron ? `Electron ${process.versions.electron}` : `Node ${process.versions.node}`;

const [childCopy, childWork] = process.argv.slice(2);
if (childCopy && childWork) {
  await smoke(childCopy, childWork);
} else {
  const copy = realpathSync(mkdtempSync(join(tmpdir(), "omb-pty-smoke-")));
  const work = realpathSync(mkdtempSync(join(tmpdir(), "omb-pty-work-")));
  try {
    cpSync(staged, copy, { recursive: true });
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), copy, work], { stdio: "inherit", env: process.env });
    if (child.error) throw child.error;
    if (child.status !== 0) throw new Error(`the pty smoke exited with ${child.status ?? child.signal}`);
  } finally {
    rmSync(copy, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  for (const folder of [copy, work]) if (existsSync(folder)) throw new Error(`${folder} was not removed`);
}

async function smoke(copy, work) {
  const require = createRequire(join(copy, "node_modules", "hattera-pty-anchor.js"));
  const resolved = realpathSync(require.resolve("node-pty"));
  if (!resolved.startsWith(copy + sep)) throw new Error(`node-pty resolved outside the staged copy: ${resolved}`);
  const pkg = dirname(dirname(resolved));

  if (process.platform === "darwin") {
    const native = join(pkg, "prebuilds", target);
    const helper = join(native, "spawn-helper");
    if ((statSync(helper).mode & 0o111) === 0) throw new Error(`${helper} is not executable`);
    for (const file of [join(native, "pty.node"), helper]) execFileSync("/usr/bin/codesign", ["--verify", "--strict", file], { stdio: "inherit" });
    console.log(`pty smoke: spawn-helper executable and both binaries signed (${target})`);
  }

  const pty = require("node-pty");
  const [file, args] = process.platform === "win32"
    ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), ["/d", "/c", "echo pty-ok %CD%"]]
    : ["/bin/sh", ["-c", "printf 'pty-ok %s\\n' \"$PWD\""]];
  // An empty environment, as far as the platform allows: the smoke proves the
  // module runs, not what a login shell reads.
  const env = process.platform === "win32" ? { SystemRoot: process.env.SystemRoot ?? "C:\\Windows" } : { PATH: "/usr/bin:/bin" };
  const child = pty.spawn(file, args, { name: "xterm-256color", cwd: work, env, cols: 120, rows: 30 });
  let output = "";
  child.onData((chunk) => { output += chunk; });
  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no exit within 20 s; output so far: ${JSON.stringify(output)}`)), 20_000);
    child.onExit(({ exitCode: code }) => { clearTimeout(timer); resolve(code); });
  });
  // As server/terminal/sessions.ts does. On Windows node-pty's reader thread
  // outlives the command and would keep this process running.
  if (!releaseExitedPty(child) && process.platform === "win32") throw new Error("node-pty's reader thread was not found, so an exited shell would leave it running");
  const plain = stripVTControlCharacters(output);
  if (exitCode !== 0) throw new Error(`the command exited with ${exitCode}: ${JSON.stringify(plain)}`);
  const line = /pty-ok (.+?)\r?\n/.exec(plain);
  if (!line) throw new Error(`no pty-ok line in ${JSON.stringify(plain)}`);
  const cwd = line[1].trim();
  const same = process.platform === "win32" ? cwd.toLowerCase() === work.toLowerCase() : cwd === work;
  if (!same) throw new Error(`the command ran in ${cwd}, not ${work}`);
  console.log(`pty smoke: ${runtime} loaded the staged node-pty (${target}) and ran a command in its folder`);
}
