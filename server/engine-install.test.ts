import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeEngineBinDir, enginesBinDir, enginesPrefix, installNpmEngine, npmPackageOf, registerEnginesBinDir, serverInstallFor } from "./engine-install.ts";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { appCopyChoice, chooseEngineCopy } from "./engine-copies.ts";
import { augmentedPath, findCliCandidates, resetPathCacheForTests } from "./env-path.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { plantSecrets } from "./testing/planted-env.ts";
import { nodeOnlyDir } from "./testing/sealed-path.ts";
import * as procs from "./procs.ts";
import { officialEngineFor } from "./official-engine-install.ts";

// A stand-in npm: records its arguments, honours --prefix, and behaves per
// the `mode` file beside it: a real npm gets nothing of this process's
// environment, so neither does this one. Nothing reaches a registry or the network.
// CommonJS on purpose: an extensionless shebang script parses as CJS, which
// skips the ESM-detection reparse and lets the stubborn-mode trap below arm
// itself before anything slower (requires, log writes) can delay boot.
const FAKE_NPM = `#!/usr/bin/env node
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const mode = existsSync(join(__dirname, 'mode')) ? readFileSync(join(__dirname, 'mode'), 'utf8') : 'ok';
if (mode === 'stubborn') process.on('SIGTERM', () => {});
const args = process.argv.slice(2);
const log = join(__dirname, 'calls.jsonl');
appendFileSync(log, JSON.stringify({ args, cwd: process.cwd(), env: process.env }) + '\\n');
if (mode === 'fail') { console.error('npm ERR! code E404\\nnpm ERR! 404 Not Found - registry-token-fixture'); process.exit(1); }
if (mode === 'permission') { console.error('npm ERR! code EPERM\\nnpm ERR! Operation was rejected by your operating system.\\nnpm ERR! C:\\private\\npm-cache\\secret.log'); process.exit(1); }
if (mode === 'registry-blocked') { console.error('npm error request to https://registry.npmjs.org/opencode-ai failed, reason: EACCES'); process.exit(1); }
if (mode === 'hang' || mode === 'stubborn') { setInterval(() => {}, 1000); }
else {
  const prefix = args[args.indexOf('--prefix') + 1];
  // Like npm in #2064: exit 0 having dropped the platform package, so the
  // launcher is there but cannot start. 'broken-once' does it on run one only.
  const runs = readFileSync(log, 'utf8').trim().split('\\n').length;
  const broken = mode === 'broken' || (mode === 'broken-once' && runs === 1);
  if (mode !== 'no-bin' && process.platform === 'win32') {
    writeFileSync(join(prefix, 'fakebin.js'), broken ? "throw new Error('Missing optional dependency fake-engine-platform.');\\n" : "console.log('fixture');\\n");
    writeFileSync(join(prefix, 'fakebin.cmd'), '@echo off\\r\\nnode "%~dp0\\\\fakebin.js" %*\\r\\n');
  } else if (mode !== 'no-bin') {
    mkdirSync(join(prefix, 'bin'), { recursive: true });
    writeFileSync(join(prefix, 'bin', 'fakebin'), broken
      ? '#!/bin/sh\\necho "fakebin.js:1" >&2\\necho "Error: Missing optional dependency fake-engine-platform." >&2\\nexit 1\\n'
      : '#!/bin/sh\\necho fixture\\n', { mode: 0o755 });
  }
  if (mode === 'slow') setTimeout(() => process.exit(0), 300); else process.exit(0);
}
`;

/** Put the stand-in npm in `dir`: a shebang script, or on Windows the
 * `.cmd` shim npm itself would write, which spawnCli resolves to Node. */
function writeFakeNpm(dir: string): void {
  if (process.platform === "win32") {
    writeFileSync(join(dir, "npm.js"), FAKE_NPM);
    writeFileSync(join(dir, "npm.cmd"), '@echo off\r\nnode "%~dp0\\npm.js" %*\r\n');
    return;
  }
  writeFileSync(join(dir, "npm"), FAKE_NPM, { mode: 0o755 });
  chmodSync(join(dir, "npm"), 0o755);
}

/** A scratch data dir and a PATH holding only the stand-in npm. */
function useFakeNpm() {
  const ctx = { scratch: "", binDir: "", base: "" };
  let originalPath: string | undefined;
  beforeEach(() => {
    ctx.scratch = mkdtempSync(join(tmpdir(), "omb-engine-install-"));
    ctx.binDir = join(ctx.scratch, "fake-path");
    ctx.base = join(ctx.scratch, "data");
    mkdirSync(ctx.binDir);
    writeFakeNpm(ctx.binDir);
    originalPath = process.env.PATH;
    // The stand-in npm, and node for its shebang: nothing else.
    process.env.PATH = [ctx.binDir, nodeOnlyDir()].join(delimiter);
    resetPathCacheForTests();
  });
  afterEach(async () => {
    process.env.PATH = originalPath;
    resetPathCacheForTests();
    await removeTempDir(ctx.scratch);
  });
  const calls = () => readFileSync(join(ctx.binDir, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { args: string[]; cwd: string; env: Record<string, string> });
  const setMode = (mode: string) => writeFileSync(join(ctx.binDir, "mode"), mode);
  return { ctx, calls, setMode };
}

describe("npm package detection", () => {
  it("reads only a plain npm one-liner", () => {
    expect(npmPackageOf({ command: { linux: "npm install -g @anthropic-ai/claude-code" } }, "linux")).toBe("@anthropic-ai/claude-code");
    expect(npmPackageOf({ command: { darwin: "npm install -g mmx-cli" } }, "darwin")).toBe("mmx-cli");
    expect(npmPackageOf({ command: { linux: "curl -fsSL https://x.ai/cli/install.sh | bash" } }, "linux")).toBeNull();
    expect(npmPackageOf({ command: { linux: "npm install -g codex; rm -rf /" } }, "linux")).toBeNull();
    expect(npmPackageOf({ command: { linux: "npm install -g ../evil" } }, "linux")).toBeNull();
    expect(npmPackageOf(undefined)).toBeNull();
  });

  it("offers a server install only with a command for this platform and a CLI to verify", () => {
    const install = { command: { linux: "npm install -g fake-engine" } };
    expect(npmPackageOf(install, "win32")).toBeNull();
    expect(serverInstallFor(install, "fakebin", true)).toEqual(process.platform === "linux" ? { package: "fake-engine" } : null);
    expect(serverInstallFor(install, undefined, true)).toBeNull();
  });

  it("accounts for every built-in provider offered a server npm install", () => {
    const offered = BUILT_IN_DRIVERS.flatMap((driver) => {
      const raw = (driver.defaultConfig() as { cli?: unknown }).cli;
      const cli = typeof raw === "string" ? raw : undefined;
      const install = serverInstallFor(driver.install, cli, true);
      return install ? [{ driver: driver.driverKind, package: install.package, cli }] : [];
    }).sort((a, b) => a.driver.localeCompare(b.driver));
    expect(offered).toEqual([
      { driver: "claudeAgent", package: "@anthropic-ai/claude-code", cli: "claude" },
      { driver: "clineAgent", package: "cline", cli: "cline" },
      { driver: "codex", package: "@openai/codex", cli: "codex" },
      { driver: "droidAgent", package: "droid", cli: "droid" },
      { driver: "geminiAgent", package: "@google/gemini-cli", cli: "gemini" },
      { driver: "grokAgent", package: "@xai-official/grok", cli: "grok" },
      { driver: "kimiAgent", package: "@moonshot-ai/kimi-code", cli: "kimi" },
      { driver: "opencodeGo", package: "opencode-ai", cli: "opencode" },
      { driver: "piAgent", package: "@earendil-works/pi-coding-agent", cli: "pi" },
      { driver: "qwenAgent", package: "@qwen-code/qwen-code", cli: "qwen" },
    ]);
  });

  it("has a server installer for every built-in CLI provider", () => {
    // As the product offers them: a sealed test run offers no official
    // installer (official-engine-install.ts), so the run's seal is lifted
    // for this pure check.
    const sealed = process.env.OMB_TEST_SEALED_PATH;
    delete process.env.OMB_TEST_SEALED_PATH;
    try {
      const missing = BUILT_IN_DRIVERS.filter((driver) => {
        const cli = (driver.defaultConfig() as { cli?: unknown }).cli;
        if (typeof cli !== "string" || !cli) return false;
        return !driver.install?.managed
          && !serverInstallFor(driver.install, cli, true)
          && !officialEngineFor(driver.driverKind);
      }).map((driver) => driver.driverKind);
      expect(missing).toEqual([]);
    } finally {
      if (sealed !== undefined) process.env.OMB_TEST_SEALED_PATH = sealed;
    }
  });

  it("lays the prefix out per platform", () => {
    expect(enginesBinDir("/data", "linux")).toBe(join("/data", "tools", "npm", "bin"));
    expect(enginesBinDir("/data", "win32")).toBe(enginesPrefix("/data"));
  });
});

describe("checking the installed command starts", () => {
  const { ctx, calls, setMode } = useFakeNpm();

  it("leaves the owner's copy running when a copy is installed beside it, until the owner chooses Hattera's", async () => {
    const external = join(ctx.binDir, process.platform === "win32" ? "fakebin.cmd" : "fakebin");
    writeFileSync(external, process.platform === "win32" ? "@echo off\r\necho old\r\n" : "#!/bin/sh\necho old\n", { mode: 0o755 });
    expect(findCliCandidates("fakebin")[0]?.toLowerCase()).toBe(external.toLowerCase());
    await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" });
    expect(findCliCandidates("fakebin")[0]?.toLowerCase()).toBe(external.toLowerCase());
    expect(appCopyChoice(ctx.base, "fakebin")).toBeNull();
    chooseEngineCopy(ctx.base, "fakebin", "app");
    expect(findCliCandidates("fakebin")[0]?.toLowerCase()).toBe(join(activeEngineBinDir(ctx.base, "fakebin")!, process.platform === "win32" ? "fakebin.cmd" : "fakebin").toLowerCase());
    expect(calls()).toHaveLength(1);
  });

  it("keeps the last working CLI active when an update fails, including after boot registration", async () => {
    await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" });
    const workingBin = activeEngineBinDir(ctx.base, "fakebin");
    const workingCli = findCliCandidates("fakebin")[0];
    setMode("broken");
    await expect(installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" })).rejects.toThrow("does not start");
    expect(activeEngineBinDir(ctx.base, "fakebin")).toBe(workingBin);
    expect(findCliCandidates("fakebin")[0]).toBe(workingCli);
    resetPathCacheForTests();
    registerEnginesBinDir(ctx.base);
    expect(findCliCandidates("fakebin")[0]).toBe(workingCli);
  });

  it("switches to a verified new copy after a successful update", async () => {
    await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" });
    const first = activeEngineBinDir(ctx.base, "fakebin");
    await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" });
    const second = activeEngineBinDir(ctx.base, "fakebin");
    expect(second).not.toBe(first);
    // The old slot goes once the new one verifies: no second copy on disk.
    // A version's bin directory is the version directory itself on Windows.
    expect(existsSync(process.platform === "win32" ? first! : dirname(first!))).toBe(false);
    expect(existsSync(second!)).toBe(true);
    expect(findCliCandidates("fakebin")[0]?.toLowerCase()).toBe(join(second!, process.platform === "win32" ? "fakebin.cmd" : "fakebin").toLowerCase());
    expect(calls()).toHaveLength(2);
  });

  it("keeps the active version at boot when its bin directory is the version directory (the Windows layout)", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const slot = join(ctx.base, "tools", "engines", "fakebin");
    const active = "0b5e3c1a-6f1d-4d8e-9a2b-3c4d5e6f7a8b";
    const stale = "1c6f4d2b-7a2e-4e9f-8b3c-4d5e6f7a8b9c";
    mkdirSync(join(slot, active), { recursive: true });
    writeFileSync(join(slot, active, "fakebin.cmd"), "@echo off\r\n");
    mkdirSync(join(slot, stale), { recursive: true });
    writeFileSync(join(slot, "active.json"), JSON.stringify({ version: active }));
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    try {
      expect(activeEngineBinDir(ctx.base, "fakebin")).toBe(join(slot, active));
      registerEnginesBinDir(ctx.base);
      expect(existsSync(join(slot, active, "fakebin.cmd"))).toBe(true);
      expect(activeEngineBinDir(ctx.base, "fakebin")).toBe(join(slot, active));
      expect(existsSync(join(slot, stale))).toBe(false);
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("gives a useful permission error without dumping npm paths into Settings", async () => {
    setMode("permission");
    const failure = await installNpmEngine("fake-engine", { baseDir: ctx.base }).catch((error: Error) => error.message);
    expect(failure).toContain("server blocked access");
    expect(failure).toContain("Hattera's tools folder");
    expect(failure).not.toContain("secret.log");
    expect(calls()).toHaveLength(1);
  });

  it("identifies a blocked registry request as network access, not a folder permission", async () => {
    setMode("registry-blocked");
    const failure = await installNpmEngine("opencode-ai", { baseDir: ctx.base }).catch((error: Error) => error.message);
    expect(failure).toContain("could not reach the npm registry");
    expect(failure).not.toContain("file or folder");
  });

  it("installs again when npm left a command that does not start", async () => {
    setMode("broken-once");
    await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" });
    expect(calls()).toHaveLength(2);
    for (const call of calls()) expect(call.args).toContain("--include=optional");
  });

  it("reports a command that still does not start, in its own words", async () => {
    setMode("broken");
    const failure = await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" }).catch((error: Error) => error.message);
    expect(failure).toContain("`fakebin` does not start: Error: Missing optional dependency fake-engine-platform.");
    expect(failure).toContain("install again from Settings");
    expect(calls()).toHaveLength(2);
  });

  it.skipIf(process.platform !== "win32")("does not claim Node is missing when a detected npm shim cannot launch", async () => {
    writeFileSync(join(ctx.binDir, "npm.cmd"), "@echo off\r\nunsupported-wrapper %*\r\n");
    await expect(installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" })).rejects.toThrow("npm was found but its launcher could not start");
  });
});

describe.skipIf(process.platform === "win32")("installing with npm", () => {
  const { ctx, calls, setMode } = useFakeNpm();

  it("installs into a verified app-owned prefix with a fixed argument list and no workspace credentials", async () => {
    // The install line is read for this OS only (f75c9738).
    expect(serverInstallFor({ command: { [process.platform]: "npm install -g fake-engine" } }, "fakebin")).toEqual({ package: "fake-engine" });
    await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin", env: { ...process.env, XAI_API_KEY: "workspace-secret" } });
    expect(calls()).toHaveLength(1);
    const prefix = dirname(activeEngineBinDir(ctx.base, "fakebin")!);
    expect(calls()[0]!.args).toEqual(["install", "-g", "--prefix", prefix, "--loglevel=error", "--include=optional", "--allow-scripts=fake-engine", "fake-engine@latest"]);
    // The child reports its cwd resolved; macOS puts the temp dir under /private.
    expect(realpathSync(calls()[0]!.cwd)).toBe(realpathSync(prefix));
    expect(calls()[0]!.env).not.toHaveProperty("XAI_API_KEY");
    // The freshly installed binary is what a bare name now resolves to.
    expect(realpathSync(findCliCandidates("fakebin")[0]!)).toBe(realpathSync(join(activeEngineBinDir(ctx.base, "fakebin")!, "fakebin")));
    expect(augmentedPath().split(delimiter)[0]).toBe(activeEngineBinDir(ctx.base, "fakebin"));
  });

  it("gives npm, and the scripts it runs, none of the keys this process holds", async () => {
    const planted = plantSecrets();
    try {
      await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" });
      expect(planted.leaked(JSON.stringify(calls()[0]!.env))).toEqual([]);
      expect(calls()[0]!.env).toMatchObject({ HOME: process.env.HOME, NO_COLOR: "1", npm_config_cache: join(ctx.base, "tools", "npm-cache") });
    } finally {
      planted.restore();
    }
  });

  it("tells npm the owner's proxy and registry, and no token", async () => {
    const env = { ...process.env, HTTPS_PROXY: "http://proxy.example:3128", NODE_EXTRA_CA_CERTS: "/etc/company.pem", npm_config_registry: "https://npm.example/", NPM_CONFIG_USERCONFIG: "/etc/owner.npmrc", NPM_TOKEN: "a-token", npm_config__authToken: "a-token" };
    await installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin", env });
    expect(calls()[0]!.env).toMatchObject({ HTTPS_PROXY: "http://proxy.example:3128", NODE_EXTRA_CA_CERTS: "/etc/company.pem", npm_config_registry: "https://npm.example/", NPM_CONFIG_USERCONFIG: "/etc/owner.npmrc" });
    expect(JSON.stringify(calls()[0]!.env)).not.toContain("a-token");
  });

  it("coalesces concurrent clicks into one npm run", async () => {
    setMode("slow");
    await Promise.all([installNpmEngine("fake-engine", { baseDir: ctx.base }), installNpmEngine("fake-engine", { baseDir: ctx.base })]);
    expect(calls()).toHaveLength(1);
  });

  it("reports a failed install in plain words, and a package that provides no command", async () => {
    setMode("fail");
    const failure = await installNpmEngine("fake-engine", { baseDir: ctx.base }).catch((error: Error) => error.message);
    expect(failure).toContain("could not install fake-engine");
    // npm's 404 is said in plain words, without npm's paths and log locations (f75c9738)
    expect(failure).toContain("npm could not find the package in its configured registry.");
    expect(failure).not.toContain("404 Not Found");
    setMode("no-bin");
    await expect(installNpmEngine("fake-engine", { baseDir: ctx.base, cli: "fakebin" })).rejects.toThrow("did not provide a `fakebin` command");
  });

  it("stops an install that hangs", async () => {
    setMode("hang");
    await expect(installNpmEngine("fake-engine", { baseDir: ctx.base, timeoutMs: 300 })).rejects.toThrow("took too long");
  });

  it("force-stops an install that ignores TERM", async () => {
    setMode("stubborn");
    const stopped = vi.spyOn(procs, "killCliTree");
    try {
      // Enough headroom for the fixture's Node boot under load, so TERM
      // arrives after the trap above is armed and only KILL can finish it.
      await expect(installNpmEngine("fake-engine", { baseDir: ctx.base, timeoutMs: 5000 })).rejects.toThrow("took too long and was stopped");
      expect(stopped.mock.calls[0]![0].signalCode).toBe("SIGKILL");
    } finally {
      stopped.mockRestore();
    }
  }, 20_000);

  it("reports an uncertain stop without waiting forever for npm close", async () => {
    setMode("hang");
    const kill = procs.killCliTree;
    const stopped = vi.spyOn(procs, "killCliTree").mockResolvedValue(false);
    try {
      await expect(installNpmEngine("fake-engine", { baseDir: ctx.base, timeoutMs: 300 })).rejects.toThrow("could not be confirmed stopped");
      expect(stopped.mock.calls[0]![0].exitCode).toBeNull();
      expect(stopped.mock.calls[0]![0].signalCode).toBeNull();
    } finally {
      const children = stopped.mock.calls.map(([child]) => child);
      stopped.mockRestore();
      await Promise.all(children.map((child) => kill(child, 0)));
    }
  });

  it("says plainly when npm is missing", async () => {
    // The PATH scan also looks in standard install locations, which a test
    // cannot empty, so absence is injected at both call sites.
    expect(serverInstallFor({ command: { linux: "npm install -g fake-engine" } }, "fakebin", false)).toBeNull();
    mkdirSync(join(ctx.scratch, "empty"));
    await expect(installNpmEngine("fake-engine", { baseDir: ctx.base, path: join(ctx.scratch, "empty") })).rejects.toThrow("npm is not installed");
  });
});
