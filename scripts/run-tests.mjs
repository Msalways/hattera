// `pnpm test`: every local check in order, stopping at the first that fails.
//
// On a person's computer the steps leave out what starts a server, the
// desktop app or a browser (scripts/testing/may-start-servers.mjs). Each adds
// what it left out to one file, and the note about all of it is the last
// thing printed, after a failure too.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveCliSpawn } from "../server/env-path.ts";
import { NOT_RUN_LOG } from "./testing/may-start-servers.mjs";
import { notRunNote } from "./testing/not-run-note.mjs";

export const STEPS = [["exec", "vitest", "run"], ["broker:test"], ["test:electron"], ["test:packaged-server"]];

/** What to start, without a shell. pnpm is a .cmd on Windows, which only a
 * shell starts, so there it is the script that file runs. A .cmd that names
 * none (one that calls corepack) leaves the pnpm this run came from, which
 * pnpm names in npm_execpath. */
function programFor(command, args) {
  const program = resolveCliSpawn(command, args, process.env);
  const parent = process.env.npm_execpath ?? "";
  return /\.(?:cmd|bat)$/i.test(program.command) && command === "pnpm" && /[\\/]pnpm\.[cm]?js$/i.test(parent)
    ? { command: process.execPath, args: [parent, ...args] } : program;
}

/** Runs `pnpm <step>` for each step and answers the exit code. */
export function runTests({ steps = STEPS, command = "pnpm", print = (text) => process.stderr.write(text) } = {}) {
  const folder = mkdtempSync(join(tmpdir(), "omb-run-tests-"));
  const log = join(folder, "not-run.jsonl");
  let code = 0;
  try {
    for (const step of steps) {
      const program = programFor(command, step);
      const result = spawnSync(program.command, program.args, { stdio: "inherit", env: { ...process.env, [NOT_RUN_LOG]: log } });
      if (result.error) throw result.error;
      code = result.status ?? 1;
      if (code !== 0) {
        print(`\n"${[command, ...step].join(" ")}" failed, so the steps after it did not run.\n`);
        break;
      }
    }
    const entries = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    if (entries.length) print(`${notRunNote(entries)}\n`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
  return code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length > 2) {
    console.error("pnpm test runs everything and takes no arguments. For some files: pnpm exec vitest run <files>");
    process.exit(2);
  }
  process.exitCode = runTests();
}
