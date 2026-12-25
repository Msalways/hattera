import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { EXCEPTIONS, checkChildEnv, childStarts } from "./check-child-env.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixtures = [];
afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** What is wrong with each start in a file made of these lines. */
const problems = (text, file = "server/thing.ts") => childStarts(file, text).map((start) => start.problem);
const FROM = 'import { execFile, spawn, spawnSync, fork, exec } from "node:child_process";\nimport { childEnv, DIRECT } from "./child-env.ts";\n';

// server/workspaces/git-kind.ts at 7263cd17, lines 49, 58 and 1191 to 1199,
// as they were: a project's setup command got every key the owner had saved.
const ORIGINAL = `import { execFile } from "node:child_process";
import { identityEnv } from "./git.ts";
  function runSetup(located: Located, command: string[], identity: GitIdentity): Promise<string | null> {
    const { path, component } = located;
    if (component.sandbox.on) return deps.sandboxedSetup?.({ path, command, component, identity, timeoutMs: SETUP_TIMEOUT_MS, ignoredFolders: () => ignoredFolders(located) }) ?? Promise.resolve("the setup runs in a sandbox only, and Hattera started without one");
    const env = identityEnv(identity);
    return new Promise((done) => {
      execFile(command[0]!, command.slice(1), { cwd: path, env, windowsHide: true, encoding: "utf8", timeout: SETUP_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
        (error, _stdout, stderr) => done(error ? \`setup \${command.join(" ")} failed: \${(stderr || error.message).trim().slice(-400)}\` : null));
    });
  }
`;

describe("the setup command this check was made for", () => {
  it("fails on the original lines", () => {
    expect(childStarts("server/workspaces/git-kind.ts", ORIGINAL)).toEqual([
      { file: "server/workspaces/git-kind.ts", line: 8, in: "runSetup", call: "execFile", problem: "identityEnv() is called without the environment it adds to" },
    ]);
  });

  it("fails on them with the whole environment, or a copy with names taken out, given by hand", () => {
    expect(problems(ORIGINAL.replace("identityEnv(identity)", "identityEnv(identity, process.env)"), "server/workspaces/git-kind.ts")).toEqual(["it is all of process.env"]);
    expect(problems(ORIGINAL.replace("const env = identityEnv(identity);", "const env = { ...process.env }; delete env.XAI_API_KEY;"), "server/workspaces/git-kind.ts")).toEqual(["it is all of process.env"]);
  });

  it("passes them with childEnv as the base", () => {
    const fixed = `import { childEnv } from "../child-env.ts";\n${ORIGINAL.replace("identityEnv(identity)", "identityEnv(identity, childEnv())")}`;
    expect(problems(fixed, "server/workspaces/git-kind.ts")).toEqual([null]);
  });
});

describe("a start that fails", () => {
  it.each([
    ["no env option", "spawn('tar', ['x'], { stdio: 'ignore' });", /has no env/],
    ["no options at all", "spawn('tar', ['x']);", /has no env/],
    ["a callback where the options would be", "execFile('ps', ['-A'], (error, out) => out);", /has no env/],
    ["a shell command", "exec('ls', { cwd: '/' });", /has no env/],
    ["process.env", "spawn('tar', [], { env: process.env });", /all of process\.env/],
    ["a copy with a PATH", "spawn('tar', [], { env: { ...process.env, PATH: '/bin' } });", /all of process\.env/],
    ["process.env behind ??", "export function run(options) { spawn('tar', [], { env: options.env ?? process.env }); }", /comes from elsewhere/],
    ["a default parameter", "export function run(env = process.env) { spawn('tar', [], { env }); }", /the default of env: it is all/],
    ["a default parameter of a helper", "function build(base = process.env) { return { ...base }; }\nspawn('tar', [], { env: build() });", /the default of base: it is all/],
    ["a helper that returns it", "const build = () => { return process.env; };\nspawn('tar', [], { env: build() });", /all of process\.env/],
    ["a helper in another file", "spawn('tar', [], { env: strippedEnv() });", /strippedEnv\(\), which is no approved function/],
    ["a caller's value", "export function run(env) { spawn('tar', [], { env }); }", /comes from the caller \(env\)/],
    ["a caller in this file that gives it", "function run(env) { spawn('tar', [], { env }); }\nrun(childEnv());\nrun(process.env);", /all of process\.env/],
    ["a caller's object that holds it", "function run(folder) { spawn('tar', [], { env: folder.env }); }\nrun({ env: childEnv() });\nrun({ env: { ...process.env } });", /all of process\.env/],
    ["a caller's object that is not followed", "function run(folder) { spawn('tar', [], { env: folder.env }); }\nrun({ env: childEnv() });\nrun(elsewhere);", /it comes from elsewhere|options come|no env/],
    ["the whole of it filtered", "spawn('tar', [], { env: Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.endsWith('KEY'))) });", /copy of process\.env/],
    ["the whole of it copied name by name", "const env = {};\nfor (const [name, value] of Object.entries(process.env)) env[name] = value;\nspawn('tar', [], { env });", /filled in with names/],
    ["what is left of it", "const { OMB_TOKEN, ...rest } = process.env;\nspawn('tar', [], { env: { ...rest } });", /copy of process\.env/],
    ["the whole of it copied in afterwards", "const env = childEnv();\nObject.assign(env, process.env);\nspawn('tar', [], { env });", /copied into it/],
    ["the whole of it given to childEnv to set", "spawn('tar', [], { env: childEnv({ set: process.env }) });", /given all of process\.env to set/],
    ["the same through a name", "const all = { ...process.env };\nspawn('tar', [], { env: childEnv({ set: { ...all, PATH: '/bin' } }) });", /given all of process\.env to set/],
    ["an env that may be left out", "spawn('tar', [], { env: wide ? undefined : childEnv() });", /can be left out/],
    ["options from elsewhere", "export function run(options) { spawn('tar', [], { ...options, detached: true }); }", /options come from elsewhere/],
  ])("%s", (_what, body, problem) => {
    expect(problems(FROM + body)).toEqual([expect.stringMatching(problem)]);
  });

  it("is seen under every name the start function has", () => {
    const has = expect.stringMatching(/has no env/);
    expect(problems('import * as cp from "child_process";\ncp.spawn("a", []); cp.exec("b");')).toEqual([has, has]);
    expect(problems('import { spawn as start } from "node:child_process";\nstart("a", []);')).toEqual([has]);
    expect(problems('import { promisify } from "node:util";\nimport { execFile } from "node:child_process";\nconst run = promisify(execFile);\nawait run("a", []);')).toEqual([has]);
    expect(problems('const { spawn } = await import("node:child_process");\nspawn("a", []);')).toEqual([has]);
    expect(problems('const cp = require("child_process");\ncp.fork("a.js", []);')).toEqual([has]);
    expect(problems(`${FROM}export function hold(options) { const start = options.spawn ?? spawn; start("a", []); }`)).toEqual([has]);
    expect(problems(`${FROM}class A { constructor(options) { this.start = options.spawn ?? spawn; } go() { this.start("a", []); } }`)).toEqual([has]);
  });

  it("is seen through the repository's wrappers and node-pty", () => {
    const wrappers = 'import { execCli, spawnCli } from "./procs.ts";\n';
    expect(problems(`${wrappers}spawnCli("npm", [], { env: process.env }); execCli("npm", [], { timeout: 1 }, () => {});`)).toEqual([expect.stringMatching(/all of process/), expect.stringMatching(/has no env/)]);
    expect(problems("export const open = (pty) => pty.spawn('/bin/zsh', ['-l'], { name: 'xterm', env: process.env });")).toEqual([expect.stringMatching(/all of process/)]);
  });

  it("is a start function handed to other code", () => {
    expect(problems(`${FROM}other(spawn);`)).toEqual([expect.stringMatching(/handed on/)]);
  });

  it("does not take another file's function of the same name for the approved one", () => {
    expect(problems('import { spawn } from "node:child_process";\nfunction childEnv() { return { ...process.env }; }\nspawn("a", [], { env: childEnv() });')).toEqual([expect.stringMatching(/all of process/)]);
    expect(problems('import { spawn } from "node:child_process";\nimport { childEnv } from "./other.ts";\nspawn("a", [], { env: childEnv() });')).toEqual([expect.stringMatching(/no approved function/)]);
  });
});

describe("a start that passes", () => {
  it.each([
    ["childEnv at the start", "spawn('tar', [], { env: childEnv({ pass: DIRECT }) });"],
    ["single names set by hand", "spawn('tar', [], { env: childEnv({ set: { PATH: process.env.PATH, LANG: process.env['LANG'] } }) });"],
    ["another source to read the names from", "export function run(env = process.env) { spawn('tar', [], { env: childEnv({ source: env }) }); }"],
    ["an exact list written out", "spawn('tar', [], { env: { PATH: '/usr/bin:/bin' } });"],
    ["added to under a name", "const env = childEnv();\nenv.HOME = '/tmp';\nspawn('tar', [], { cwd: '/', env });"],
    ["a helper in the file", "const build = () => childEnv();\nfunction run(env) { spawn('tar', [], { env }); }\nrun({ ...build(), A: '1' });"],
    ["a command and its environment from a helper", "function facts() { return { file: 'ps', env: childEnv() }; }\nconst command = facts();\nexecFile(command.file, [], { env: command.env }, () => {});"],
    ["a caller's object that holds it", "function run(folder) { spawn('tar', [], { env: folder.env }); }\nrun({ env: childEnv() });"],
    ["options kept in a name", "const options = { env: { PATH: '/bin' } };\nspawnSync('tar', [], { ...options, input: 'x' });"],
  ])("%s", (_what, body) => {
    expect(problems(FROM + body)).toEqual([null]);
  });

  it("is not a regular expression or a database", () => {
    expect(problems("export const at = (db) => { /a/.exec('a'); db.exec('SELECT 1'); };")).toEqual([]);
  });
});

describe("the exceptions", () => {
  function tree(text) {
    const dir = mkdtempSync(join(tmpdir(), "child-env-"));
    fixtures.push(dir);
    mkdirSync(join(dir, "server", "testing"), { recursive: true });
    mkdirSync(join(dir, "companion", "src"), { recursive: true });
    writeFileSync(join(dir, "server", "thing.ts"), text);
    writeFileSync(join(dir, "server", "thing.test.ts"), `${FROM}spawn("a", []);`);
    writeFileSync(join(dir, "server", "testing", "fake.ts"), `${FROM}spawn("a", []);`);
    return dir;
  }
  const one = `${FROM}export function open() { spawn("a", []); }\n`;
  const entry = { file: "server/thing.ts", in: "open", starts: 1, why: "a reason" };

  it("covers the starts of one function, and no more of them", () => {
    expect(checkChildEnv({ root: tree(one), exceptions: [] }).messages).toEqual([expect.stringMatching(/^server\/thing\.ts:3: spawn in open: it has no env/)]);
    expect(checkChildEnv({ root: tree(one), exceptions: [entry] })).toMatchObject({ ok: true });
    expect(checkChildEnv({ root: tree(one.replace("; }", "; spawn('b', []); }")), exceptions: [entry] }).ok).toBe(false);
    expect(checkChildEnv({ root: tree(`${one}export function other() { spawn("a", []); }`), exceptions: [entry] }).messages).toEqual([expect.stringMatching(/in other/)]);
  });

  it("reads the companion too, and knows the function there", () => {
    const dir = tree("");
    writeFileSync(join(dir, "companion", "src", "a.ts"), 'import { spawn } from "node:child_process";\nimport { childEnv } from "../../server/child-env.ts";\nspawn("a", [], { env: childEnv() });\nspawn("b", []);');
    expect(checkChildEnv({ root: dir, exceptions: [] }).messages).toEqual([expect.stringMatching(/^companion\/src\/a\.ts:4: spawn/)]);
  });

  it("fails one that no longer matches, or gives no reason", () => {
    expect(checkChildEnv({ root: tree(`${FROM}export function open() { spawn("a", [], { env: childEnv() }); }`), exceptions: [entry] }).messages).toEqual([expect.stringMatching(/^Stale exception/)]);
    expect(checkChildEnv({ root: tree(one), exceptions: [{ ...entry, why: " " }] }).ok).toBe(false);
  });
});

describe("this repository", () => {
  it("passes, and CI runs the check", () => {
    expect(checkChildEnv({ root, exceptions: EXCEPTIONS }).messages).toEqual([]);
    expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts["check:child-env"]).toBe("node scripts/check-child-env.mjs");
    expect(readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8")).toContain("pnpm check:child-env");
  });
});
