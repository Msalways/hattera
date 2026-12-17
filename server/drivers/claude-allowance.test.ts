// A test or fixture copy of Hattera never reads the owner's macOS keychain;
// the owner's real server on macOS still does. No server starts here, and
// `security` is never spawned: execFile is a spy.
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile,
}));

import { isTestCopy } from "../test-copy.ts";
import { claudeAllowance, claudeDefaultSource, readDarwinClaudeKeychain } from "./claude-allowance.ts";

const ACCOUNT_HOME = userInfo().homedir;
const realPlatform = process.platform;

function pretendPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

afterEach(() => {
  Object.defineProperty(process, "platform", { value: realPlatform, configurable: true });
  vi.unstubAllEnvs();
  execFile.mockReset();
});

describe("isTestCopy", () => {
  it("is a copy when the harness says so, whatever HOME is", () => {
    expect(isTestCopy({ OMB_TEST_HARNESS: "1", HOME: "/Users/owner" }, "/Users/owner")).toBe(true);
  });

  it("is a copy when HOME is not the login account's home", () => {
    expect(isTestCopy({ HOME: join(tmpdir(), "omb-test-home-x") }, "/Users/owner")).toBe(true);
  });

  it("is the owner's server when HOME is the account's home, or unset", () => {
    expect(isTestCopy({ HOME: "/Users/owner" }, "/Users/owner")).toBe(false);
    expect(isTestCopy({ HOME: "/Users/owner/" }, "/Users/owner")).toBe(false);
    expect(isTestCopy({}, "/Users/owner")).toBe(false);
    // Only "1" is the harness's statement.
    expect(isTestCopy({ OMB_TEST_HARNESS: "0", HOME: "/Users/owner" }, "/Users/owner")).toBe(false);
  });

  it("compares real paths, so a symlinked HOME to the account's home is the owner's", () => {
    const root = mkdtempSync(join(process.env.HOME!, "omb-test-copy-"));
    const real = join(root, "owner");
    mkdirSync(real);
    symlinkSync(real, join(root, "link"));
    expect(isTestCopy({ HOME: join(root, "link") }, real)).toBe(false);
  });

  it("is a copy when the account's home is unknown", () => {
    expect(isTestCopy({ HOME: "/Users/owner" }, null)).toBe(true);
  });
});

describe("claudeDefaultSource", () => {
  it("never wires the keychain reader into a test copy on darwin", () => {
    expect(claudeDefaultSource("darwin", { HOME: join(tmpdir(), "omb-test-home-x") })).toEqual({});
    expect(claudeDefaultSource("darwin", { HOME: ACCOUNT_HOME, OMB_TEST_HARNESS: "1" })).toEqual({});
  });

  it("wires the keychain reader into the owner's server on darwin", () => {
    expect(claudeDefaultSource("darwin", { HOME: ACCOUNT_HOME }).readClaudeKeychain).toBe(readDarwinClaudeKeychain);
  });

  it("never wires it off darwin", () => {
    expect(claudeDefaultSource("linux", { HOME: ACCOUNT_HOME })).toEqual({});
    expect(claudeDefaultSource("win32", {})).toEqual({});
  });
});

describe("claudeAllowance.defaultSource on darwin", () => {
  it("has no keychain reader in this test process (temporary HOME from the Vitest setup)", () => {
    pretendPlatform("darwin");
    expect(process.env.HOME).not.toBe(ACCOUNT_HOME);
    expect(claudeAllowance.defaultSource?.()).toEqual({});
  });

  it("has no keychain reader under OMB_TEST_HARNESS=1, even with the account's own HOME", () => {
    pretendPlatform("darwin");
    vi.stubEnv("HOME", ACCOUNT_HOME);
    vi.stubEnv("OMB_TEST_HARNESS", "1");
    expect(claudeAllowance.defaultSource?.()).toEqual({});
  });

  it("keeps the keychain reader for the owner's real server", () => {
    pretendPlatform("darwin");
    vi.stubEnv("HOME", ACCOUNT_HOME);
    vi.stubEnv("OMB_TEST_HARNESS", undefined);
    expect(claudeAllowance.defaultSource?.()).toEqual({ readClaudeKeychain: readDarwinClaudeKeychain });
  });
});

describe("readDarwinClaudeKeychain", () => {
  it("never spawns `security` in a test copy, even when called directly", async () => {
    pretendPlatform("darwin");
    await expect(readDarwinClaudeKeychain("Claude Code-credentials")).resolves.toBeNull();
    expect(execFile).not.toHaveBeenCalled();
  });

  it("asks `security` for the owner's real server on darwin", async () => {
    pretendPlatform("darwin");
    vi.stubEnv("HOME", ACCOUNT_HOME);
    vi.stubEnv("OMB_TEST_HARNESS", undefined);
    execFile.mockImplementation((_file, _args, _options, callback) => callback(null, "{}"));
    await expect(readDarwinClaudeKeychain("Claude Code-credentials")).resolves.toBe("{}");
    expect(execFile).toHaveBeenCalledWith("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], expect.any(Object), expect.any(Function));
  });
});
