// `pnpm test` on a person's computer: it goes on past what it may not start,
// and one note about all of it comes last. The steps here are stand-ins.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { STEPS } from "./run-tests.mjs";
import { notRunNote } from "./testing/not-run-note.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const url = (path) => JSON.stringify(pathToFileURL(join(root, path)).href);
const scratch = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

/** Runs these step scripts through runTests, as `node <file>` each. */
function run(scripts, env = {}) {
  const folder = mkdtempSync(join(tmpdir(), "omb-run-tests-test-"));
  scratch.push(folder);
  const steps = scripts.map((text, index) => {
    const file = join(folder, `step-${index}.mjs`);
    writeFileSync(file, text);
    return [file];
  });
  const main = join(folder, "main.mjs");
  writeFileSync(main, `import { runTests } from ${url("scripts/run-tests.mjs")};\nprocess.exitCode = runTests({ command: "node", steps: ${JSON.stringify(steps)} });\n`);
  const childEnv = { ...process.env, ...env };
  for (const name of ["CI", "GITHUB_ACTIONS", "HATTERA_ALLOW_TEST_SERVERS", "HATTERA_NOT_RUN_LOG"]) if (!(name in env)) delete childEnv[name];
  const result = spawnSync(process.execPath, [main], { encoding: "utf8", env: childEnv });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

const TESTS = `import { recordNotRun } from ${url("scripts/testing/may-start-servers.mjs")};
recordNotRun([{ what: "a Hattera server", tests: 4, file: "server/a.test.ts" }, { what: "a browser", tests: 1, file: "scripts/b.test.ts" }]);`;
const SMOKE = `import { assertMayStartServer } from ${url("scripts/testing/may-start-servers.mjs")};
assertMayStartServer("a Hattera server");
console.log("STARTED");`;

describe("pnpm test", () => {
  it("is the four steps it always was", () => {
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts.test).toBe("node scripts/run-tests.mjs");
    expect(STEPS.map((step) => step.join(" "))).toEqual(["exec vitest run", "broker:test", "test:electron", "test:packaged-server"]);
  });

  it("succeeds past a check it may not run, and ends with one note about everything", () => {
    const { code, stdout, stderr } = run([TESTS, SMOKE, 'console.error("a later step");']);
    expect(code).toBe(0);
    expect(stdout).toMatch(/step-1\.mjs did not run: it starts a Hattera server\./);
    expect(stdout).not.toContain("STARTED");
    expect(stderr).toContain("NOT EVERYTHING RAN: 5 tests in 2 files and 1 check did not run on this computer.");
    expect(stderr).toContain("4 tests in 1 file and 1 check: would start a Hattera server");
    expect(stderr.indexOf("NOT EVERYTHING RAN")).toBeGreaterThan(stderr.indexOf("a later step"));
  });

  it("stops at a real failure, keeps its exit code, and still prints the note last", () => {
    const { code, stdout, stderr } = run([TESTS, "process.exit(3);", 'console.log("NOT REACHED");']);
    expect(code).toBe(3);
    expect(stdout).not.toContain("NOT REACHED");
    expect(stderr.indexOf("NOT EVERYTHING RAN")).toBeGreaterThan(stderr.indexOf("the steps after it did not run"));
  });

  it("fails on a CI that may not start servers, and says what opens it", () => {
    const { code, stderr } = run([SMOKE], { CI: "true" });
    expect(code).not.toBe(0);
    expect(stderr).toContain("opens by itself only on GitHub Actions");
    expect(stderr).toContain("HATTERA_ALLOW_TEST_SERVERS=1");
  });

  it("says nothing when everything ran", () => {
    expect(run(["process.exit(0);"])).toEqual({ code: 0, stdout: "", stderr: "" });
    expect(notRunNote([])).toBe("");
  });
});

describe("pnpm on Windows", () => {
  /** runTests as on Windows, where the pnpm on PATH is this .cmd. */
  function runOnWindows(shim, env) {
    const folder = mkdtempSync(join(tmpdir(), "omb-run-tests-test-"));
    scratch.push(folder);
    const bin = join(folder, "with spaces");
    mkdirSync(bin);
    writeFileSync(join(bin, "pnpm.CMD"), shim);
    for (const [name, says] of [["entry.cjs", "shim"], ["pnpm.cjs", "parent"]]) writeFileSync(join(bin, name), `console.log("${says}", JSON.stringify(process.argv.slice(2)));`);
    const main = join(folder, "main.mjs");
    writeFileSync(main, `Object.defineProperty(process, "platform", { value: "win32" });
const { runTests } = await import(${url("scripts/run-tests.mjs")});
process.exitCode = runTests({ steps: [["exec", "a b & c"]] });\n`);
    const childEnv = { ...process.env, PATHEXT: ".EXE;.CMD", ...env(bin) };
    for (const name of Object.keys(childEnv)) if (/^path$/i.test(name)) delete childEnv[name];
    const result = spawnSync(process.execPath, [main], { encoding: "utf8", env: { ...childEnv, PATH: [bin, dirname(process.execPath)].join(delimiter) } });
    return { code: result.status, stdout: result.stdout.trim(), stderr: result.stderr };
  }

  it("is started without a shell, as the script its .cmd runs", () => {
    expect(runOnWindows('@"%~dp0\\entry.cjs" %*\r\n', () => ({ npm_execpath: "" }))).toEqual({ code: 0, stdout: 'shim ["exec","a b & c"]', stderr: "" });
  });

  it("is the one this run came from when its .cmd names no script", () => {
    expect(runOnWindows("@echo off\r\ncorepack pnpm %*\r\n", (bin) => ({ npm_execpath: join(bin, "pnpm.cjs") }))).toEqual({ code: 0, stdout: 'parent ["exec","a b & c"]', stderr: "" });
  });
});

describe("a script run on its own", () => {
  it("fails when it may not start anything, since nothing else was asked for", () => {
    const folder = mkdtempSync(join(tmpdir(), "omb-run-tests-test-"));
    scratch.push(folder);
    writeFileSync(join(folder, "smoke.mjs"), SMOKE);
    const env = { ...process.env };
    for (const name of ["CI", "GITHUB_ACTIONS", "HATTERA_ALLOW_TEST_SERVERS", "HATTERA_NOT_RUN_LOG"]) delete env[name];
    const result = spawnSync(process.execPath, [join(folder, "smoke.mjs")], { encoding: "utf8", env });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
  });
});
