// Which copy of an engine's CLI Hattera runs is a recorded choice, not a side
// effect of PATH order (engine updates, fix 1). The owner's own copy wins
// unless Hattera installed its copy because none other existed, or the owner
// chose Hattera's. Fake CLIs under a temporary folder only: nothing here
// touches this machine's real engines or PATH.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { appCopyChoice, chooseEngineCopy, isAppCopy } from "./engine-copies.ts";
import { registerEnginesBinDir } from "./engine-install.ts";
import { detectCli, locateCli, resetPathCache, resetPathCacheForTests } from "./env-path.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const NAME = "hfakecodex";

describe.skipIf(process.platform === "win32")("which copy of an engine runs", () => {
  let root: string;
  let dataDir: string;
  let terminalBin: string;
  let savedPath: string | undefined;
  const slotDir = () => join(dataDir, "tools", "engines", NAME);
  const fake = (path: string, version: string) => {
    writeFileSync(path, `#!/bin/sh\necho "codex-cli ${version}"\n`);
    chmodSync(path, 0o755);
  };
  /** A verified slot of Hattera's own copy, as engine-install.ts lays it out. */
  const appSlot = (uuid: string, version: string, active: boolean) => {
    const bin = join(slotDir(), uuid, "bin");
    mkdirSync(bin, { recursive: true });
    fake(join(bin, NAME), version);
    if (active) writeFileSync(join(slotDir(), "active.json"), JSON.stringify({ version: uuid }));
    return bin;
  };
  const runs = () => execFileSync(locateCli(NAME)!, ["--version"]).toString().trim();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "omb-engine-copies-"));
    dataDir = join(root, "data");
    terminalBin = join(root, "terminal-bin");
    mkdirSync(terminalBin, { recursive: true });
    savedPath = process.env.PATH;
    process.env.PATH = `${terminalBin}:/usr/bin:/bin`;
    resetPathCacheForTests();
  });
  afterEach(async () => {
    process.env.PATH = savedPath;
    resetPathCacheForTests();
    await removeTempDir(root);
  });

  it("follows the owner's copy: app slot 0.9.0 beside a PATH copy updated from 1.0.0 to 2.0.0", () => {
    fake(join(terminalBin, NAME), "1.0.0");
    appSlot("11111111-2222-3333-4444-555555555555", "0.9.0", true);
    registerEnginesBinDir(dataDir);
    expect(runs()).toBe("codex-cli 1.0.0");
    // The owner runs `npm i -g` or `codex update` in Terminal, then "Check again".
    fake(join(terminalBin, NAME), "2.0.0");
    resetPathCache();
    expect(runs()).toBe("codex-cli 2.0.0");
    expect(detectCli(NAME).chosen).toBe(join(terminalBin, NAME));
    expect(appCopyChoice(dataDir, NAME)).toBeNull();
  });

  it("keeps an install whose only copy is Hattera's working, and records why it runs", () => {
    const bin = appSlot("11111111-2222-3333-4444-555555555555", "0.9.0", true);
    registerEnginesBinDir(dataDir);
    expect(runs()).toBe("codex-cli 0.9.0");
    expect(appCopyChoice(dataDir, NAME)?.reason).toBe("only-copy");
    expect(isAppCopy(join(bin, NAME), dataDir)).toBe(true);
    // A copy the owner installs later does not silently replace the one
    // Hattera installed and updates; the owner chooses it.
    fake(join(terminalBin, NAME), "1.0.0");
    resetPathCache();
    expect(runs()).toBe("codex-cli 0.9.0");
    chooseEngineCopy(dataDir, NAME, "own");
    expect(runs()).toBe("codex-cli 1.0.0");
    chooseEngineCopy(dataDir, NAME, "app");
    expect(runs()).toBe("codex-cli 0.9.0");
    expect(appCopyChoice(dataDir, NAME)?.reason).toBe("owner");
  });

  it("removes old slots at boot, keeping the active one and any the owner set as a CLI", () => {
    appSlot("aaaaaaaa-0000-0000-0000-000000000001", "0.7.0", false);
    const chosen = appSlot("aaaaaaaa-0000-0000-0000-000000000002", "0.8.0", false);
    appSlot("aaaaaaaa-0000-0000-0000-000000000003", "0.9.0", true);
    registerEnginesBinDir(dataDir, { keep: [join(chosen, NAME)] });
    expect(existsSync(join(slotDir(), "aaaaaaaa-0000-0000-0000-000000000001"))).toBe(false);
    expect(existsSync(join(slotDir(), "aaaaaaaa-0000-0000-0000-000000000002"))).toBe(true);
    expect(existsSync(join(slotDir(), "aaaaaaaa-0000-0000-0000-000000000003"))).toBe(true);
    expect(runs()).toBe("codex-cli 0.9.0");
  });
});
