import { afterEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as procs from "../../procs.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { CustomAcpDriver } from "./custom.ts";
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
    expect(snapshot.unconfirmed).toBe(reason === "timed out" ? "no-answer" : undefined);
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

it("does not call a custom agent's slow version command a failed one", async () => {
  const probe = vi.spyOn(procs, "execCli");
  const instance = await CustomAcpDriver.create({ instanceId: "custom", displayName: undefined, environment: {}, enabled: true,
    config: CustomAcpDriver.decodeConfig({ cli: "fixture-agent", version: { command: "fixture-version", args: [] } }) });
  try {
    probe.mockImplementation((_cli, _args, _options, callback) => callback(Object.assign(new Error("slow"), { killed: true, signal: "SIGTERM" }), "", ""));
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable", unconfirmed: "no-answer", reason: expect.stringContaining("did not answer in time") });
    probe.mockImplementation((_cli, _args, _options, callback) => callback(Object.assign(new Error("bad"), { code: 1 }), "", ""));
    expect(await instance.snapshot()).not.toHaveProperty("unconfirmed");
  } finally { await instance.dispose(); }
});

it("knows which Kimi models run on the Kimi login", async () => {
  const home = mkdtempSync(join(tmpdir(), "omb-kimi-providers-"));
  const env = { HOME: home, USERPROFILE: home, KIMI_CODE_HOME: home };
  try {
    // Without a config file only Kimi's own models are known to need it.
    expect(kimiUsesOwnSignIn("kimi-code/k3", env)).toBe(true);
    expect(kimiUsesOwnSignIn("mine/some-model", env)).toBe(false);
    const row = (model: string, provider: string) => [`[models."${model}"]`, `provider = "${provider}"`, ""];
    writeFileSync(join(home, "config.toml"), [
      ...row("mine/some-model", "mine"), ...row("kimi-code/k3", "managed:kimi-code"), ...row("keyed", "managed:keyed"),
      ...row("bare", "managed:bare"), ...row("inline-key", "flat"), ...row("inline-login", "flat-login"), ...row("gone", "nowhere"),
      "[models.unnamed]", 'model = "x"', "",
      "[providers]", 'flat = { type = "openai", api_key = "fixture" }', 'flat-login = { type = "kimi", api_key = "", oauth = { key = "k" } }', "",
      "[providers.mine]", 'type = "openai"', 'api_key = "fixture"', "",
      '[providers."managed:kimi-code"]', 'type = "kimi"', 'api_key = ""', "",
      '[providers."managed:kimi-code".oauth]', 'storage = "file"', "",
      '[providers."managed:keyed"]', 'api_key = "fixture"', 'oauth = { key = "k" }', "",
      '[providers."managed:bare"]', 'type = "kimi"', "",
    ].join("\n"));
    for (const model of ["kimi-code/k3", "inline-login", "kimi-code/kimi-for-coding"]) expect(kimiUsesOwnSignIn(model, env), model).toBe(true);
    for (const model of ["mine/some-model", "keyed", "bare", "inline-key", "gone", "unnamed", "not-listed"]) expect(kimiUsesOwnSignIn(model, env), model).toBe(false);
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
