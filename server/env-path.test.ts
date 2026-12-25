// PATH augmentation contract (issues #8, #12): a CLI living in a
// well-known install dir — or an nvm bin dir — must be findable even
// when the process itself started with a bare GUI PATH.
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  augmentedPath,
  detectCli,
  findCliCandidates,
  harnessHome,
  lookUpInLoginShell,
  registerPathDir,
  unregisterPathDir,
  resetPathCache,
  resetPathCacheForTests,
  SEALED_PATH_MARKER,
  splitCliString,
  userHome,
} from "./env-path.ts";
import { resolveCli } from "./procs.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const posixIt = it.skipIf(process.platform === "win32");

// These tests are of discovery itself, as the product runs it: the seal every
// test run gets (testing/setup.ts) is lifted here, and a test of the sealed
// case seals on its own. Nothing here runs a CLI it discovers.
const runSeal = { PATH: process.env.PATH, sealed: process.env.OMB_TEST_SEALED_PATH };
beforeEach(() => {
  delete process.env.OMB_TEST_SEALED_PATH;
  process.env.PATH = (runSeal.PATH ?? "").split(delimiter).filter((dir) => basename(dir) !== SEALED_PATH_MARKER).join(delimiter);
  resetPathCacheForTests();
});
afterEach(() => {
  process.env.PATH = runSeal.PATH;
  if (runSeal.sealed === undefined) delete process.env.OMB_TEST_SEALED_PATH;
  else process.env.OMB_TEST_SEALED_PATH = runSeal.sealed;
  resetPathCacheForTests();
});

describe("augmentedPath", () => {
  afterEach(() => {
    delete process.env.OMB_EXTRA_PATH;
    resetPathCacheForTests();
  });

  it("keeps the existing PATH entries first", () => {
    resetPathCacheForTests();
    const path = augmentedPath();
    const firstExisting = (process.env.PATH ?? "").split(delimiter).filter(Boolean)[0];
    // OMB_EXTRA_PATH is unset here, so the inherited PATH leads
    expect(path.split(delimiter)[0]).toBe(firstExisting);
  });

  it.skipIf(process.platform !== "win32")("launches the same npm shim that Settings detects", () => {
    resetPathCacheForTests();
    const detected = findCliCandidates("npm")[0];
    expect(detected).toBeDefined();
    expect(resolveCli("npm", ["--version"])).toEqual(resolveCli(detected!, ["--version"]));
  });

  it("prepends OMB_EXTRA_PATH and dedupes", () => {
    process.env.OMB_EXTRA_PATH = ["/tmp/omb-extra", "/tmp/omb-extra"].join(delimiter);
    resetPathCacheForTests();
    const parts = augmentedPath().split(delimiter);
    expect(parts[0]).toBe("/tmp/omb-extra");
    expect(parts.filter((p) => p === "/tmp/omb-extra")).toHaveLength(1);
  });

  posixIt("includes nvm bin dirs from the home dir, newest node first", () => {
    // setup.ts points homedir at a temp dir, so this is hermetic
    const nvm = join(homedir(), ".nvm", "versions", "node");
    mkdirSync(join(nvm, "v9.0.0", "bin"), { recursive: true });
    mkdirSync(join(nvm, "v24.2.0", "bin"), { recursive: true });
    resetPathCacheForTests();

    const parts = augmentedPath().split(delimiter);
    const v24 = parts.indexOf(join(nvm, "v24.2.0", "bin"));
    const v9 = parts.indexOf(join(nvm, "v9.0.0", "bin"));
    expect(v24).toBeGreaterThan(-1);
    expect(v9).toBeGreaterThan(-1);
    // numeric sort: v24 outranks v9 despite lexicographic order
    expect(v24).toBeLessThan(v9);
  });

  posixIt("includes a user npm prefix at ~/.npm-global/bin", () => {
    const npmGlobal = join(homedir(), ".npm-global", "bin");
    mkdirSync(npmGlobal, { recursive: true });
    resetPathCacheForTests();
    expect(augmentedPath().split(delimiter)).toContain(npmGlobal);
  });

  posixIt("makes a CLI in a known install dir spawnable despite a bare PATH", async () => {
    const bin = join(homedir(), ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const fake = join(bin, "omb-fake-cli");
    writeFileSync(fake, "#!/bin/sh\necho found-me\n");
    chmodSync(fake, 0o755);
    resetPathCacheForTests();

    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        "omb-fake-cli",
        [],
        // bare GUI-style PATH + our augmentation — the augmentation must win
        { env: { PATH: augmentedPath() } },
        (err, out) => (err ? reject(err) : resolve(out)),
      );
    });
    expect(stdout.trim()).toBe("found-me");
  });

  posixIt("keeps the last login-shell PATH available during a rescan", async () => {
    const shell = join(homedir(), "fake-login-shell");
    const rcOnlyBin = join(homedir(), "rc-only", "bin");
    const rescanned = join(homedir(), "rescanned", "bin");
    const answer = (dir: string) => writeFileSync(shell, `#!/bin/sh\nprintf '__OMB_PATH__%s' '${dir}'\n`);
    answer(rcOnlyBin);
    chmodSync(shell, 0o755);

    const previousShell = process.env.SHELL;
    const previousVitest = process.env.VITEST;
    try {
      process.env.SHELL = shell;
      delete process.env.VITEST;
      resetPathCacheForTests();

      augmentedPath();
      await vi.waitFor(() => expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin), { timeout: 10_000 });

      answer(rescanned);
      resetPathCache();
      expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin);
      // The rescan asked the shell again. Left running, its answer would land in
      // the next test.
      await vi.waitFor(() => expect(augmentedPath().split(delimiter)).toContain(rescanned), { timeout: 10_000 });
    } finally {
      if (previousShell === undefined) delete process.env.SHELL;
      else process.env.SHELL = previousShell;
      if (previousVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = previousVitest;
      resetPathCacheForTests();
    }
  });

  posixIt("keeps a sealed fixture off machine-wide install dirs and the login shell (#2035)", async () => {
    // Real directories on this machine: Homebrew's codex lives in one of them.
    const machineDirs = ["/opt/homebrew/bin", "/usr/local/bin"].filter((dir) => existsSync(dir));
    const ownBin = join(homedir(), ".local", "bin");
    mkdirSync(ownBin, { recursive: true });
    const shell = join(homedir(), "fake-login-shell");
    const ran = join(homedir(), "login-shell-ran");
    const rcOnlyBin = join(homedir(), "rc-only", "bin");
    writeFileSync(shell, `#!/bin/sh\n: > '${ran}'\nprintf '__OMB_PATH__%s' '${rcOnlyBin}'\n`);
    chmodSync(shell, 0o755);

    const saved = { PATH: process.env.PATH, SHELL: process.env.SHELL, VITEST: process.env.VITEST };
    const restore = (key: keyof typeof saved) => {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    };
    try {
      // A bare PATH, as the fixture has, so only discovery could add a dir.
      process.env.PATH = join(homedir(), "bare-path");
      process.env.SHELL = shell;
      delete process.env.VITEST;

      // Control: unsealed, the product scans both. This is the leak.
      delete process.env.OMB_TEST_SEALED_PATH;
      resetPathCacheForTests();
      expect(augmentedPath().split(delimiter)).toEqual(expect.arrayContaining(machineDirs));
      await vi.waitFor(() => expect(augmentedPath().split(delimiter)).toContain(rcOnlyBin), { timeout: 10_000 });
      rmSync(ran);

      process.env.OMB_TEST_SEALED_PATH = "1";
      resetPathCacheForTests();
      const sealed = augmentedPath().split(delimiter);
      for (const dir of machineDirs) expect(sealed).not.toContain(dir);
      // Its own home is still where a test plants a CLI for it to find.
      expect(sealed).toContain(ownBin);
      // The unsealed probe above landed well inside this; the sealed one never starts.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(existsSync(ran)).toBe(false);
      expect(augmentedPath().split(delimiter)).not.toContain(rcOnlyBin);
    } finally {
      delete process.env.OMB_TEST_SEALED_PATH;
      restore("PATH");
      restore("SHELL");
      restore("VITEST");
      resetPathCacheForTests();
    }
  });

  it("skips known dirs that do not exist", () => {
    resetPathCacheForTests();
    const parts = augmentedPath().split(delimiter);
    // temp home: .volta was never created, so it must not appear
    expect(parts).not.toContain(join(homedir(), ".volta", "bin"));
  });

  it.skipIf(process.platform !== "win32")("finds Antigravity installed after launch", () => {
    const previous = process.env.LOCALAPPDATA;
    const localAppData = mkdtempSync(join(tmpdir(), "omb-localappdata-"));
    try {
      process.env.LOCALAPPDATA = localAppData;
      const agyBin = join(localAppData, "agy", "bin");
      mkdirSync(agyBin, { recursive: true });
      resetPathCacheForTests();
      expect(augmentedPath().split(delimiter)).toContain(agyBin);
    } finally {
      if (previous === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = previous;
      resetPathCacheForTests();
      rmSync(localAppData, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")("finds Docker Desktop's bin dir (#2117)", () => {
    const previous = process.env.ProgramFiles;
    const programFiles = mkdtempSync(join(tmpdir(), "omb-programfiles-"));
    try {
      process.env.ProgramFiles = programFiles;
      const dockerBin = join(programFiles, "Docker", "Docker", "resources", "bin");
      mkdirSync(dockerBin, { recursive: true });
      resetPathCacheForTests();
      expect(augmentedPath().split(delimiter)).toContain(dockerBin);
    } finally {
      if (previous === undefined) delete process.env.ProgramFiles;
      else process.env.ProgramFiles = previous;
      resetPathCacheForTests();
      rmSync(programFiles, { recursive: true, force: true });
    }
  });

  it("finds a Kimi install after launch with an unchanged Windows process PATH", () => {
    const platform = process.platform;
    const previousExt = process.env.PATHEXT;
    const bin = join(homedir(), ".kimi-code", "bin");
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      process.env.PATHEXT = ".cmd;.exe";
      resetPathCacheForTests();
      expect(findCliCandidates("kimi-fixture")).toEqual([]);
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "kimi-fixture.cmd"), "@echo off\n");
      resetPathCache();
      expect(findCliCandidates("kimi-fixture")).toContain(join(bin, "kimi-fixture.cmd"));
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
      if (previousExt === undefined) delete process.env.PATHEXT;
      else process.env.PATHEXT = previousExt;
      resetPathCacheForTests();
      rmSync(bin, { recursive: true, force: true });
    }
  });

  // MOCA-272: OMB installs Cursor from Settings with cursor.com's Windows
  // script, which puts cursor-agent.* (and `agent` copies) in
  // %LOCALAPPDATA%\cursor-agent and adds that to the user PATH — which a
  // running app never sees. Simulated so it runs on every platform.
  it("finds Cursor installed after launch on Windows", () => {
    const realPlatform = process.platform;
    const previous = { LOCALAPPDATA: process.env.LOCALAPPDATA, PATHEXT: process.env.PATHEXT };
    const localAppData = mkdtempSync(join(tmpdir(), "omb-localappdata-"));
    try {
      Object.defineProperty(process, "platform", { value: "win32" });
      process.env.LOCALAPPDATA = localAppData;
      // The simulated Windows platform still has the host's case-sensitive filesystem.
      process.env.PATHEXT = ".com;.exe;.bat;.cmd";
      const cursorDir = join(localAppData, "cursor-agent");
      mkdirSync(join(cursorDir, "versions", "2026.09.28-64d2043"), { recursive: true });
      for (const name of ["cursor-agent.cmd", "cursor-agent.ps1", "agent.cmd", "agent.ps1"]) writeFileSync(join(cursorDir, name), "@echo off\n");
      resetPathCacheForTests();
      expect(augmentedPath().split(delimiter)).toContain(cursorDir);
      expect(findCliCandidates("cursor-agent").map((path) => path.toLowerCase())).toContain(join(cursorDir, "cursor-agent.cmd").toLowerCase());
    } finally {
      Object.defineProperty(process, "platform", { value: realPlatform });
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      resetPathCacheForTests();
      rmSync(localAppData, { recursive: true, force: true });
    }
  });
});

describe("userHome / harnessHome", () => {
  const realPlatform = process.platform;
  const setPlatform = (value: NodeJS.Platform) => {
    Object.defineProperty(process, "platform", { value, configurable: true });
  };

  afterEach(() => {
    setPlatform(realPlatform);
  });

  it("prefers HOME off Windows and USERPROFILE on Windows", () => {
    setPlatform("linux");
    expect(userHome({ HOME: "/home/alice", USERPROFILE: "C:\\Users\\alice" })).toBe("/home/alice");
    setPlatform("win32");
    expect(userHome({ HOME: "/home/alice", USERPROFILE: "C:\\Users\\alice" })).toBe("C:\\Users\\alice");
  });

  it("falls back through the other variable to homedir", () => {
    setPlatform("linux");
    expect(userHome({ USERPROFILE: "/home/alice" })).toBe("/home/alice");
    setPlatform("win32");
    expect(userHome({ HOME: "C:\\Users\\alice" })).toBe("C:\\Users\\alice");
    expect(userHome({})).toBe(homedir());
  });

  it("puts each harness's state directory under the user home", () => {
    expect(harnessHome("qwen", { HOME: "/home/alice" })).toBe(join("/home/alice", ".qwen"));
    expect(harnessHome("codex", { HOME: "/home/alice" })).toBe(join("/home/alice", ".codex"));
  });
});

// Windows CLI resolution — spawn(cli) alone finds nothing on Windows (no
// PATHEXT in libuv, no #!, and a .cmd throws outright since Node's
// CVE-2024-27980 fix). Fixtures are the two real npm shim shapes.
const winOnly = describe.skipIf(process.platform !== "win32");

// the exact bytes npm writes for a CLI whose bin is a native binary
const EXE_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
"%dp0%\\node_modules\\pkg\\bin\\ombfake.exe"   %*
`;

// ...and for one whose bin is a node script (the "_prog" dance)
const JS_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pkg\\bin\\ombfake.js" %*
`;

// ...and npm's own npm.cmd / npx.cmd, which Node's installer puts beside
// node.exe with CRLF endings: the CLI entry sits in a variable, next to a
// helper script
const npmLauncher = (name: "npm" | "npx") => {
  const upper = name.toUpperCase();
  return `:: Created by npm, please don't edit manually.
@ECHO OFF

SETLOCAL

SET "NODE_EXE=%~dp0\\node.exe"
IF NOT EXIST "%NODE_EXE%" (
  SET "NODE_EXE=node"
)

SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"
SET "${upper}_CLI_JS=%~dp0\\node_modules\\npm\\bin\\${name}-cli.js"
FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (
  SET "NPM_PREFIX_${upper}_CLI_JS=%%F\\node_modules\\npm\\bin\\${name}-cli.js"
)
IF EXIST "%NPM_PREFIX_${upper}_CLI_JS%" (
  SET "${upper}_CLI_JS=%NPM_PREFIX_${upper}_CLI_JS%"
)

"%NODE_EXE%" "%${upper}_CLI_JS%" %*
`.replaceAll("\n", "\r\n");
};

describe("resolveCli", () => {
  it.skipIf(process.platform === "win32")("is identity off Windows — the kernel already resolves PATH and #!", () => {
    expect(resolveCli("claude", ["-p", "hi"])).toEqual({ command: "claude", args: ["-p", "hi"] });
  });
});

winOnly("resolveCli (Windows)", () => {
  let dir: string;
  const onPath = () => {
    process.env.OMB_EXTRA_PATH = dir;
    resetPathCacheForTests();
  };
  const shimWith = (name: string, body: string, target: string, targetBody: string) => {
    writeFileSync(join(dir, name), body);
    mkdirSync(join(dir, "node_modules", "pkg", "bin"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "pkg", "bin", target), targetBody);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omb-shim-"));
  });
  afterEach(async () => {
    delete process.env.OMB_EXTRA_PATH;
    resetPathCacheForTests();
    // These tests spawn the shims out of this directory; a just-exited one can
    // still be holding it for a beat after the call returns.
    await removeTempDir(dir);
  });

  it("parses an npm .cmd shim down to the .exe it wraps", () => {
    shimWith("ombfake.cmd", EXE_SHIM, "ombfake.exe", "MZ-not-really");
    onPath();
    expect(resolveCli("ombfake", ["-p", "hi"])).toEqual({
      command: join(dir, "node_modules", "pkg", "bin", "ombfake.exe"),
      args: ["-p", "hi"],
    });
  });

  it("resolves Hermes' generated Python fallback without running cmd.exe", () => {
    const python = join(dir, "python.exe");
    writeFileSync(python, "MZ-not-really");
    const code = "import base64; exec(base64.b64decode('cHJpbnQoMSk='))";
    writeFileSync(join(dir, "hermes.cmd"), `@echo off\r\n"${python}" -I -c "${code}" %*\r\n`);
    onPath();
    expect(resolveCli("hermes", ["acp", "--model", "a&b"])).toEqual({
      command: python,
      args: ["-I", "-c", code, "acp", "--model", "a&b"],
    });
  });

  it("uses the supplied PATH and PATHEXT without depending on the app environment", () => {
    shimWith("ombfake.cmd", EXE_SHIM, "ombfake.exe", "MZ-not-really");
    expect(resolveCli("ombfake", ["acp"], { Path: dir, PATHEXT: ".CMD" })).toEqual({
      command: join(dir, "node_modules", "pkg", "bin", "ombfake.exe"),
      args: ["acp"],
    });
    onPath();
    expect(resolveCli("ombfake", [], { PATH: "", PATHEXT: ".CMD" })).toEqual({ command: "ombfake", args: [] });
  });

  it("parses an npm .cmd shim down to `node <cli.js>`, never the shim's own node.exe", async () => {
    shimWith("ombfake.cmd", JS_SHIM, "ombfake.js", "console.log('js target ' + process.argv.slice(2).join(','));\n");
    onPath();
    const r = resolveCli("ombfake", ["-p", "hi"]);
    expect(r.args).toEqual([join(dir, "node_modules", "pkg", "bin", "ombfake.js"), "-p", "hi"]);
    expect(r.command.toLowerCase()).toMatch(/node\.exe$/);
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(r.command, r.args, (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(stdout.trim()).toBe("js target -p,hi");
  });

  it.each(["npm", "npx"] as const)("parses npm's own %s.cmd down to `node <cli.js>`, not its prefix helper", async (name) => {
    writeFileSync(join(dir, `${name}.cmd`), npmLauncher(name));
    const bin = join(dir, "node_modules", "npm", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "npm-prefix.js"), "console.log('prefix helper');\n");
    writeFileSync(join(bin, `${name}-cli.js`), `console.log('${name} entry ' + process.argv.slice(2).join(','));\n`);
    onPath();
    const r = resolveCli(name, ["-y", "mcp-remote"]);
    expect(r.args).toEqual([join(bin, `${name}-cli.js`), "-y", "mcp-remote"]);
    expect(r.command.toLowerCase()).toMatch(/node\.exe$/);
    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(r.command, r.args, (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(stdout.trim()).toBe(`${name} entry -y,mcp-remote`);
  });

  it("prefers the PATHEXT hit over the extensionless sibling npm installs beside it", () => {
    shimWith("ombfake.cmd", EXE_SHIM, "ombfake.exe", "MZ-not-really");
    writeFileSync(join(dir, "ombfake"), "#!/bin/sh\n# the POSIX shim — unrunnable here\n");
    onPath();
    expect(resolveCli("ombfake", []).command).toBe(join(dir, "node_modules", "pkg", "bin", "ombfake.exe"));
  });

  it("runs a #!node script through node — Windows has no shebang support", async () => {
    const script = join(dir, "ombfake-cli.ts");
    writeFileSync(script, "#!/usr/bin/env node\nconsole.log('shebang ' + process.argv.slice(2).join(','));\n");
    const r = resolveCli(script, ["a", "b"]);
    expect(r.command.toLowerCase()).toMatch(/node(\.exe)?$/);
    expect(r.args).toEqual([script, "a", "b"]);

    const stdout = await new Promise<string>((resolve, reject) =>
      execFile(r.command, r.args, (err, out) => (err ? reject(err) : resolve(out))),
    );
    expect(stdout.trim()).toBe("shebang a,b");
  });

  it("never crosses the no-shell boundary for an unparseable shim", () => {
    const shim = join(dir, "ombfake.cmd");
    writeFileSync(shim, "@ECHO OFF\ncustom-launcher %*\n");
    onPath();
    const payload = JSON.stringify({
      mcpServers: {
        ogb: {
          command: "C:\\Program Files\\nodejs\\node.exe",
          args: ["a b", "%PATH%", "x&y|z", "q^r", "<in>out"],
          env: { TOK: 'he said "hi"' },
        },
      },
    });
    const resolved = resolveCli("ombfake", ["--mcp-config", payload]);
    expect(resolved.command.toLowerCase()).toBe(shim.toLowerCase());
    expect(resolved.args).toEqual(["--mcp-config", payload]);
  });

  it("hands an unknown CLI back untouched so spawn reports its own ENOENT", () => {
    onPath();
    expect(resolveCli("definitely-not-installed", ["-p"])).toEqual({
      command: "definitely-not-installed",
      args: ["-p"],
    });
  });
});

describe("splitCliString", () => {
  it("splits wrapper command + fixed args, honoring quotes", () => {
    expect(splitCliString("/usr/local/bin/ag claude agp")).toEqual(["/usr/local/bin/ag", "claude", "agp"]);
    expect(splitCliString('"/opt/my tools/cli" --flag with space')).toEqual(["/opt/my tools/cli", "--flag", "with", "space"]);
    expect(splitCliString("claude")).toEqual(["claude"]);
    expect(splitCliString("  ")).toEqual([]);
  });

  it("strips quotes from a lone quoted path — the spaced-path case", () => {
    // a user quoting a path with spaces pastes ONE token; the quotes must
    // not survive into the spawn, or every turn dies ENOENT on a filename
    // that literally contains quote characters
    expect(splitCliString('"/opt/my tools/claude"')).toEqual(["/opt/my tools/claude"]);
  });
});

describe("resolveCli with wrapper commands", () => {
  posixIt("puts wrapper subcommands BEFORE invocation args", () => {
    const resolved = resolveCli("/usr/local/bin/ag claude agp", ["--help"]);
    expect(resolved.command).toBe("/usr/local/bin/ag");
    expect(resolved.args).toEqual(["claude", "agp", "--help"]);
  });

  posixIt("strips quotes from a single-token quoted path", () => {
    expect(resolveCli('"/opt/my tools/claude"', ["--help"])).toEqual({
      command: "/opt/my tools/claude",
      args: ["--help"],
    });
  });

  posixIt("keeps an EXISTING unquoted spaced path whole — what the candidates list emits", () => {
    const bin = join(homedir(), ".local", "bin");
    mkdirSync(bin, { recursive: true });
    // simulate "/Applications/My Tools/claude": a real file at a spaced path
    const spacedDir = join(bin, "omb space dir");
    mkdirSync(spacedDir, { recursive: true });
    const spaced = join(spacedDir, "myclaude");
    writeFileSync(spaced, "#!/bin/sh\n");
    expect(resolveCli(spaced, ["--version"])).toEqual({
      command: spaced,
      args: ["--version"],
    });
    // a NONEXISTENT spaced string still splits (wrapper interpretation)
    expect(resolveCli(join(spacedDir, "nope two words"), ["--version"])).toEqual({
      command: join(bin, "omb"),
      args: ["space", "dir/nope", "two", "words", "--version"],
    });
  });
});

describe("registerPathDir", () => {
  afterEach(() => resetPathCacheForTests());

  it("puts an app-managed directory ahead of PATH once it exists, and survives a rescan", () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-registered-path-"));
    const missing = join(dir, "not-yet");
    try {
      registerPathDir(missing, "ahead");
      expect(augmentedPath().split(delimiter)).not.toContain(missing);
      mkdirSync(missing);
      resetPathCache();
      expect(augmentedPath().split(delimiter)[0]).toBe(missing);
      registerPathDir(missing, "ahead");
      expect(augmentedPath().split(delimiter).filter((d) => d === missing)).toHaveLength(1);
      // A copy not chosen to run goes after every other place, once.
      registerPathDir(missing, "fallback");
      expect(augmentedPath().split(delimiter).at(-1)).toBe(missing);
      expect(augmentedPath().split(delimiter).filter((d) => d === missing)).toHaveLength(1);
      unregisterPathDir(missing);
      expect(augmentedPath().split(delimiter)).not.toContain(missing);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// P1-18: detection is visible. Every place searched is reported with what it
// gave; fnm and pnpm global installs are searched. A fixture HOME and a bare
// PATH keep this machine's own installs out of every assertion.
describe("detectCli (P1-18)", () => {
  const saved = { PATH: process.env.PATH, PNPM_HOME: process.env.PNPM_HOME, FNM_DIR: process.env.FNM_DIR, SHELL: process.env.SHELL };
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(homedir(), "detect-"));
    process.env.PATH = join(home, "bare-path");
    delete process.env.PNPM_HOME;
    delete process.env.FNM_DIR;
    resetPathCacheForTests();
  });
  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetPathCacheForTests();
    rmSync(home, { recursive: true, force: true });
    rmSync(join(homedir(), ".local", "share", "fnm"), { recursive: true, force: true });
  });

  const fakeBinary = (dir: string, name: string, body = "echo fixture 1.0.0") => {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };

  posixIt("finds a binary under an fnm node version and one under $PNPM_HOME, and lists every place searched", () => {
    const fnmBin = join(homedir(), ".local", "share", "fnm", "node-versions", "v22.1.0", "installation", "bin");
    const fnmCli = fakeBinary(fnmBin, "omb-detect-cli");
    const pnpmHome = join(home, "pnpm-home");
    process.env.PNPM_HOME = pnpmHome;
    const pnpmCli = fakeBinary(pnpmHome, "omb-detect-cli");
    resetPathCache();

    const { places, chosen } = detectCli("omb-detect-cli");
    const found = places.filter((place) => place.result === "found");
    expect(found.map((place) => place.path)).toEqual(expect.arrayContaining([fnmCli, pnpmCli]));
    expect(found.find((place) => place.path === pnpmCli)).toMatchObject({ kind: "known", place: pnpmHome, label: "pnpm global ($PNPM_HOME)" });
    expect(found.find((place) => place.path === fnmCli)).toMatchObject({ kind: "known", place: fnmBin, label: "fnm (node v22.1.0)" });
    // The first one found is what a turn runs; the other says why it is not.
    expect(chosen).toBe(found[0]!.path);
    expect(found[1]!.reason).toContain(`${chosen} comes first`);
    // Every other place is listed too, with why it gave nothing.
    expect(places.find((place) => place.place === join(home, "bare-path"))).toMatchObject({ kind: "path", result: "no-folder", reason: "This folder does not exist." });
    expect(places.find((place) => place.place === join(homedir(), ".volta", "bin"))).toMatchObject({ kind: "known", result: "no-folder" });
    expect(places.find((place) => place.kind === "login-shell")).toMatchObject({ result: "skipped", reason: expect.stringContaining("earlier place") });
    for (const place of places.filter((place) => place.result !== "found")) expect(place.reason).toBeTruthy();
    // And what is found is also what a spawn finds.
    expect(findCliCandidates("omb-detect-cli")).toEqual(found.map((place) => place.path));
  });

  posixIt("reports an existing folder without the binary as not found", () => {
    mkdirSync(join(homedir(), ".bun", "bin"), { recursive: true });
    const { places, chosen } = detectCli("omb-detect-cli");
    expect(chosen).toBeNull();
    expect(places.find((place) => place.place === join(homedir(), ".bun", "bin"))).toMatchObject({ result: "not-found", reason: "No omb-detect-cli here." });
  });

  posixIt("reports a binary the owner set as set by you, and searches nothing else", () => {
    const own = fakeBinary(join(home, "own"), "anything");
    expect(detectCli(own, { setByYou: true })).toMatchObject({
      chosen: own,
      places: [{ kind: "set-by-you", label: "set by you", result: "found", path: own, reason: null }],
    });
    expect(detectCli(join(home, "own", "missing"), { setByYou: true }).places).toEqual([
      expect.objectContaining({ kind: "set-by-you", result: "not-found", reason: "No file at this path." }),
    ]);
  });

  posixIt("asks the login shell once, by name, and puts what it finds on PATH", async () => {
    const rcOnly = fakeBinary(join(home, "rc-only"), "omb-detect-cli");
    const shell = fakeBinary(join(home, "shells"), "login", `printf '__OMB_CMD__omb-detect-cli=${rcOnly}\\n__OMB_CMD__omb-missing=\\n'`);
    process.env.SHELL = shell;
    expect(detectCli("omb-detect-cli").places.find((place) => place.kind === "login-shell")).toMatchObject({ result: "skipped", reason: expect.stringContaining("Not asked yet") });

    const lookup = await lookUpInLoginShell(["omb-detect-cli", "omb-missing"]);
    expect(lookup).toMatchObject({ outcome: "answered", found: { "omb-detect-cli": rcOnly, "omb-missing": null } });
    const { places, chosen } = detectCli("omb-detect-cli");
    expect(chosen).toBe(rcOnly);
    expect(places.find((place) => place.kind === "login-shell")).toMatchObject({ place: shell, result: "found", path: rcOnly, reason: null });
    expect(places.find((place) => place.kind === "path" && place.path === rcOnly)).toMatchObject({ label: "found by your login shell" });
    expect(detectCli("omb-missing").places.find((place) => place.kind === "login-shell")).toMatchObject({ result: "not-found", reason: "command -v omb-missing found nothing." });
  });

  posixIt("gives up on a login shell that hangs, and says so", async () => {
    process.env.SHELL = fakeBinary(join(home, "shells"), "hang", "exec /bin/sleep 30");
    const started = Date.now();
    const lookup = await lookUpInLoginShell(["omb-detect-cli"], 500);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(lookup).toMatchObject({ outcome: "timed-out" });
    expect(detectCli("omb-detect-cli").places.find((place) => place.kind === "login-shell")).toMatchObject({
      result: "timed-out", reason: expect.stringContaining("did not answer within 0.5 seconds"),
    });
  });
});
