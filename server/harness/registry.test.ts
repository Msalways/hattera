// The registry's contract is forward/backward compatibility: a config
// written by a newer or differently-built app must load as an
// unavailable shadow, never crash the fleet. These tests pin that.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ModelCatalog, ProviderSnapshot } from "../contracts.ts";
import { activeEngineBinDir } from "../engine-install.ts";
import { resetPathCacheForTests } from "../env-path.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { nodeOnlyDir } from "../testing/sealed-path.ts";
import { makeFakeDriver } from "../testing/fake-driver.ts";
import { ProviderRegistry } from "./registry.ts";

describe("ProviderRegistry", () => {
  it("coalesces concurrent account probes across discovery callers and keeps other accounts independent", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    await registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const probe = vi.fn(async () => { await gate; return { state: "available" as const, version: "slow" }; });
    registry.get("a")!.snapshot = probe;
    const direct = registry.snapshot("a"), anotherBot = registry.snapshot("a", true), picker = registry.describe();
    expect(probe).toHaveBeenCalledTimes(1);
    expect(await anotherBot).toMatchObject({ state: "unavailable", unconfirmed: "no-answer", reason: expect.stringContaining("Checking") });
    expect((await registry.snapshot("b")).state).toBe("available");
    release();
    await Promise.all([direct, anotherBot, picker]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect((await registry.snapshot("a", true)).version).toBe("slow");
    expect(probe).toHaveBeenCalledTimes(1);
    registry.get("a")!.snapshot = vi.fn(async () => ({ state: "available" as const, authenticated: false }));
    expect((await registry.snapshot("a")).authenticated).toBe(false);
    expect((await registry.snapshot("a", true)).authenticated).toBe(false);
    await registry.disposeAll();
  });

  it("tells its snapshot listener each fresh read of a live instance, so a new engine version is seen (model facts, rule 5)", async () => {
    const seen: string[] = [];
    const registry = new ProviderRegistry([makeFakeDriver().driver], { onSnapshot: (instanceId, snapshot) => seen.push(`${instanceId}@${snapshot.version}`) });
    await registry.load({ a: { driver: "fake" } });
    await registry.snapshot("a");
    registry.get("a")!.snapshot = async () => ({ state: "available" as const, version: "2.0.0" });
    await registry.snapshot("a");
    // A cached read is not a fresh one.
    await registry.snapshot("a", true);
    expect(seen).toEqual(["a@0.0.0-fake", "a@2.0.0"]);
    await registry.disposeAll();
  });

  it("expires discovery health and invalidates it when an account is replaced", async () => {
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(1000);
      const registry = new ProviderRegistry([makeFakeDriver().driver]);
      await registry.load({ a: { driver: "fake" } });
      const probe = vi.fn(async () => ({ state: "unavailable" as const, reason: "account signed out" }));
      await registry.snapshot("a");
      registry.get("a")!.snapshot = probe;
      clock.mockReturnValue(1001);
      expect((await registry.snapshot("a", true)).state).toBe("available");
      expect(probe).not.toHaveBeenCalled();
      clock.mockReturnValue(9001);
      expect((await registry.snapshot("a", true)).state).toBe("available");
      expect((await registry.snapshot("a", true)).state).toBe("unavailable");
      expect(probe).toHaveBeenCalledTimes(1);
      await registry.load({ a: { driver: "fake", displayName: "Replacement account" } });
      expect((await registry.snapshot("a")).state).toBe("available");
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      registry.get("a")!.snapshot = async () => { await gate; return { state: "unavailable", reason: "expired account" }; };
      clock.mockReturnValue(18_000);
      expect((await registry.snapshot("a", true)).state).toBe("available");
      clock.mockReturnValue(50_002);
      expect(await registry.snapshot("a", true)).toMatchObject({ state: "unavailable", unconfirmed: "no-answer", reason: expect.stringContaining("Checking") });
      release();
      expect((await registry.snapshot("a")).state).toBe("unavailable");
      // The clock is set back: the kept answer is not fresh for as long as that.
      clock.mockReturnValue(1000);
      expect(await registry.snapshot("a", true)).toMatchObject({ unconfirmed: "no-answer" });
      await registry.disposeAll();
    } finally { clock.mockRestore(); }
  });

  it("cannot let an old in-flight account probe overwrite a replacement's health", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    await registry.load({ a: { driver: "fake" } });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    registry.get("a")!.snapshot = async () => { await gate; return { state: "unavailable", reason: "old account" }; };
    const old = registry.snapshot("a");
    await registry.load({ a: { driver: "fake", displayName: "New account" } });
    expect((await registry.snapshot("a")).state).toBe("available");
    release(); await old;
    expect(registry.lastSnapshot("a")?.state).toBe("available");
    expect((await registry.snapshot("a", true)).state).toBe("available");
    await registry.disposeAll();
  });

  it("does not answer a snapshot asked for after an update with a read started before it (S6)", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    await registry.load({ a: { driver: "fake" } });
    const instance = registry.get("a")!;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    instance.snapshot = async () => { await gate; return { state: "available", version: "1.0.0" }; };
    const before = registry.snapshot("a");
    // The update finishes while that read is still running.
    instance.snapshot = async () => ({ state: "available", version: "2.0.0" });
    registry.engineChanged(["a"]);
    expect((await registry.snapshot("a")).version).toBe("2.0.0");
    release();
    expect((await before).version).toBe("1.0.0");
    // The older read, landing last, does not overwrite the newer one.
    expect(registry.lastSnapshot("a")?.version).toBe("2.0.0");
    expect((await registry.snapshot("a", true)).version).toBe("2.0.0");
    await registry.disposeAll();
  });

  describe("a program that just worked and is not found", () => {
    const GONE = { state: "unavailable" as const, reason: "`tool` CLI not found" };
    const HERE = { state: "available" as const, version: "2.0.0" };
    const start = async (answers: readonly ProviderSnapshot[], withProgram = true) => {
      const fake = makeFakeDriver();
      if (withProgram) fake.driver.defaultConfig = () => ({ cli: "tool" });
      const registry = new ProviderRegistry([fake.driver], { lookAgainMs: [1, 1, 1] });
      await registry.load({ a: { driver: "fake" } });
      const left = [...answers];
      const probe = vi.fn(async () => (left.length > 1 ? left.shift()! : left[0]!));
      registry.get("a")!.snapshot = probe;
      return { registry, probe };
    };

    it("is looked for again before it counts as missing: an update puts the new one there", async () => {
      const { registry, probe } = await start([HERE, GONE, GONE, HERE]);
      await registry.snapshot("a");
      expect(await registry.snapshot("a")).toEqual(HERE);
      expect(probe).toHaveBeenCalledTimes(4);
      // What the router reads never said it was gone.
      expect(registry.lastSnapshot("a")).toEqual(HERE);
      await registry.disposeAll();
    });

    it("is missing when it stays away, and is not waited for at every read", async () => {
      const { registry, probe } = await start([HERE, GONE]);
      await registry.snapshot("a");
      expect(await registry.snapshot("a")).toEqual(GONE);
      expect(probe).toHaveBeenCalledTimes(5);
      expect(await registry.snapshot("a")).toEqual(GONE);
      expect(probe).toHaveBeenCalledTimes(6);
      await registry.disposeAll();
    });

    it("is believed at once when it never worked, has no program, or the engine itself answered", async () => {
      const never = await start([GONE, HERE]);
      expect(await never.registry.snapshot("a")).toEqual(GONE);
      const hosted = await start([HERE, GONE, HERE], false);
      await hosted.registry.snapshot("a");
      expect(await hosted.registry.snapshot("a")).toEqual(GONE);
      for (const said of [{ ...GONE, authenticated: false }, { ...GONE, version: "2.0.0" }, { ...GONE, unconfirmed: "no-answer" as const }]) {
        const { registry, probe } = await start([HERE, said, HERE]);
        await registry.snapshot("a");
        expect(await registry.snapshot("a")).toEqual(said);
        expect(probe).toHaveBeenCalledTimes(2);
        await registry.disposeAll();
      }
      await never.registry.disposeAll();
      await hosted.registry.disposeAll();
    });
  });

  it("refreshes models and retires idle sessions when a snapshot reads a new version, with no explicit refresh", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    await registry.load({ a: { driver: "fake" } });
    const instance = registry.get("a")!;
    const refreshModels = vi.fn(async () => {});
    const retireSessions = vi.fn();
    Object.assign(instance, { refreshModels, retireSessions });
    instance.snapshot = async () => ({ state: "available", version: "1" });
    await registry.snapshot("a");
    await registry.snapshot("a");
    expect(refreshModels).not.toHaveBeenCalled();
    expect(retireSessions).not.toHaveBeenCalled();
    instance.snapshot = async () => ({ state: "available", version: "2" });
    await registry.snapshot("a");
    expect(refreshModels).toHaveBeenCalledTimes(1);
    expect(retireSessions).toHaveBeenCalledTimes(1);
    await registry.disposeAll();
  });

  it.skipIf(process.platform === "win32")("retires sessions when the binary changes at the same path and version", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-registry-binary-"));
    try {
      const cli = join(scratch, "fakebin");
      writeFileSync(cli, "#!/bin/sh\necho 1\n", { mode: 0o755 });
      const fake = makeFakeDriver();
      fake.driver.defaultConfig = () => ({ cli });
      const registry = new ProviderRegistry([fake.driver]);
      await registry.load({ a: { driver: "fake" } });
      const instance = registry.get("a")!;
      const retireSessions = vi.fn();
      Object.assign(instance, { retireSessions });
      await registry.snapshot("a");
      writeFileSync(cli, "#!/bin/sh\n# a reinstalled build\necho 1\n", { mode: 0o755 });
      await registry.snapshot("a");
      expect(retireSessions).toHaveBeenCalledTimes(1);
      await registry.disposeAll();
    } finally { await removeTempDir(scratch); }
  });

  it("does not offer an npm button for a provider without a CLI to verify", async () => {
    const fake = makeFakeDriver();
    Object.assign(fake.driver, { install: { command: { [process.platform]: "npm install -g fixture-api-helper" } } });
    const registry = new ProviderRegistry([fake.driver], { npmAvailable: () => true });
    await registry.load({ a: { driver: "fake" } });
    expect((await registry.describe())[0].install?.server).toBeUndefined();
    expect(await registry.installRuntime("a")).toBe(false);
  });

  it("creates live instances for known drivers", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake", displayName: "Bot A" } });

    const live = registry.get("a");
    expect(live).not.toBeNull();
    expect(live!.driverKind).toBe("fake");
    expect(live!.displayName).toBe("Bot A");
    expect(registry.instances()).toHaveLength(1);
  });

  it("uses defaultConfig when the entry has no config", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });
    // decodeConfig must NOT have been called — defaultConfig() is used verbatim
    expect(fake.decodedConfigs).toHaveLength(0);
    expect(registry.get("a")).not.toBeNull();
  });

  it("reports cli as overridden only when the raw config sets it", async () => {
    // Regression: override detection used to read the DECODED config, whose
    // cli field is always filled in with the driver default — every instance
    // then showed as "custom" though nothing was touched.
    const fake = makeFakeDriver();
    fake.driver.defaultConfig = () => ({ cli: "fakebin" });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({
      untouched: { driver: "fake", config: { other: true } },
      overridden: { driver: "fake", config: { cli: "/opt/fake/custom-bin" } },
      bare: { driver: "fake" },
    });

    const described = Object.fromEntries((await registry.describe()).map((d) => [d.instanceId, d]));
    expect(described.untouched.cli).toBeUndefined();
    expect(described.bare.cli).toBeUndefined();
    expect(described.overridden.cli).toBe("/opt/fake/custom-bin");
    expect(described.untouched.cliDefault).toBe("fakebin");
    expect(described.untouched.access).toBe("subscription");
  });

  it("resolves maintenance commands to the configured CLI or driver default", async () => {
    const fake = makeFakeDriver();
    fake.driver.defaultConfig = () => ({ cli: "fakebin" });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({
      defaulted: { driver: "fake" },
      overridden: { driver: "fake", config: { cli: "/opt/fake/custom-bin" } },
    });

    expect(registry.cliTarget("defaulted")).toEqual({ driverKind: "fake", cli: "fakebin" });
    expect(registry.cliTarget("overridden")).toEqual({ driverKind: "fake", cli: "/opt/fake/custom-bin" });
    expect(registry.cliTarget("missing")).toBeNull();
  });

  it("publishes custom-only access from driver metadata", async () => {
    const fake = makeFakeDriver();
    Object.assign(fake.driver.metadata, { access: "custom" });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ local: { driver: "fake" } });
    const [described] = await registry.describe();
    expect(described.access).toBe("custom");
  });

  it("publishes per-instance API access to Settings and clears it on replacement", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ keyed: { driver: "fake", access: "api" } });
    expect((await registry.describe())[0].access).toBe("api");
    expect(registry.access("keyed")).toBe("api");
    await registry.load({ keyed: { driver: "fake" } });
    expect((await registry.describe())[0].access).toBe("subscription");
  });

  it("keeps an unknown driver as an unavailable shadow instead of failing", async () => {
    const registry = new ProviderRegistry([makeFakeDriver().driver]);
    await registry.load({ mystery: { driver: "from-the-future", displayName: "Tomorrow" } });

    expect(registry.get("mystery")).toBeNull();
    const [described] = await registry.describe();
    expect(described.snapshot.state).toBe("unavailable");
    expect(described.snapshot.reason).toContain("from-the-future");
    expect(described.displayName).toBe("Tomorrow");
    expect(described.models.options).toHaveLength(0);
    expect(registry.cliTarget("mystery")).toEqual({ driverKind: "from-the-future", cli: null });
  });

  it("downgrades a config-decode failure to a shadow with the error as reason", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ broken: { driver: "fake", config: { bad: true } } });

    expect(registry.get("broken")).toBeNull();
    const [described] = await registry.describe();
    expect(described.snapshot).toMatchObject({ state: "unavailable", reason: "fake: bad config" });
  });

  it("downgrades a create() rejection to a shadow without touching siblings", async () => {
    const good = makeFakeDriver({ kind: "good" });
    const flaky = makeFakeDriver({ kind: "flaky", failCreate: "boom at create" });
    const registry = new ProviderRegistry([good.driver, flaky.driver]);
    await registry.load({
      g: { driver: "good" },
      f: { driver: "flaky" },
    });

    expect(registry.get("g")).not.toBeNull();
    expect(registry.get("f")).toBeNull();
    const described = await registry.describe();
    const f = described.find((d) => d.instanceId === "f")!;
    expect(f.snapshot).toMatchObject({ state: "unavailable", reason: "boom at create" });
  });

  it("creates instances concurrently while keeping config order and failure isolation", async () => {
    const first = makeFakeDriver({ kind: "first" });
    const second = makeFakeDriver({ kind: "second" });
    const broken = makeFakeDriver({ kind: "broken", failCreate: "boom at create" });
    // Gate each create on a promise this test controls: "second" is released
    // before "first", so completion order is the reverse of config order.
    const started: string[] = [];
    const release = [first, second, broken].map((handle) => {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      const create = handle.driver.create.bind(handle.driver);
      handle.driver.create = async (input) => {
        started.push(input.instanceId);
        await gate;
        return create(input);
      };
      return open;
    });
    const registry = new ProviderRegistry([first.driver, second.driver, broken.driver]);
    const loading = registry.load({
      first: { driver: "first" },
      second: { driver: "second" },
      broken: { driver: "broken" },
    });
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    let done = false;
    void loading.then(() => (done = true));
    // Every create must be in flight before any gate opens — the serial loop
    // this replaces could not start one while an earlier one was pending.
    await settle();
    expect(started).toEqual(["first", "second", "broken"]);
    expect(done).toBe(false);
    release[1]();
    await settle();
    // A ready instance is usable before the slowest one lands.
    expect(registry.get("second")).not.toBeNull();
    expect(registry.get("first")).toBeNull();
    release[0]();
    release[2]();
    await loading;

    expect(registry.instances().map((i) => i.instanceId)).toEqual(["first", "second"]);
    expect(registry.entries().map((e) => e.instanceId)).toEqual(["first", "second", "broken"]);
    expect(registry.get("broken")).toBeNull();
    const described = Object.fromEntries((await registry.describe()).map((d) => [d.instanceId, d]));
    expect(Object.keys(described)).toEqual(["first", "second", "broken"]);
    expect(described.broken.snapshot).toMatchObject({ state: "unavailable", reason: "boom at create" });
  });

  it("does not bring back an instance disposed while a slower one is still loading", async () => {
    const fast = makeFakeDriver({ kind: "fast" });
    const slow = makeFakeDriver({ kind: "slow" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const create = slow.driver.create.bind(slow.driver);
    slow.driver.create = async (input) => {
      await gate;
      return create(input);
    };
    const registry = new ProviderRegistry([fast.driver, slow.driver]);
    const loading = registry.load({ fast: { driver: "fast" }, slow: { driver: "slow" } });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(registry.get("fast")).not.toBeNull();
    await registry.disposeAll();
    release();
    await loading;
    expect(registry.get("fast")).toBeNull();
    expect(registry.entries().map((e) => e.instanceId)).toEqual(["slow"]);
  });

  // A settings save replaces only the engines it changed: the list the model
  // picker shows must not reorder because one of them was rebuilt.
  it("keeps a replaced instance in its place and adds a new one at the end", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" }, b: { driver: "fake" }, c: { driver: "fake" } });
    const before = registry.get("b");
    await registry.load({ b: { driver: "fake", displayName: "Rebuilt" }, d: { driver: "fake" } });
    expect(registry.entries().map((e) => e.instanceId)).toEqual(["a", "b", "c", "d"]);
    expect(registry.get("b")).not.toBe(before);
    expect(registry.get("b")?.displayName).toBe("Rebuilt");
  });

  it("describe() reports a snapshot() failure as unavailable rather than throwing", async () => {
    const fake = makeFakeDriver({ failSnapshot: "provider probe exploded" });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    const [described] = await registry.describe();
    expect(described.snapshot).toMatchObject({ state: "unavailable", reason: "provider probe exploded" });
  });

  it("forwards a live instance's declared effort levels in describe()", async () => {
    const fake = makeFakeDriver({ effortLevels: ["low", "high"] });
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    const [described] = await registry.describe();
    expect(described.capabilities.effortLevels).toEqual(["low", "high"]);
  });

  it("omits effortLevels from describe() when the driver declares none", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    const [described] = await registry.describe();
    expect(described.capabilities.effortLevels).toBeUndefined();
  });

  it("exposes model-variant support without manufacturing an effort list", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });
    registry.get("a")!.adapter.capabilities.modelVariants = true;
    const [described] = await registry.describe();
    expect(described.capabilities.modelVariants).toBe(true);
    expect(described.capabilities.effortLevels).toBeUndefined();
  });

  it("reports whether an instance supports isolated approval review", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" } });

    expect((await registry.describe())[0].capabilities.approvalReview).toBe(false);
    Object.assign(registry.get("a")!, { reviewPermission: async () => "ok" });
    expect((await registry.describe())[0].capabilities.approvalReview).toBe(true);
  });

  it("refreshes a live model catalog only on an explicit provider action", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });
    const refreshes = { a: 0, b: 0 };
    for (const instanceId of ["a", "b"] as const) {
      const instance = registry.get(instanceId)!;
      const models: ModelCatalog = { default: "", options: [] };
      Object.assign(instance, {
        models,
        refreshModels: async () => {
          refreshes[instanceId] += 1;
          const id = `${instanceId}-${refreshes[instanceId]}`;
          models.default = id;
          models.options = [{ id, label: `Dynamic ${id}` }];
        },
      });
    }

    await registry.refreshModels("a");
    await registry.refreshModels("b");
    const first = Object.fromEntries((await registry.describe()).map((row) => [row.instanceId, row.models]));
    expect(first.a.default).toBe("a-1");
    expect(first.b.default).toBe("b-1");

    await registry.refreshModels("a");
    await registry.refreshModels("b");
    const second = Object.fromEntries((await registry.describe()).map((row) => [row.instanceId, row.models]));
    expect(second.a.default).toBe("a-2");
    expect(second.b.default).toBe("b-2");
    expect(refreshes).toEqual({ a: 2, b: 2 });
  });

  it("disposeAll disposes every live instance and empties the registry", async () => {
    const fake = makeFakeDriver();
    const registry = new ProviderRegistry([fake.driver]);
    await registry.load({ a: { driver: "fake" }, b: { driver: "fake" } });

    await registry.disposeAll();
    expect(fake.disposed.sort()).toEqual(["a", "b"]);
    expect(registry.entries()).toHaveLength(0);
    expect(registry.get("a")).toBeNull();
  });
});

describe.skipIf(process.platform === "win32")("installing an npm engine from Settings", () => {
  // A stand-in npm on PATH: records its arguments and drops the expected
  // executable into the prefix it was given. No registry, no network.
  const FAKE_NPM = `#!/usr/bin/env node
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const args = process.argv.slice(2);
// Beside it: npm gets nothing of the server's environment to say where.
appendFileSync(join(dirname(process.argv[1]), '..', 'npm-calls.jsonl'), JSON.stringify(args) + '\\n');
const prefix = args[args.indexOf('--prefix') + 1];
mkdirSync(join(prefix, 'bin'), { recursive: true });
writeFileSync(join(prefix, 'bin', 'fakebin'), '#!/bin/sh\\necho fixture\\n', { mode: 0o755 });
process.exit(0);
`;
  let scratch: string;
  let originalPath: string | undefined;
  afterEach(async () => {
    process.env.PATH = originalPath;
    resetPathCacheForTests();
    await removeTempDir(scratch);
  });
  function addFakeNpm(binDir: string) {
    const npm = join(binDir, "npm");
    writeFileSync(npm, FAKE_NPM, { mode: 0o755 });
    chmodSync(npm, 0o755);
    resetPathCacheForTests();
  }
  function withFakeNpm(present: boolean): string {
    scratch = mkdtempSync(join(tmpdir(), "omb-registry-install-"));
    originalPath = process.env.PATH;
    const binDir = join(scratch, "fake-path");
    mkdirSync(binDir);
    if (present) addFakeNpm(binDir);
    // The stand-in npm, and node for its shebang: nothing else.
    process.env.PATH = [binDir, nodeOnlyDir()].join(delimiter);
    resetPathCacheForTests();
    return binDir;
  }

  it("advertises and runs the install only when the driver names an npm package and npm is on PATH", async () => {
    withFakeNpm(true);
    const fake = makeFakeDriver();
    fake.driver.defaultConfig = () => ({ cli: "fakebin" });
    Object.assign(fake.driver, { install: { command: { linux: "npm install -g fake-engine", darwin: "npm install -g fake-engine" }, needsNode: true } });
    const registry = new ProviderRegistry([fake.driver], { enginesBaseDir: join(scratch, "data") });
    await registry.load({ a: { driver: "fake" } });
    const [described] = await registry.describe();
    expect(described.install?.server).toEqual({ package: "fake-engine" });
    expect(described.install?.platform).toBe(process.platform);
    expect(await registry.installRuntime("a")).toBe(true);
    const calls = readFileSync(join(scratch, "npm-calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
    expect(calls).toHaveLength(1);
    const binDir = activeEngineBinDir(join(scratch, "data"), "fakebin")!;
    expect(calls[0]).toEqual(["install", "-g", "--prefix", join(binDir, ".."), "--loglevel=error", "--include=optional", "--allow-scripts=fake-engine", "fake-engine@latest"]);
    expect(existsSync(join(binDir, "fakebin"))).toBe(true);
    expect(await registry.installRuntime("missing")).toBe(false);
  });

  it("offers nothing without npm, for a curl installer, or for a managed engine", async () => {
    withFakeNpm(true);
    const fake = makeFakeDriver();
    Object.assign(fake.driver, { install: { command: { linux: "npm install -g fake-engine" } } });
    // The PATH scan also looks in standard install locations, so "no npm" is
    // injected rather than simulated through PATH.
    const without = new ProviderRegistry([fake.driver], { enginesBaseDir: join(scratch, "data"), npmAvailable: () => false });
    await without.load({ a: { driver: "fake" } });
    expect((await without.describe())[0].install?.server).toBeUndefined();
    expect(await without.installRuntime("a")).toBe(false);
    const registry = new ProviderRegistry([fake.driver], { enginesBaseDir: join(scratch, "data") });
    await registry.load({ a: { driver: "fake" } });
    Object.assign(fake.driver, { install: { command: { linux: "curl -fsSL https://example.test/install.sh | bash" } } });
    expect((await registry.describe())[0].install?.server).toBeUndefined();
    expect(await registry.installRuntime("a")).toBe(false);
    Object.assign(fake.driver, { install: { command: { linux: "npm install -g fake-engine" }, managed: { label: "Install", downloadBytes: 1 } } });
    expect((await registry.describe())[0].install?.server).toBeUndefined();
    expect(existsSync(join(scratch, "data"))).toBe(false);
  });

  it("does not install a second copy over the owner's own: update on a non-app copy creates no app slot", async () => {
    const binDir = withFakeNpm(true);
    writeFileSync(join(binDir, "fakebin"), "#!/bin/sh\necho own 1.0.0\n", { mode: 0o755 });
    resetPathCacheForTests();
    const fake = makeFakeDriver();
    fake.driver.defaultConfig = () => ({ cli: "fakebin" });
    Object.assign(fake.driver, { install: { command: { linux: "npm install -g fake-engine", darwin: "npm install -g fake-engine" } } });
    const registry = new ProviderRegistry([fake.driver], { enginesBaseDir: join(scratch, "data") });
    await registry.load({ a: { driver: "fake" } });
    const [described] = await registry.describe();
    expect(described.install?.server).toBeUndefined();
    expect(registry.ownCopy("a")).toBe(join(binDir, "fakebin"));
    await expect(registry.installRuntime("a")).rejects.toThrow("runs your own copy");
    expect(existsSync(join(scratch, "data", "tools", "engines", "fakebin"))).toBe(false);
    expect(existsSync(join(scratch, "npm-calls.jsonl"))).toBe(false);
    await registry.disposeAll();
  });

  it("never advertises npm installs inside a sealed verification fixture", async () => {
    withFakeNpm(true);
    const previous = process.env.OMB_TEST_SEALED_PATH;
    process.env.OMB_TEST_SEALED_PATH = "1";
    try {
      const fake = makeFakeDriver();
      Object.assign(fake.driver, { install: { command: { linux: "npm install -g fake-engine" } } });
      const registry = new ProviderRegistry([fake.driver], { enginesBaseDir: join(scratch, "data") });
      await registry.load({ a: { driver: "fake" } });
      expect((await registry.describe())[0].install?.server).toBeUndefined();
      expect(await registry.installRuntime("a")).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.OMB_TEST_SEALED_PATH;
      else process.env.OMB_TEST_SEALED_PATH = previous;
    }
  });
});
