// Contract tests for the bring-your-own ACP driver. The scripted fake ACP
// CLI stands in for "any agent that speaks ACP over stdio" — exactly the
// promise the driver makes to users.
import { chmodSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderInstance } from "../../contracts.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import { checkAcpLaunch, CustomAcpDriver } from "./custom.ts";
import { removeTempDir } from "../../testing/cleanup.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

describe("CustomAcpDriver config", () => {
  it("teaches instead of ENOENT when the command is missing or blank", async () => {
    expect(() => CustomAcpDriver.decodeConfig({})).toThrow(/Set CLI|config\.json/);
    expect(() => CustomAcpDriver.decodeConfig({ cli: "   " })).toThrow(/<your-agent> acp/);
    // registry uses defaultConfig() verbatim when the entry has no config —
    // create() must reject with the same teaching message, never spawn ""
    await expect(
      CustomAcpDriver.create({
        instanceId: "custom-blank",
        displayName: undefined,
        environment: {},
        enabled: true,
        config: CustomAcpDriver.defaultConfig(),
      }),
    ).rejects.toThrow(/<your-agent> acp/);
  });

  it("keeps a real command verbatim, wrapper strings included", () => {
    expect(CustomAcpDriver.decodeConfig({ cli: "fx acp", fullAuto: true })).toMatchObject({
      cli: "fx acp",
      fullAuto: true,
    });
  });

  it("advertises the custom rail, multi-instance, and the passthrough model", () => {
    expect(CustomAcpDriver.metadata).toMatchObject({
      access: "custom",
      supportsMultipleInstances: true,
    });
    expect(CustomAcpDriver.models).toEqual({
      default: "agent-default",
      options: [{ id: "agent-default", label: "Agent default", ownChoice: true }],
    });
    // no install descriptor: there is nothing generic to install
    expect(CustomAcpDriver.install).toBeUndefined();
  });
});

describe("CustomAcpDriver turns (fake CLI)", () => {
  let instance: ProviderInstance;
  let recorder: EventRecorder;
  let scratch: string;

  const create = async (environment: Record<string, string> = {}) => {
    instance = await CustomAcpDriver.create({
      instanceId: "custom-test",
      displayName: "Custom Test",
      environment,
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    recorder = recordEvents(instance.adapter);
  };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-custom-acp-test-"));
  });

  afterEach(async () => {
    delete process.env.FAKE_ACP_MODE;
    delete process.env.FAKE_ACP_DUMP;
    delete process.env.XAI_API_KEY;
    recorder?.stop();
    await instance?.dispose();
    await removeTempDir(scratch);
  });

  it("runs a full turn through an arbitrary ACP CLI with canonical events", async () => {
    await create();
    const { turnId } = await instance.adapter.sendTurn({ threadId: "t-custom", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const types = recorder.events.map((e) => e.type);
    expect(types).toEqual([
      "turn.started",
      "session.started",
      "content.delta",
      "item.completed", // assistant text
      "item.started", // tool tc-1
      "item.completed", // tool tc-1 done
      "thread.token-usage.updated",
      "turn.completed",
    ]);
    expect(recorder.events.every((e) => e.turnId === turnId && e.provider === "customAcp")).toBe(true);
    const text = recorder.events.find((e) => e.type === "item.completed" && (e as { itemType?: string }).itemType === "assistant_text")!;
    expect((text as { text?: string }).text).toBe("hello from fake acp");
    expect(recorder.events.at(-1)).toMatchObject({ type: "turn.completed", ok: true });
  });

  it("passes instance env to the child but strips foreign provider keys", async () => {
    process.env.XAI_API_KEY = "xai-should-not-leak";
    const dump = join(scratch, "dump.json");
    process.env.FAKE_ACP_DUMP = dump;
    await create({ MY_AGENT_TOKEN: "tok-123" });
    await instance.adapter.sendTurn({ threadId: "t-custom-env", text: "hi" });
    await recorder.until((e) => e.type === "turn.completed");

    const seen = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string | undefined> };
    expect(seen.env.MY_AGENT_TOKEN).toBe("tok-123");
    // deny-by-default credential hygiene: a custom CLI never inherits
    // another provider's billing key
    expect(seen.env.XAI_API_KEY).toBeUndefined();
  });

  it("reports available with a working CLI and no sign-in requirement", async () => {
    await create();
    const snapshot = await instance.snapshot();
    expect(snapshot).toMatchObject({ state: "available" });
  });
});

describe("an owner's own agent (Add provider)", () => {
  let scratch: string;
  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-custom-acp-own-"));
  });
  afterEach(async () => {
    delete process.env.FAKE_ACP_DUMP;
    await removeTempDir(scratch);
  });

  it("keeps the command, its arguments and its version command apart", () => {
    expect(CustomAcpDriver.decodeConfig({ cli: "/opt/My Agent/agent", args: ["acp", "--flag value"], version: { command: "agent-version", args: [] } }))
      .toMatchObject({ cli: "/opt/My Agent/agent", args: ["acp", "--flag value"], version: { command: "agent-version", args: [] } });
    expect(() => CustomAcpDriver.decodeConfig({ cli: "a", args: "acp" })).toThrow(/list of strings/);
    expect(() => CustomAcpDriver.decodeConfig({ cli: "a", version: { command: "" , args: [] } })).toThrow(/version command/);
  });

  it("never runs the agent's command line with --version: with no version command it only looks the command up", async () => {
    const dump = join(scratch, "dump.json");
    const instance = await CustomAcpDriver.create({ instanceId: "own-a", displayName: "Own", enabled: true,
      environment: { FAKE_ACP_DUMP: dump }, config: CustomAcpDriver.decodeConfig({ cli: FAKE_CLI, args: ["acp"] }) });
    try {
      expect(await instance.snapshot()).toEqual({ state: "available", version: null, authenticated: true });
      expect(existsSync(dump)).toBe(false);
    } finally { await instance.dispose(); }
    const missing = await CustomAcpDriver.create({ instanceId: "own-b", displayName: "Own", enabled: true, environment: {},
      config: CustomAcpDriver.decodeConfig({ cli: join(scratch, "no-such-agent"), args: ["acp"] }) });
    try { expect(await missing.snapshot()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("isn't installed") }); }
    finally { await missing.dispose(); }
  });

  it("asks its version through the version command it was given", async () => {
    const instance = await CustomAcpDriver.create({ instanceId: "own-c", displayName: "Own", enabled: true, environment: {},
      config: CustomAcpDriver.decodeConfig({ cli: FAKE_CLI, args: ["acp"], version: { command: FAKE_CLI, args: ["--version"] } }) });
    try { expect(await instance.snapshot()).toMatchObject({ state: "available", version: "fake-acp 1.0.0" }); }
    finally { await instance.dispose(); }
  });

  it("runs turns with its own arguments and in the folder the owner fixed", async () => {
    const dump = join(scratch, "dump.json");
    const instance = await CustomAcpDriver.create({ instanceId: "own-d", displayName: "Own", enabled: true, environment: { FAKE_ACP_DUMP: dump },
      config: CustomAcpDriver.decodeConfig({ cli: FAKE_CLI, args: ["acp", "two words"], workspace: scratch }) });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "t-own", text: "hi", cwd: tmpdir() });
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      const seen = JSON.parse(readFileSync(dump, "utf8")) as { argv: string[]; cwd?: string };
      expect(seen.argv).toEqual(["acp", "two words"]);
    } finally { recorder.stop(); await instance.dispose(); }
  });

  it("Test launch reports the agent's ACP initialize answer and stops it", async () => {
    expect(await checkAcpLaunch({ command: FAKE_CLI, args: ["acp"], cwd: scratch, environment: { FAKE_ACP_AGENT_NAME: "Fixture agent", FAKE_ACP_AGENT_VERSION: "2.3.4" } }))
      .toEqual({ ok: true, agent: { name: "Fixture agent", version: "2.3.4" }, protocolVersion: 1, authMethods: ["cached_token"] });
    expect(await checkAcpLaunch({ command: FAKE_CLI, args: [], cwd: scratch, environment: { FAKE_ACP_MODE: "exit-early" } }))
      .toMatchObject({ ok: false, error: expect.stringContaining("exited") });
    expect(await checkAcpLaunch({ command: FAKE_CLI, args: [], cwd: scratch, environment: { FAKE_ACP_MODE: "hang-initialize" }, timeoutMs: 500 }))
      .toMatchObject({ ok: false, error: expect.stringContaining("did not answer") });
    expect(await checkAcpLaunch({ command: join(scratch, "missing"), args: [], cwd: scratch, environment: {} }))
      .toMatchObject({ ok: false, error: expect.stringContaining("isn't installed") });
  });
});
