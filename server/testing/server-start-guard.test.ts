// The guard that keeps test runs from starting servers and browsers on a
// person's computer. Nothing here starts one: every "server" is a stub that
// writes a line to a file and exits, so a start that slipped through is seen
// in that file. The refusals are checked in a vitest run of its own, because
// on CI the guard of this very run is open.
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { mayStartServers } from "../../scripts/testing/may-start-servers.mjs";
import { removeTempDir } from "./cleanup.ts";
import { hostTimeout } from "./host-timeout.ts";
import { BROWSER, CLI, COMPANION, DESKTOP, recogniseStart, SERVER, VERIFY_SCRIPT } from "./server-start-guard.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const node = process.execPath;
const posix = process.platform !== "win32";

const scratch: string[] = [];
function folder(parent = tmpdir()): string {
  const path = realpathSync(mkdtempSync(join(parent, ".omb-start-guard-")));
  scratch.push(path);
  return path;
}
afterAll(async () => { for (const path of scratch) await removeTempDir(path); });

describe("who may start a server", () => {
  it("is GitHub Actions, or a person with the one switch, and nothing else", () => {
    expect(mayStartServers({ CI: "true", GITHUB_ACTIONS: "true" })).toBe(true);
    expect(mayStartServers({ HATTERA_ALLOW_TEST_SERVERS: "1" })).toBe(true);
    for (const env of [{}, { CI: "true" }, { GITHUB_ACTIONS: "true" }, { CI: "1", GITHUB_ACTIONS: "1" }, { HATTERA_ALLOW_TEST_SERVERS: "true" }, { HATTERA_ALLOW_TEST_SERVERS: "0" }, { OMB_TEST_HARNESS: "1" }]) {
      expect(mayStartServers(env), JSON.stringify(env)).toBe(false);
    }
  });
});

describe("recognising a start by what is started", () => {
  const starts = (file: string, args: string[] = [], env: Record<string, string | undefined> = { PATH: "" }) => recogniseStart({ file, args, cwd: ROOT, env });

  it("knows the server, however it is run", () => {
    expect(starts(node, ["--experimental-strip-types", join(ROOT, "server/index.ts")])).toBe(SERVER);
    expect(starts(node, ["server/index.ts"])).toBe(SERVER);
    expect(starts("node", ["--import", "./server/testing/desktop-parent.mjs", "server/index.ts"])).toBe(SERVER);
    expect(starts(node, ["--import=data:text/javascript,0", "dist-server/index.js"])).toBe(SERVER);
    expect(starts(node, ["dist-server/desktop-entry.mjs"])).toBe(SERVER);
    expect(starts(node, ["/opt/Hattera/resources/server/desktop-entry.mjs"])).toBe(SERVER);
    expect(starts(node, ["-e", 'import("/x/server/runtime.ts")'])).toBe(SERVER);
    expect(starts("/bin/sh", ["-c", `cd /x && FOO=1 exec node --no-warnings "server/index.ts"`])).toBe(SERVER);
    expect(starts("/bin/sh", ["-c", `"${node}" "/x/server/index.ts"`])).toBe(SERVER);
    expect(starts("cmd.exe", ["/d", "/s", "/c", '"node "server/index.ts""'])).toBe(SERVER);
    expect(starts("env", ["A=1", "node", "server/index.ts"])).toBe(SERVER);
    expect(starts("pnpm", ["dev:server"])).toBe(SERVER);
  });

  it("knows the CLI, the companion, the desktop app and the launchers", () => {
    expect(starts(node, ["server/hattera.ts", "serve"])).toBe(CLI);
    expect(starts("hattera", ["status"])).toBe(CLI);
    expect(starts("pnpm", ["run", "hattera"])).toBe(CLI);
    expect(starts(node, ["companion/src/index.ts"])).toBe(COMPANION);
    expect(starts("/x/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron", ["."])).toBe(DESKTOP);
    expect(starts("xvfb-run", ["-a", "electron", "--no-sandbox", "main.cjs"])).toBe(DESKTOP);
    expect(starts(node, ["scripts/control-hattera.ts", "launch"])).toBe(SERVER);
    expect(starts(node, ["scripts/control-hattera.ts", "ui", "launch"])).toBe("a Hattera server and a browser");
    expect(starts(node, ["scripts/smoke-packaged-server.mjs"])).toBe(VERIFY_SCRIPT);
  });

  it("knows a browser", () => {
    for (const name of ["google-chrome", "chromium", "firefox", "agent-browser", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe"]) expect(starts(name), name).toBe(BROWSER);
    expect(starts("open", ["http://127.0.0.1:8799"])).toBe(BROWSER);
  });

  it("leaves everything else alone", () => {
    expect(starts("git", ["add", "server/index.ts"])).toBeUndefined();
    expect(starts("/bin/sh", ["-c", "git diff server/index.ts | wc -l"])).toBeUndefined();
    expect(starts(node, ["server/testing/fake-claude-cli.ts", "server/index.ts"])).toBeUndefined();
    expect(starts(node, ["scripts/control-hattera.ts", "help"])).toBeUndefined();
    expect(starts(node, ["scripts/check-electron.mjs"])).toBeUndefined();
    expect(starts("open", ["-R", "/tmp/file"])).toBeUndefined();
    // Electron as plain Node opens no window; the server under it still counts.
    expect(starts("electron", ["-e", "0"], { PATH: "", ELECTRON_RUN_AS_NODE: "1" })).toBeUndefined();
    expect(starts("electron", ["server/index.ts"], { PATH: "", ELECTRON_RUN_AS_NODE: "1" })).toBe(SERVER);
  });

  it.runIf(posix)("tells a test's own stand-in from the program it is named after", () => {
    const bin = folder();
    for (const name of ["chrome", "hattera"]) {
      writeFileSync(join(bin, name), "#!/bin/sh\necho stand-in\n");
      chmodSync(join(bin, name), 0o755);
      expect(starts(join(bin, name)), name).toBeUndefined();
      expect(starts(name, [], { PATH: ["/nowhere", bin].join(delimiter) }), name).toBeUndefined();
    }
    // node under a browser's name is node, and is judged by its script
    symlinkSync(node, join(bin, "agent-browser"));
    expect(starts(join(bin, "agent-browser"), ["-e", "0"])).toBeUndefined();
    expect(starts(join(bin, "agent-browser"), ["server/index.ts"])).toBe(SERVER);
  });
});

describe("a vitest run on a person's computer", () => {
  let project: string;
  let log: string;
  const started = () => existsSync(log) ? readFileSync(log, "utf8") : "";

  beforeAll(() => {
    // Inside the repository, so the fixture's own imports find vitest.
    project = folder(ROOT.replace(/[\\/]$/, ""));
    log = join(project, "started.log");
    mkdirSync(join(project, "server"));
    mkdirSync(join(project, "node_modules", "spawning-dependency"), { recursive: true });
    const stub = `require("node:fs").appendFileSync(${JSON.stringify(log)}, "started\\n");\n`;
    writeFileSync(join(project, "server", "index.cjs"), stub);
    writeFileSync(join(project, "harmless.cjs"), 'process.stdout.write("harmless");\n');
    writeFileSync(join(project, "node_modules/spawning-dependency/package.json"), '{"name":"spawning-dependency","main":"index.cjs"}');
    // Takes the functions out of the module once, as real dependencies do.
    writeFileSync(join(project, "node_modules/spawning-dependency/index.cjs"), 'const { spawn, spawnSync, fork } = require("child_process");\nmodule.exports = { spawn: (...a) => spawn(...a), spawnSync: (...a) => spawnSync(...a), fork: (...a) => fork(...a) };\n');
    writeFileSync(join(project, "vitest.config.ts"), `
      import { ignoreRefusals, serverStartRefusals } from "../scripts/testing/server-start-refusals.ts";
      export default {
        root: ${JSON.stringify(project)},
        plugins: [serverStartRefusals()],
        test: {
          include: ["*.test.ts"], exclude: [], globals: true, fileParallelism: false,
          setupFiles: [${JSON.stringify(join(ROOT, "server/testing/setup.ts"))}],
          runner: ${JSON.stringify(join(ROOT, "scripts/testing/ci-retry-runner.ts"))},
          onUnhandledError: ignoreRefusals,
        },
      };\n`);
    const common = `
      import { fileURLToPath } from "node:url";
      const node = process.execPath;
      const stub = fileURLToPath(new URL("./server/index.cjs", import.meta.url));
      const harmless = fileURLToPath(new URL("./harmless.cjs", import.meta.url));
      const code = (run) => { try { run(); return "started"; } catch (error) { return error.code; } };
      const REFUSED = "HATTERA_SERVER_START_REFUSED";\n`;
    // Results are read back from a file: a refused test is always reported
    // as not run, whatever it asserted.
    const record = (name: string) => `
      import { writeFileSync as writeResult } from "node:fs";
      const save = (value) => writeResult(${JSON.stringify(join(project, name))}, JSON.stringify(value));\n`;
    writeFileSync(join(project, "imports.test.ts"), `${common}${record("imports.json")}
      import { spawn, exec, execFile, fork, spawnSync, execFileSync, execSync } from "node:child_process";
      import wholeModule from "node:child_process";
      import * as bare from "child_process";
      import { createRequire } from "node:module";
      import { promisify } from "node:util";
      import dependency from "spawning-dependency";
      const require = createRequire(import.meta.url);
      it("refuses every way to reach child_process", async () => {
        const actual = await vi.importActual("node:child_process");
        const dynamic = await import("node:child_process");
        const line = JSON.stringify(node) + " " + JSON.stringify(stub);
        const seen = {
          spawn: code(() => spawn(node, [stub])), exec: code(() => exec(line)), execFile: code(() => execFile(node, [stub])), fork: code(() => fork(stub)),
          spawnSync: code(() => spawnSync(node, [stub])), execFileSync: code(() => execFileSync(node, [stub])), execSync: code(() => execSync(line)),
          shell: code(() => spawn(line, { shell: true })), shellSync: code(() => spawnSync(line, { shell: true })),
          default: code(() => wholeModule.spawn(node, [stub])), defaultSync: code(() => wholeModule.spawnSync(node, [stub])),
          bare: code(() => bare.spawn(node, [stub])), bareSync: code(() => bare.execFileSync(node, [stub])),
          require: code(() => require("node:child_process").spawn(node, [stub])), requireBareSync: code(() => require("child_process").spawnSync(node, [stub])),
          dynamic: code(() => dynamic.spawnSync(node, [stub])), importActual: code(() => actual.spawnSync(node, [stub])),
          dependency: code(() => dependency.spawn(node, [stub])), dependencySync: code(() => dependency.spawnSync(node, [stub])), dependencyFork: code(() => dependency.fork(stub)),
          promisified: await (async () => promisify(execFile)(node, [stub]))().then(() => "started", (error) => error.code),
        };
        save({ seen, REFUSED });
      });
      it("still starts anything else", async () => {
        expect((await promisify(execFile)(node, [harmless])).stdout).toBe("harmless");
        expect(execFileSync(node, [harmless], { encoding: "utf8" })).toBe("harmless");
      });\n`);
    writeFileSync(join(project, "mocks.test.ts"), `${common}${record("mocks.json")}
      import { spawn, execFileSync, fork } from "node:child_process";
      vi.mock("node:child_process", async (importOriginal) => {
        const actual = await importOriginal();
        return { ...actual, spawn: vi.fn(actual.spawn), execFileSync: (...args) => actual.execFileSync(...args) };
      });
      it("a mock that hands on to the original is guarded", () => {
        save({ spawn: code(() => spawn(node, [stub])), execFileSync: code(() => execFileSync(node, [stub])), fork: code(() => fork(stub)), REFUSED });
      });
      it("a mock that answers itself works", () => {
        vi.mocked(spawn).mockReturnValueOnce("a fake child");
        expect(spawn(node, [stub])).toBe("a fake child");
      });\n`);
    writeFileSync(join(project, "before-all.test.ts"), `${common}
      import { spawn } from "node:child_process";
      describe("with a server", () => {
        let child;
        beforeAll(() => { child = spawn(node, [stub]); });
        afterAll(() => { child.kill(); });
        it("one", () => {});
        it("two", () => {});
        it.skip("skipped anyway", () => {});
      });
      describe("beside it", () => {
        it("runs", () => {});
      });\n`);
    writeFileSync(join(project, "swallowed.test.ts"), `${common}
      import { spawn } from "node:child_process";
      let child;
      beforeAll(async () => { try { child = spawn(node, [stub]); } catch {} });
      it("fails for want of the server", () => { expect(child).toBeDefined(); });
      it("needs no server", () => {});
      it("catches the refusal and passes", () => { try { spawn(node, [stub]); } catch {} });
      it("leaves a refusal unawaited", async () => { void (async () => { spawn(node, [stub]); })(); await new Promise((done) => setTimeout(done, 20)); });\n`);
    writeFileSync(join(project, "top-level.test.ts"), `${common}
      import { spawn } from "node:child_process";
      const child = spawn(node, [stub]);
      it("never listed", () => { child.kill(); });\n`);
    writeFileSync(join(project, "real-failure.test.ts"), 'it("is a real failure", () => { expect(1).toBe(2); });\n');
  });

  function vitest(files: string[], env: Record<string, string> = {}) {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
    for (const name of ["CI", "GITHUB_ACTIONS", "HATTERA_ALLOW_TEST_SERVERS"]) if (!(name in env)) delete childEnv[name];
    return new Promise<{ code: number; stdout: string; stderr: string; tests: Record<string, string> }>((done) => {
      execFile(node, [join(ROOT, "node_modules/vitest/vitest.mjs"), "run", "--config", join(project, "vitest.config.ts"), "--reporter=json", ...files], { cwd: project, env: childEnv, encoding: "utf8", timeout: hostTimeout(60_000) }, (error, stdout, stderr) => {
        const report = JSON.parse(stdout.slice(stdout.indexOf("{"), stdout.lastIndexOf("}") + 1)) as { testResults: Array<{ assertionResults: Array<{ title: string; status: string }> }> };
        const tests = Object.fromEntries(report.testResults.flatMap((file) => file.assertionResults.map((test) => [test.title, test.status])));
        done({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr, tests });
      });
    });
  }

  it("refuses the start through every import of child_process, and through a test's own mock", async () => {
    const { tests } = await vitest(["imports", "mocks"]);
    const { seen, REFUSED } = JSON.parse(readFileSync(join(project, "imports.json"), "utf8"));
    expect(Object.keys(seen)).toHaveLength(21);
    expect(Object.entries(seen).filter(([, code]) => code !== REFUSED)).toEqual([]);
    expect(JSON.parse(readFileSync(join(project, "mocks.json"), "utf8"))).toEqual({ spawn: REFUSED, execFileSync: REFUSED, fork: REFUSED, REFUSED });
    expect(tests["still starts anything else"]).toBe("passed");
    expect(tests["a mock that answers itself works"]).toBe("passed");
    expect(started()).toBe("");
  }, hostTimeout(90_000));

  it("reports what needed a server as not run, with a count, and never hides a real failure", async () => {
    const { code, stderr, tests } = await vitest(["before-all", "swallowed", "top-level"]);
    expect(tests).toMatchObject({
      one: "skipped", two: "skipped", runs: "passed", "needs no server": "passed",
      "fails for want of the server": "skipped", "catches the refusal and passes": "skipped", "leaves a refusal unawaited": "skipped",
    });
    expect(code).toBe(0);
    expect(stderr).toContain("NOT EVERYTHING RAN: 5 tests in 3 files did not run on this computer.");
    expect(stderr).toContain("5 tests in 3 files: they start a Hattera server");
    expect(stderr).toContain("1 file of these could not be loaded without it");
    expect(stderr).toContain("before-all.test.ts");
    expect(started()).toBe("");

    const withFailure = await vitest(["before-all", "real-failure"]);
    expect(withFailure.tests["is a real failure"]).toBe("failed");
    expect(withFailure.code).not.toBe(0);
    expect(withFailure.stderr).toContain("NOT EVERYTHING RAN");
  }, hostTimeout(120_000));

  it("fails, and does not skip, when a CI run is not allowed to start one", async () => {
    const { code, tests } = await vitest(["before-all", "swallowed"], { CI: "true" });
    expect(code).not.toBe(0);
    expect(tests["fails for want of the server"]).toBe("failed");
    expect(tests["catches the refusal and passes"]).toBe("failed");
    expect(started()).toBe("");
  }, hostTimeout(90_000));

  // Last: this one is meant to start the stub.
  it("is out of the way on GitHub Actions and with the switch", async () => {
    const ci = await vitest(["mocks"], { CI: "true", GITHUB_ACTIONS: "true" });
    expect(ci.stderr).not.toContain("NOT EVERYTHING RAN");
    expect(JSON.parse(readFileSync(join(project, "mocks.json"), "utf8")).spawn).toBe("started");
    const [name, value] = ["HATTERA_ALLOW_TEST_SERVERS", "1"];
    await vitest(["mocks"], { [name]: value });
    expect(started().split("\n").length).toBeGreaterThan(4);
  }, hostTimeout(90_000));
});
