import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as procs from "../../procs.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { KimiAgentDriver, kimiUsesOwnSignIn } from "./kimi.ts";
import { createOpenCodeDriver } from "./opencode-go.ts";

afterEach(() => vi.restoreAllMocks());

it.each([
  [{ code: "ENOENT" }, "isn't installed, or isn't on this app's PATH"],
  [{ code: "EACCES" }, "isn't executable"],
  [{ killed: true, signal: "SIGTERM" }, "timed out"],
  [{ code: 1 }, "version check failed"],
  [{ code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", killed: true }, "version check failed"],
  [null, "returned no version"],
])("does not call every failed version probe a missing CLI: %j", async (failure, reason) => {
  vi.spyOn(procs, "execCli").mockImplementation((_cli, _args, _opts, callback) => {
    callback(failure ? Object.assign(new Error("private stderr must not be displayed"), failure) : null, "", "");
  });
  const instance = await KimiAgentDriver.create({ instanceId: "fixture", displayName: undefined, environment: {}, enabled: true, config: { cli: "kimi", fullAuto: false } });
  try {
    const snapshot = await instance.snapshot();
    expect(snapshot.state).toBe("unavailable");
    expect(snapshot.reason).toContain(reason);
    expect(snapshot.reason).not.toContain("private stderr");
    // Only a CLI that was too slow leaves it open whether it works.
    expect(snapshot.unconfirmed).toBe(reason === "timed out" ? true : undefined);
  } finally { await instance.dispose(); }
});

it("detects a newly installed and then signed-in fake Kimi without recreating the driver", async () => {
  const home = mkdtempSync(join(tmpdir(), "omb-kimi-detection-"));
  const cli = join(home, "fake-kimi.cjs");
  const kimiHome = join(home, ".kimi-code");
  const instance = await KimiAgentDriver.create({
    instanceId: "fixture", displayName: undefined, enabled: true,
    environment: { HOME: home, USERPROFILE: home, KIMI_CODE_HOME: kimiHome },
    config: { cli: `${JSON.stringify(process.execPath)} ${JSON.stringify(cli)}`, fullAuto: false },
  });
  try {
    expect((await instance.snapshot()).state).toBe("unavailable");
    writeFileSync(cli, "console.log('kimi-fixture 1.0.0');\n");
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: false, version: "kimi-fixture 1.0.0" });
    mkdirSync(join(kimiHome, "credentials"), { recursive: true });
    writeFileSync(join(kimiHome, "credentials", "kimi-code.json"), "{}");
    expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
  } finally {
    await instance.dispose();
    await removeTempDir(home);
  }
});

it("knows which Kimi models run on the Kimi login", async () => {
  const home = mkdtempSync(join(tmpdir(), "omb-kimi-providers-"));
  const env = { HOME: home, USERPROFILE: home, KIMI_CODE_HOME: home };
  try {
    expect(kimiUsesOwnSignIn("mine/some-model", env)).toBe(true);
    writeFileSync(join(home, "config.toml"), [
      '[models."mine/some-model"]', 'provider = "mine"', 'model = "some-model"', "",
      '[models."kimi-code/k3"]', 'provider = "managed:kimi-code"', "",
      '[models.byname]', "provider = 'oauthy'", "",
      "[providers.mine]", 'type = "openai"', 'api_key = "fixture"', "",
      '[providers."managed:kimi-code"]', 'type = "kimi"', "",
      "[providers.oauthy]", 'type = "kimi"', "", "[providers.oauthy.oauth]", 'storage = "file"', "",
    ].join("\n"));
    expect(kimiUsesOwnSignIn("mine/some-model", env)).toBe(false);
    expect(kimiUsesOwnSignIn("kimi-code/k3", env)).toBe(true);
    expect(kimiUsesOwnSignIn("byname", env)).toBe(true);
    expect(kimiUsesOwnSignIn("not-listed", env)).toBe(true);
  } finally { await removeTempDir(home); }
});

it("lets OpenCode use the installer's 30-second version probe allowance", async () => {
  const probe = vi.spyOn(procs, "execCli").mockImplementation((_cli, _args, options, callback) => {
    expect(options.timeout).toBe(30_000);
    callback(null, "opencode 1.19.0", "");
  });
  const driver = createOpenCodeDriver(async () => ({ default: "opencode/test-free", options: [{ id: "opencode/test-free", label: "Test" }] }));
  const instance = await driver.create({ instanceId: "opencode", displayName: "OpenCode", environment: {}, enabled: true, config: driver.defaultConfig() });
  try {
    expect(await instance.snapshot()).toMatchObject({ state: "available", version: "opencode 1.19.0" });
    expect(probe).toHaveBeenCalled();
  } finally { await instance.dispose(); }
});
