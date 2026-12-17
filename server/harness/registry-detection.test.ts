// P1-18 acceptance: the engines list carries a detection report per engine,
// naming every place its binary was looked for and why each gave nothing,
// with the version check's reason on the binary a turn runs. Every binary is
// a fake under the test's own HOME, with a bare PATH, so nothing on this
// machine takes part.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KimiAgentDriver } from "../drivers/acp/kimi.ts";
import { createOpenCodeDriver } from "../drivers/acp/opencode-go.ts";
import { resetPathCache, resetPathCacheForTests } from "../env-path.ts";
import * as procs from "../procs.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { ProviderRegistry } from "./registry.ts";

const posix = describe.skipIf(process.platform === "win32");

/** Machine-wide install folders discovery scans once the run's seal is
 * lifted (env-path.ts knownPlaces). */
const MACHINE_DIRS = ["/opt/homebrew/bin", "/usr/local/bin"];

posix("registry detection report (P1-18)", () => {
  const saved = { PATH: process.env.PATH, PNPM_HOME: process.env.PNPM_HOME, FNM_DIR: process.env.FNM_DIR, SHELL: process.env.SHELL, OMB_TEST_SEALED_PATH: process.env.OMB_TEST_SEALED_PATH };
  let home: string;
  let registry: ProviderRegistry | null = null;

  beforeEach(() => {
    // Discovery as the product runs it ($PNPM_HOME, the login shell), so the
    // run's seal (testing/setup.ts) is lifted. That brings in this machine's
    // own install folders: a real `opencode` there would be found and its
    // version checked, so refuse to run rather than start it.
    const installed = MACHINE_DIRS.map((dir) => join(dir, "opencode")).filter((path) => existsSync(path));
    if (installed.length) throw new Error(`this machine has ${installed.join(", ")}: these detection tests would run it, so they do not run here`);
    delete process.env.OMB_TEST_SEALED_PATH;
    home = mkdtempSync(join(homedir(), "registry-detect-"));
    process.env.PATH = join(home, "bare-path");
    delete process.env.PNPM_HOME;
    delete process.env.FNM_DIR;
    resetPathCacheForTests();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await registry?.disposeAll();
    registry = null;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetPathCacheForTests();
    rmSync(home, { recursive: true, force: true });
    rmSync(join(homedir(), ".local", "share", "fnm"), { recursive: true, force: true });
  });

  const fakeBinary = (dir: string, name: string, body: string) => {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  };
  const catalog = async () => ({ default: "fixture/one", options: [{ id: "fixture/one", label: "One" }] });

  it("finds the engine under fnm and pnpm global, uses the first, and lists every place searched", async () => {
    const fnmCli = fakeBinary(join(homedir(), ".local", "share", "fnm", "node-versions", "v22.1.0", "installation", "bin"), "opencode", "echo opencode 1.2.3");
    process.env.PNPM_HOME = join(home, "pnpm");
    const pnpmCli = fakeBinary(process.env.PNPM_HOME, "opencode", "echo opencode 1.2.3");
    resetPathCache();
    const driver = createOpenCodeDriver(catalog);
    registry = new ProviderRegistry([driver]);
    await registry.load({ opencode: { driver: driver.driverKind } });

    const [row] = await registry.describe();
    expect(row!.snapshot).toMatchObject({ state: "available", version: "opencode 1.2.3" });
    const report = row!.detection!;
    expect(report).toMatchObject({ cli: "opencode", setByYou: false });
    const found = report.places.filter((place) => place.result === "found").map((place) => place.path);
    expect(found).toEqual(expect.arrayContaining([fnmCli, pnpmCli]));
    expect(report.chosen).toBe(found[0]);
    expect(report.places.find((place) => place.place === join(home, "bare-path"))).toMatchObject({ result: "no-folder" });
    expect(report.places.every((place) => place.result === "found" && place.path === report.chosen ? place.reason === null : Boolean(place.reason))).toBe(true);
  });

  it("names the binary and the timeout when the version check hangs, and the engine is unavailable", async () => {
    const hanging = fakeBinary(join(home, "own"), "kimi-hangs", "exec /bin/sleep 60");
    registry = new ProviderRegistry([KimiAgentDriver]);
    await registry.load({ kimi: { driver: KimiAgentDriver.driverKind, config: { cli: hanging } } });

    const [row] = await registry.describe();
    expect(row!.snapshot.state).toBe("unavailable");
    expect(row!.snapshot.reason).toContain(`\`${hanging}\` version check timed out after 8 seconds`);
    expect(row!.detection).toMatchObject({
      cli: hanging,
      setByYou: true,
      chosen: hanging,
      places: [{ kind: "set-by-you", label: "set by you", result: "found", path: hanging, reason: expect.stringContaining("timed out after 8 seconds") }],
    });
  }, 30_000);

  it("names the resolved path when a bare name times out", async () => {
    const found = fakeBinary(join(homedir(), ".local", "share", "fnm", "node-versions", "v22.1.0", "installation", "bin"), "opencode", "exit 0");
    resetPathCache();
    vi.spyOn(procs, "execCli").mockImplementation((_cli, _args, _options, callback) => {
      callback(Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" }), "", "");
    });
    const driver = createOpenCodeDriver(catalog);
    registry = new ProviderRegistry([driver]);
    await registry.load({ opencode: { driver: driver.driverKind } });

    const [row] = await registry.describe();
    expect(row!.snapshot).toMatchObject({ state: "unavailable", reason: expect.stringContaining(`\`opencode\` (${found}) version check timed out after 30 seconds`) });
    expect(row!.detection!.places.find((place) => place.path === found)!.reason).toBe(row!.snapshot.reason);
  });

  it("uses a binary the owner pointed at, and the report says it was set by you", async () => {
    const own = fakeBinary(join(home, "own"), "my-opencode", "echo opencode 9.9.9");
    const driver = createOpenCodeDriver(catalog);
    registry = new ProviderRegistry([driver]);
    await registry.load({ opencode: { driver: driver.driverKind, config: { cli: own } } });

    const [row] = await registry.describe();
    expect(row!.snapshot).toMatchObject({ state: "available", version: "opencode 9.9.9" });
    expect(row!.detection).toMatchObject({ setByYou: true, chosen: own, places: [{ kind: "set-by-you", result: "found", path: own, reason: null }] });
  });

  it("asks the login shell once per detection pass, only for binaries nothing else found", async () => {
    const rcOnly = fakeBinary(join(home, "rc-only"), "opencode", "echo opencode 2.0.0");
    const calls = join(home, "shell-calls");
    process.env.SHELL = fakeBinary(join(home, "shells"), "login", `echo "$@" >> '${calls}'\nprintf '__OMB_CMD__opencode=${rcOnly}\\n'`);
    const driver = createOpenCodeDriver(catalog);
    registry = new ProviderRegistry([driver]);
    await registry.load({ a: { driver: driver.driverKind }, b: { driver: driver.driverKind } });
    const before = await registry.describe();
    expect(before[0]!.snapshot.state).toBe("unavailable");
    expect(before[0]!.detection!.places.find((place) => place.kind === "login-shell")).toMatchObject({ result: "skipped" });

    await registry.detect();
    const after = await registry.describe();
    expect(after.map((row) => row.snapshot.state)).toEqual(["available", "available"]);
    expect(after[0]!.detection).toMatchObject({ chosen: rcOnly });
    expect(after[0]!.detection!.places.find((place) => place.kind === "login-shell")).toMatchObject({ result: "found", path: rcOnly });
    // One shell for both instances, and none once every binary is found.
    await registry.detect();
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(calls, "utf8").match(/hattera opencode/g)).toHaveLength(1);
  });

  it("has no report for an engine without a binary", async () => {
    registry = new ProviderRegistry([makeFakeDriver().driver]);
    await registry.load({ a: { driver: "fake" } });
    expect((await registry.describe())[0]!.detection).toBeUndefined();
  });
});
