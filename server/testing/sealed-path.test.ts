// No test can reach an engine CLI installed on this computer (setup.ts,
// sealed-path.ts). Checked against this machine's own install: a developer's
// global `claude` or `codex` (beside node, in Homebrew, anywhere on PATH)
// must not be found by any built-in engine's default command.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { basename, delimiter, dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { BUILT_IN_DRIVERS } from "../drivers/builtIn.ts";
import { augmentedPath, findCliCandidates, locateCli, SEALED_PATH_MARKER, splitCliString } from "../env-path.ts";
import { removeTempDir } from "./cleanup.ts";
import { ENGINE_CLI_NAMES, isEngineCli, sealedDir, sealedNodePath } from "./sealed-path.ts";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Each built-in engine's default command word: what an instance with the
 * default config spawns. */
const defaultCommands = () => BUILT_IN_DRIVERS.flatMap((driver) => {
  const cli = (driver.defaultConfig() as { cli?: unknown }).cli;
  const word = typeof cli === "string" ? splitCliString(cli)[0] : undefined;
  return word ? [{ kind: driver.driverKind, word }] : [];
});

describe("sealed engine PATH for tests", () => {
  it("names every built-in engine's default command", () => {
    for (const { kind, word } of defaultCommands()) {
      expect(ENGINE_CLI_NAMES, `${kind} runs ${word}`).toContain(word);
    }
  });

  it("finds no engine CLI outside this repository for any engine's default config", () => {
    expect(process.env.OMB_TEST_SEALED_PATH).toBe("1");
    for (const { kind, word } of defaultCommands()) {
      const found = [...findCliCandidates(word), locateCli(word)].filter((path): path is string => Boolean(path));
      const outside = found.filter((path) => relative(REPO, path).startsWith(".."));
      expect(outside, `${kind} resolves ${word} outside the repo`).toEqual([]);
    }
    for (const dir of augmentedPath().split(delimiter).filter((entry) => entry && existsSync(entry))) {
      expect(readdirSync(dir).filter((entry) => isEngineCli(entry)), dir).toEqual([]);
    }
  });

  it("keeps node itself reachable for the fakes' shebang", () => {
    const [mark, dir, ...rest] = sealedNodePath().split(delimiter);
    expect(basename(mark!)).toBe(SEALED_PATH_MARKER);
    expect(rest).toEqual([]);
    expect(readdirSync(dir!).filter((entry) => isEngineCli(entry))).toEqual([]);
    expect(readdirSync(dir!).some((entry) => /^node(\.exe)?$/i.test(entry))).toBe(true);
  });

  it("keeps a server started with a fresh environment sealed by the PATH it is given", () => {
    // As the e2e tests start a server: only HOME and PATH, no
    // OMB_TEST_SEALED_PATH, no VITEST. Its discovery must still find no
    // engine on this machine (Homebrew, the login shell, beside node).
    const home = mkdtempSync(join(tmpdir(), "omb-sealed-child-"));
    const script = [
      `const { findCliCandidates, augmentedPath } = await import(${JSON.stringify(pathToFileURL(join(REPO, "server", "env-path.ts")).href)});`,
      `const names = JSON.parse(process.argv[1]);`,
      `process.stdout.write(JSON.stringify({ found: names.flatMap((name) => findCliCandidates(name)), path: augmentedPath() }));`,
    ].join("\n");
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script, JSON.stringify(ENGINE_CLI_NAMES)], {
      env: { HOME: home, USERPROFILE: home, PATH: sealedNodePath(), ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
      encoding: "utf8",
    });
    rmSync(home, { recursive: true, force: true });
    expect(run.status, run.stderr).toBe(0);
    const { found, path } = JSON.parse(run.stdout) as { found: string[]; path: string };
    expect(found).toEqual([]);
    for (const dir of path.split(delimiter).filter((entry) => entry && existsSync(entry))) {
      expect(readdirSync(dir).filter((entry) => isEngineCli(entry)), dir).toEqual([]);
    }
  });

  it("mirrors a folder that holds an engine CLI without it, and keeps every other folder as it is", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-sealed-path-test-"));
    try {
      const withEngine = join(scratch, "with-engine");
      const without = join(scratch, "without");
      for (const dir of [withEngine, without]) {
        mkdirSync(dir);
        writeFileSync(join(dir, "tool"), "");
      }
      writeFileSync(join(withEngine, process.platform === "win32" ? "claude.cmd" : "claude"), "");
      expect(sealedDir(without)).toBe(without);
      const mirror = sealedDir(withEngine, join(scratch, "mirrors"));
      expect(mirror).not.toBe(withEngine);
      expect(readdirSync(mirror)).toEqual(["tool"]);
    } finally {
      await removeTempDir(scratch);
    }
  });
});
