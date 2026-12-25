import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { checkServerStarts } from "./check-server-starts.mjs";
import { LAUNCHERS as WHAT } from "./testing/may-start-servers.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const LAUNCHERS = Object.keys(WHAT);
const scratch = [];
afterEach(() => { for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });

/** The messages for a made-up repository holding these files. */
function check(files) {
  const base = mkdtempSync(join(tmpdir(), "omb-server-starts-"));
  scratch.push(base);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), text);
  }
  return checkServerStarts(base).messages;
}
const only = (messages, start, part) => { expect(messages).toHaveLength(1); expect(messages[0]).toContain(start); expect(messages[0]).toContain(part); };

describe("the repository", () => {
  it("has no way round the guard that this check can see", () => {
    expect(checkServerStarts(root).messages).toEqual([]);
  }, 120_000);

  it("carries the assertion in every launcher a script may rely on", () => {
    const sources = ["scripts/control-hattera.ts", "scripts/testing/control-hattera-ui.ts", "scripts/testing/cdp-browser.ts", "scripts/testing/browser-recovery-smoke.ts", "scripts/testing/team-computers-preview.ts", "server/testing/spine-harness.ts", "server/testing/collaboration-fixture.ts"]
      .map((path) => readFileSync(join(root, path), "utf8")).join("\n");
    for (const name of LAUNCHERS) {
      const start = sources.indexOf(`export async function ${name}(`);
      expect(start, name).toBeGreaterThan(-1);
      const next = sources.indexOf("\nexport ", start + 1);
      const body = sources.slice(start, next < 0 ? undefined : next);
      // or hands on to another launcher that does
      expect(LAUNCHERS.some((other) => other !== name && body.includes(`${other}(`)) || body.includes("assertMayStartServer("), name).toBe(true);
    }
  });
});

describe("the switch", () => {
  it("may not be set in a script, a config or a workflow", () => {
    only(check({ "package.json": '{"scripts":{"test":"HATTERA_ALLOW_TEST_SERVERS=1 vitest"}}' }), "package.json:1", "names the switch");
    only(check({ ".github/workflows/x.yml": "env:\n  HATTERA_ALLOW_TEST_SERVERS: 1\n" }), "x.yml:2", "names the switch");
    only(check({ ".env.local": "HATTERA_ALLOW_TEST_SERVERS=1\n" }), ".env.local:1", "names the switch");
    only(check({ "scripts/x.mjs": 'process.env["HATTERA_ALLOW_TEST_SERVERS"] = "1";' }), "scripts/x.mjs:1", "names the switch");
    only(check({ "scripts/x.mjs": 'import { ALLOW_SERVERS } from "./testing/may-start-servers.mjs";' }), "scripts/x.mjs:1", "names the switch");
  });

  it("is looked for in every kind of file but prose", () => {
    for (const path of ["deploy/Containerfile", "scripts/x.py", "scripts/x.zsh", "bin/run", ".envrc"]) {
      only(check({ [path]: "export HATTERA_ALLOW_TEST_SERVERS=1\n" }), `${path}:1`, "names the switch");
    }
  });

  it("may not be replaced by pretending to be GitHub Actions", () => {
    only(check({ "scripts/x.mjs": 'spawn("x", [], { env: { CI: "true", GITHUB_ACTIONS: "true" } });' }), "scripts/x.mjs:1", "sets GITHUB_ACTIONS");
    only(check({ "server/x.test.ts": 'vi.stubEnv("GITHUB_ACTIONS", "true");' }), "server/x.test.ts:1", "sets GITHUB_ACTIONS");
    expect(check({ "scripts/x.mjs": 'if (process.env.GITHUB_ACTIONS === "true") report();' })).toEqual([]);
  });

  it("may be named in the docs a person reads", () => {
    expect(check({ "docs/ci.md": "HATTERA_ALLOW_TEST_SERVERS=1 pnpm test" })).toEqual([]);
  });
});

describe("a test that mocks child_process", () => {
  const mock = 'vi.mock("node:child_process", () => ({}));\n';
  it("may not start a server too", () => {
    only(check({ "server/x.test.ts": `${mock}await launchVerificationServer();` }), "server/x.test.ts:1", "launchVerificationServer");
    only(check({ "server/x.test.ts": `${mock}spawn(node, [join(DIR, "index.ts")]);` }), "server/x.test.ts:1", "index.ts");
    only(check({ "server/x.test.ts": 'vi.doMock(import("child_process"), f);\nstartSpineHarness({});' }), "server/x.test.ts:1", "startSpineHarness");
  });
  it("is fine alone, and so is one that only writes such a mock to disk", () => {
    expect(check({ "server/x.test.ts": `${mock}// unlike launchVerificationServer()\nexpect(1).toBe(1);` })).toEqual([]);
    expect(check({ "server/x.test.ts": `writeFileSync("y", \`${mock}\`);\nawait launchVerificationServer();` })).toEqual([]);
  });
});

describe("a script", () => {
  it("that starts something needs the assertion", () => {
    only(check({ "scripts/x.mjs": 'spawn(node, [join(root, "server/index.ts")]);' }), "scripts/x.mjs", "starts a Hattera server without asking");
    only(check({ "scripts/x.mjs": 'spawn(chrome, ["--remote-debugging-port=0"]);' }), "scripts/x.mjs", "starts a browser without asking");
    only(check({ "scripts/x.cjs": 'const { app } = require("electron");' }), "scripts/x.cjs", "starts the desktop app (Electron) without asking");
    only(check({ "electron/x.node-test.mjs": 'const electron = createRequire(import.meta.url)("electron");' }), "electron/x.node-test.mjs", "without asking");
    expect(check({ "scripts/x.mjs": 'assertMayStartServer("a Hattera server");\nspawn(node, [join(root, "server/index.ts")]);' })).toEqual([]);
    expect(check({ "scripts/x.ts": "await launchVerificationServer();" })).toEqual([]);
  });
  it("that starts one more thing beside a launcher asks for that itself", () => {
    only(check({ "scripts/x.ts": 'await launchVerificationServer();\nspawn(chrome, ["--remote-debugging-port=0"]);' }), "scripts/x.ts", "starts a browser without asking");
  });
  it("in a test folder is a script too", () => {
    only(check({ "server/testing/x.ts": 'spawn(node, [join(DIR, "server/index.ts")]);' }), "server/testing/x.ts", "without asking");
    only(check({ "companion/test/x.mjs": 'spawn(node, ["companion/src/index.ts"]);' }), "companion/test/x.mjs", "without asking");
  });
  it("that only mentions one in a comment does not", () => {
    expect(check({ "scripts/x.mjs": '// like "server/index.ts" does\nwork();' })).toEqual([]);
  });
});

describe("a vitest config", () => {
  it("needs the setup, the runner and the summary", () => {
    only(check({ "evals/new.config.ts": 'import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { setupFiles: ["server/testing/setup.ts"] } });' }), "evals/new.config.ts", "without scripts/testing/ci-retry-runner.ts, serverStartRefusals(), ignoreRefusals");
  });
});

describe("a vitest config that does not say so by its import", () => {
  it("is found by what it holds", () => {
    only(check({ "evals/other.config.mjs": 'export default { test: { include: ["x.test.ts"] } };' }), "evals/other.config.mjs", "without server/testing/setup.ts");
  });
});

describe("a test that imports the server", () => {
  it("is found however far away the import is", () => {
    only(check({
      "server/x.test.ts": 'import { a } from "./a.ts";', "server/a.ts": 'export * from "./b.ts";',
      "server/b.ts": 'const x = await import("./runtime.ts");', "server/runtime.ts": "",
    }), "server/x.test.ts", "server/x.test.ts > server/a.ts > server/b.ts > server/runtime.ts");
  });
  it("may take a type from it", () => {
    expect(check({ "server/x.test.ts": 'import type { A } from "./runtime.ts";', "server/runtime.ts": "" })).toEqual([]);
  });
});
