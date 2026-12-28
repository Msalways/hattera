import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  assertSafeCliArgv,
  describeSpawnFailure,
  estimatedWindowsCommandLineChars,
  recordStartedElsewhere,
  setCliProcessRecorder,
  spawnCli,
  WINDOWS_SAFE_COMMAND_LINE_CHARS,
} from "./procs.ts";

describe("Windows CLI argument safety", () => {
  it.skipIf(process.platform !== "win32")("resolves a CLI using the child environment's PATH", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-child-path-"));
    try {
      writeFileSync(join(dir, "npm.js"), "console.log('isolated-npm');\n");
      writeFileSync(join(dir, "npm.cmd"), '@echo off\r\nnode "%~dp0\\npm.js" %*\r\n');
      const output = await new Promise<string>((resolve, reject) => {
        const child = spawnCli("npm", ["--version"], { env: { ...process.env, PATH: dir }, stdio: ["pipe", "pipe", "pipe"] });
        let stdout = "";
        child.stdin.end();
        child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
        child.once("error", reject);
        child.once("close", (code) => code === 0 ? resolve(stdout.trim()) : reject(new Error(`fixture npm exited ${code}`)));
      });
      expect(output).toBe("isolated-npm");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("accepts ordinary launches", () => {
    const resolved = { command: "agy.exe", args: ["--model", "gemini-3.1-pro-high"] };
    expect(estimatedWindowsCommandLineChars(resolved)).toBeLessThan(WINDOWS_SAFE_COMMAND_LINE_CHARS);
    expect(() => assertSafeCliArgv(resolved, "win32")).not.toThrow();
  });

  it("rejects a prompt-sized argv before CreateProcess can fail opaquely", () => {
    const resolved = { command: "agy.exe", args: ["--print", "x".repeat(40_000)] };
    expect(() => assertSafeCliArgv(resolved, "win32")).toThrow(
      /pass large prompts through stdin or a file/,
    );
    try {
      assertSafeCliArgv(resolved, "win32");
    } catch (error) {
      expect((error as NodeJS.ErrnoException).code).toBe("ENAMETOOLONG");
    }
  });

  it("does not impose the Windows limit on other platforms", () => {
    const resolved = { command: "agy", args: ["--print", "x".repeat(40_000)] };
    expect(() => assertSafeCliArgv(resolved, "linux")).not.toThrow();
  });

  it("turns ENAMETOOLONG into an actionable message without echoing argv", () => {
    const error = Object.assign(new Error("private prompt contents"), { code: "ENAMETOOLONG" });
    const failure = describeSpawnFailure(error, "agy");
    expect(failure).toEqual({
      message: "`agy` received too much launch data for Windows; update this provider or pass its prompt through stdin/a file",
      setup: false,
    });
    expect(failure.message).not.toContain("private prompt contents");
  });
});

describe("a process that another one of Hattera's started", () => {
  it.each([true, false])("is recorded with its folder, and as ended with what is known of what it started (%s)", (treeKnown) => {
    const seen: unknown[] = [];
    setCliProcessRecorder({ spawned: (child, spawn) => {
      seen.push(spawn);
      child.once("exit", (code, _signal, known) => { seen.push([code, known]); });
    } });
    try {
      const gone = recordStartedElsewhere(4_000_000, "/work");
      expect(seen).toMatchObject([{ pid: 4_000_000, cwd: "/work" }]);
      gone(treeKnown);
      expect(seen[1]).toEqual([null, treeKnown]);
    } finally { setCliProcessRecorder(null); }
  });
});

describe("spawn ENOENT", () => {
  const enoent = () => Object.assign(new Error("spawn codex ENOENT"), { code: "ENOENT" });

  it("names a missing working folder instead of blaming the install (MOCA-309)", () => {
    const missing = join(mkdtempSync(join(tmpdir(), "omb-procs-")), "deleted-project");
    expect(describeSpawnFailure(enoent(), "/home/u/.openmausbot/tools/npm/bin/codex", missing)).toEqual({
      message: `This chat's working folder no longer exists: ${missing}. Choose another folder in the bot's settings, or create it again.`,
      setup: false,
    });
  });

  it("still reports a missing CLI when the working folder exists", () => {
    const failure = describeSpawnFailure(enoent(), "codex", tmpdir());
    expect(failure).toEqual({ message: "`codex` isn't installed, or isn't on this app's PATH", setup: true });
    expect(describeSpawnFailure(enoent(), "codex")).toEqual(failure);
  });

  it("really is what node reports for a missing cwd", async () => {
    const missing = join(mkdtempSync(join(tmpdir(), "omb-procs-")), "gone");
    const error = await new Promise<NodeJS.ErrnoException>((resolve) => {
      spawn(process.execPath, ["--version"], { cwd: missing }).once("error", resolve);
    });
    expect(error.code).toBe("ENOENT");
    expect(describeSpawnFailure(error, process.execPath, missing).setup).toBe(false);
  });
});

// A process of its own does what the server does as it ends, with a CLI that
// ignores its closed input and SIGTERM, as a stuck engine does.
describe.skipIf(process.platform === "win32")("a CLI that will not stop", () => {
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const STUBBORN = 'process.on("SIGTERM", () => {}); process.stdin.resume(); console.log("up"); setInterval(() => {}, 1000);';

  async function ending(how: string): Promise<{ pid: number; code: number | null; ms: number }> {
    const parent = spawn(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", `
import { spawnCli, stopLiveClis } from ${JSON.stringify(new URL("./procs.ts", import.meta.url).href)};
const child = spawnCli(process.execPath, ["-e", ${JSON.stringify(STUBBORN)}], { stdio: ["pipe", "pipe", "pipe"] });
child.stdout.once("data", async () => { console.log(child.pid); child.stdin.end(); ${how} });`], { stdio: ["ignore", "pipe", "inherit"] });
    const started = Date.now();
    let out = "";
    parent.stdout.on("data", (chunk) => { out += chunk; });
    const code = await new Promise<number | null>((resolve) => parent.once("close", resolve));
    return { pid: Number(out.trim()), code, ms: Date.now() - started };
  }

  it("is waited for and then killed before the process ends", async () => {
    const { pid, code, ms } = await ending("await stopLiveClis(); process.exitCode = 76; process.exit();");
    expect(code).toBe(76);
    expect(pid).toBeGreaterThan(1);
    expect(alive(pid)).toBe(false);
    // Inside the 6 s a shutdown gives its cleanup (graceful-shutdown.ts).
    expect(ms).toBeLessThan(6_000);
  }, 20_000);

  it("is killed even when the process ends without waiting", async () => {
    const { pid, code } = await ending("process.exit(76);");
    expect(code).toBe(76);
    expect(pid).toBeGreaterThan(1);
    await expect.poll(() => alive(pid), { timeout: 5_000 }).toBe(false);
  }, 20_000);
});
