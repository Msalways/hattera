// P1-03 acceptance: boots the real harness server on a throwaway home with
// one fake Claude, one fake Codex and one fake ACP CLI posing as OpenCode,
// and reads GET /api/routing/engines. Each record must match what that
// driver's adapter declares, read here from the same drivers loaded in this
// process; a fact the adapter leaves out must come back null.
//
// Same POSIX gating as digest.e2e.test.ts (the fakes are shebang scripts).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ProviderAdapter } from "../contracts.ts";
import { BUILT_IN_DRIVERS } from "../drivers/builtIn.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import type { EngineCapability } from "../../shared/routing.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const fake = (name: string) => join(SERVER_DIR, "testing", name);
const PORT = 18800 + Math.floor(Math.random() * 10_000);
const BASE = `http://127.0.0.1:${PORT}`;
const posixOnly = describe.skipIf(process.platform === "win32");

const INSTANCES = {
  claude: { driver: "claudeAgent", environment: {}, config: { cli: fake("fake-claude-cli.ts") } },
  codex: { driver: "codex", environment: {}, config: { cli: fake("fake-codex-app-server.ts") } },
  opencode: { driver: "opencodeGo", environment: { FAKE_ACP_MODELS: "fixture/warm" }, config: { cli: fake("fake-acp-cli.ts") } },
};

posixOnly("GET /api/routing/engines (fake Claude, Codex and ACP)", () => {
  let child: ChildProcess;
  let home: string;
  let stderr = "";
  const declared = new Map<string, ProviderAdapter["capabilities"]>();

  beforeAll(async () => {
    for (const cli of ["fake-claude-cli.ts", "fake-codex-app-server.ts", "fake-acp-cli.ts"]) chmodSync(fake(cli), 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-routing-engines-"));
    mkdirSync(join(home, ".openmausbot"), { recursive: true });
    writeFileSync(join(home, ".openmausbot", "config.json"), JSON.stringify({ instances: INSTANCES }));

    // The same drivers, loaded here, are the source of truth for "declared".
    const registry = new ProviderRegistry(BUILT_IN_DRIVERS);
    await registry.load(INSTANCES);
    for (const id of Object.keys(INSTANCES)) {
      const instance = registry.get(id);
      if (!instance) throw new Error(`${id} did not load in-process`);
      declared.set(id, instance.adapter.capabilities);
    }
    await registry.disposeAll();

    const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, OMB_LOOPBACK_TRUST: "owner", OMB_PORT: String(PORT) };
    if (process.env.PATH) env.PATH = process.env.PATH;
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], { cwd: join(SERVER_DIR, ".."), env, stdio: ["ignore", "pipe", "pipe"] });
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        if ((await fetch(`${BASE}/api/health`)).ok) break;
      } catch {}
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }, 40_000);

  afterAll(async () => {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    if (home) await removeTempDir(home);
  });

  const engines = async (): Promise<EngineCapability[]> => {
    const res = await fetch(`${BASE}/api/routing/engines`);
    expect(res.status).toBe(200);
    return ((await res.json()) as { engines: EngineCapability[] }).engines;
  };

  it("returns one record per instance whose facts match the adapter's declaration", async () => {
    // The server always adds its default fleet beside the configured
    // instances; this fixture is about the three configured on fakes.
    const records = (await engines()).filter((record) => Object.hasOwn(INSTANCES, record.instanceId));
    expect(records.map((record) => record.instanceId).sort()).toEqual(Object.keys(INSTANCES).sort());
    for (const record of records) {
      const caps = declared.get(record.instanceId)!;
      expect(record.driverKind).toBe(INSTANCES[record.instanceId as keyof typeof INSTANCES].driver);
      expect(record.place).toBe("host");
      expect({
        sessionModelSwitch: record.sessionModelSwitch,
        needsLogin: record.needsLogin,
        images: record.images,
        agentsMcp: record.agentsMcp,
        effortLevels: record.effortLevels,
        variants: record.variants,
        provenance: record.provenance,
      }, record.instanceId).toEqual({
        sessionModelSwitch: caps.sessionModelSwitch,
        needsLogin: caps.login ?? null,
        images: caps.images ?? null,
        agentsMcp: caps.agentsMcp ?? null,
        effortLevels: caps.effortLevels ? [...caps.effortLevels] : null,
        variants: caps.modelVariants ?? null,
        provenance: caps.provenance ?? {},
      });
    }
  });

  it("OpenCode declares no sign-in, so it reads ready and not signed out", async () => {
    const opencode = (await engines()).find((record) => record.instanceId === "opencode")!;
    expect(opencode.needsLogin).toBe("none");
    expect(opencode.state).toBe("ready");
  });

  it("a fact the driver does not declare comes back null", async () => {
    // Claude declares no model-variant capability at all.
    expect(declared.get("claude")!.modelVariants).toBeUndefined();
    const claude = (await engines()).find((record) => record.instanceId === "claude")!;
    expect(claude.variants).toBeNull();
  });

  it("Codex switches model in session, marked as schema-confirmed with the live check pending", async () => {
    const codex = (await engines()).find((record) => record.instanceId === "codex")!;
    expect(codex.sessionModelSwitch).toBe("in-session");
    expect(codex.provenance.sessionModelSwitch).toMatchObject({ source: "protocol-schema", liveCheck: "pending" });
  });
});
