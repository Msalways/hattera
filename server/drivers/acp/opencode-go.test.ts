import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { removeTempDir } from "../../testing/cleanup.ts";
import { recordEvents, type EventRecorder } from "../../testing/events.ts";
import {
  catalogFromOpenCodeSession,
  classifyOpenCodeError,
  configuredOpenCodeFolderAction,
  createOpenCodeDriver,
  describeOpenCodeAccountError,
  discoverOpenCodeModels,
  openCodeCredentials,
  openCodeModelAuth,
  openCodeOwnedDirectories,
  openCodeProviderKeysAllowed,
  openMausOwnsWorkingFolder,
  parseOpenCodeModelsOutput,
  preferredOpenCodeModel,
  resetOpenCodeModelCache,
  setOpenCodeProviderKeyPolicy,
} from "./opencode-go.ts";
import { openCodeListedPrices, openCodeModelsPath, openCodeOwnerPrices, setOpenCodeModelsDevSource } from "./opencode-listed-prices.ts";
import { trimModelsDevCatalog } from "../../model-catalog/trim.ts";
import { modelPriceOf } from "../../../shared/routing.ts";
import { ATTACHMENTS_DIR } from "../../attachments.ts";
import { cloudHomeConfigured } from "../../cloud-home.ts";
import { OPENCODE_PROVIDER_ENV } from "../../config.ts";
import { hostedWorkspaceConfigured } from "../../enterprise.ts";
import { TASK_WORKSPACES_DIR, workspaceDir } from "../../workspace.ts";
import type { ModelCatalog, ProviderInstance, SendTurnInput } from "../../contracts.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");

// Hattera's models.dev catalog is a second price source for OpenCode 2. It
// is empty here unless a test gives one, so no test reads the bundled
// snapshot's prices by accident.
beforeEach(() => setOpenCodeModelsDevSource(() => ({ updatedAt: new Date(0).toISOString(), providers: {} })));
afterEach(() => setOpenCodeModelsDevSource(null));

const catalog = (...ids: string[]): ModelCatalog => ({
  default: ids[0]!,
  options: ids.map((id) => ({ id, label: id })),
});

describe("OpenCode catalog", () => {
  it("keeps advertised opaque variants without inventing default or mapping minimal", () => {
    const parsed = parseOpenCodeModelsOutput([
      "opencode/reasoner",
      JSON.stringify({ variants: { minimal: {}, "custom/Deep_mode": {}, disabled: { disabled: true } } }, null, 2),
      "opencode/with-default",
      JSON.stringify({ variants: { default: {}, none: {} } }, null, 2),
      "opencode/plain",
      JSON.stringify({ capabilities: { reasoning: false } }, null, 2),
    ].join("\n"));
    expect(parsed?.options[0].variants?.map((option) => option.id)).toEqual(["minimal", "custom/Deep_mode"]);
    expect(parsed?.options[1].variants?.map((option) => option.id)).toEqual(["default", "none"]);
    expect(parsed?.options[2].variants).toBeUndefined();
  });
  it("parses Zen, Go, third-party, and local models using exact CLI slugs", () => {
    const models = parseOpenCodeModelsOutput([
      "openrouter/vendor/model-v2",
      JSON.stringify({ name: "Vendor Model", status: "active" }, null, 2),
      "opencode/big-pickle",
      JSON.stringify({ name: "Big Pickle", status: "active", limit: { context: 1_000_000 }, cost: { input: 0, output: 0 } }, null, 2),
      "opencode-go/minimax-m3",
      JSON.stringify({ name: "MiniMax M3", status: "active" }, null, 2),
      "ollama/qwen3",
      JSON.stringify({ name: "Qwen 3", api: { url: "http://127.0.0.1:11434/v1" } }, null, 2),
      "lmstudio/qwen3-ipv6",
      JSON.stringify({ name: "Qwen 3 IPv6", api: { url: "http://[::1]:1234/v1" } }, null, 2),
      "opencode/retired",
      JSON.stringify({ name: "Retired", status: "deprecated" }, null, 2),
    ].join("\n"));

    // Zen's own price marks Big Pickle free; nothing is invented.
    expect(models?.default).toBe("opencode/big-pickle");
    expect(models?.options).toEqual([
      expect.objectContaining({ id: "openrouter/vendor/model-v2", label: "OpenRouter · Vendor Model" }),
      expect.objectContaining({
        id: "opencode/big-pickle",
        label: "Zen · Big Pickle",
        contextWindow: 1_000_000,
      }),
      expect.objectContaining({ id: "opencode-go/minimax-m3", label: "Go · MiniMax M3" }),
      expect.objectContaining({ id: "ollama/qwen3", custom: true, loaded: true }),
      expect.objectContaining({ id: "lmstudio/qwen3-ipv6", custom: true, loaded: true }),
    ]);
  });

  it("accepts header-only output from older CLIs and rejects malformed lines", () => {
    const models = parseOpenCodeModelsOutput([
      "Available models",
      "opencode/big-pickle",
      "bad model/with space",
      "openrouter/anthropic/claude-sonnet-5",
    ].join("\n"));

    expect(models?.options.map((option) => option.id)).toEqual([
      "opencode/big-pickle",
      "openrouter/anthropic/claude-sonnet-5",
    ]);
  });

  it("refreshes the same instance catalog on each explicit refresh", async () => {
    let calls = 0;
    const driver = createOpenCodeDriver(async () => {
      calls += 1;
      const id = calls === 1
        ? "opencode/big-pickle"
        : calls === 2
          ? "opencode-go/extra-two"
          : "openrouter/vendor/extra-three";
      return catalog(id);
    });
    const instance = await driver.create({
      instanceId: "opencode-refresh",
      displayName: "OpenCode",
      environment: {},
      enabled: true,
      config: driver.defaultConfig(),
    });

    expect(instance.models.default).toBe("opencode/big-pickle");
    expect(instance.models.options.some((option) => option.custom)).toBe(false);
    await instance.refreshModels?.();
    expect(instance.models.options.some((option) => option.id === "opencode-go/extra-two" && !option.custom)).toBe(true);
    await instance.refreshModels?.();
    expect(instance.models.options.some((option) => option.id === "openrouter/vendor/extra-three" && !option.custom)).toBe(true);
    await instance.dispose();
  });

  it("keeps the driver optional and declares the OpenCode CLI setup", () => {
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    expect(driver.driverKind).toBe("opencodeGo");
    expect(driver.metadata.displayName).toBe("OpenCode");
    expect(driver.decodeConfig(undefined)).toEqual({ cli: "opencode", fullAuto: false, workspace: undefined });
    expect(driver.install?.docsUrl).toContain("opencode.ai");
    expect(driver.install?.signInCommand).toBe("opencode auth login");
  });

  it("offers no invented model before OpenCode answers", () => {
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    expect(driver.models).toEqual({ default: "", options: [] });
  });

  it("recognizes an OpenCode Go login stored by the CLI", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-auth-"));
    const authDir = join(scratch, "opencode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(join(authDir, "auth.json"), JSON.stringify({
      "opencode-go": { type: "api", key: "stored-secret" },
    }));
    const driver = createOpenCodeDriver(async () => catalog("opencode-go/minimax-m3"));
    const instance = await driver.create({
      instanceId: "opencode-auth",
      displayName: "OpenCode",
      environment: { XDG_DATA_HOME: scratch, OPENCODE_API_KEY: "" },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("finds the CLI's login at ~/.local/share on every platform, macOS included", async () => {
    // `opencode auth list` prints ~/.local/share/opencode/auth.json on macOS —
    // the CLI is xdg-flavoured everywhere. Looking only in Library/Application
    // Support is the bug that told signed-in users to sign in. No XDG override
    // here on purpose: this is the exact real-world shape.
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-home-"));
    const authDir = join(scratch, ".local", "share", "opencode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(join(authDir, "auth.json"), JSON.stringify({
      "opencode-go": { type: "api", key: "stored-secret" },
    }));
    const driver = createOpenCodeDriver(async () => catalog("opencode-go/minimax-m3"));
    const instance = await driver.create({
      instanceId: "opencode-home-auth",
      displayName: "OpenCode",
      environment: { HOME: scratch, USERPROFILE: scratch, XDG_DATA_HOME: "", OPENCODE_API_KEY: "" },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("recognizes an existing OpenCode Zen login", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-oauth-"));
    const authDir = join(scratch, "opencode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(join(authDir, "auth.json"), JSON.stringify({
      opencode: { type: "oauth", access: "acc-token", refresh: "ref-token" },
    }));
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: "opencode-oauth-auth",
      displayName: "OpenCode",
      environment: { XDG_DATA_HOME: scratch, OPENCODE_API_KEY: "" },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("treats OpenCode's anonymous free catalog as runnable without a saved key", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-free-"));
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: "opencode-free",
      displayName: "OpenCode",
      environment: {
        HOME: scratch,
        USERPROFILE: scratch,
        XDG_DATA_HOME: join(scratch, "data"),
        FAKE_ACP_MODELS: "opencode/big-pickle",
      },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("does not mistake a slow or empty model catalog for a required sign-in", async () => {
    const driver = createOpenCodeDriver(async () => ({ default: "", options: [] }));
    const instance = await driver.create({
      instanceId: "opencode-slow-catalog",
      displayName: "OpenCode",
      environment: { FAKE_ACP_MODELS: "opencode/big-pickle" },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    try {
      expect(instance.models.options).toHaveLength(0);
      expect(await instance.snapshot()).toMatchObject({ state: "available", authenticated: true });
    } finally {
      await instance.dispose();
    }
  });

  it("runs a Zen model through ACP using the exact discovered id", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-zen-only-"));
    const authDir = join(scratch, "opencode");
    mkdirSync(authDir, { recursive: true });
    writeFileSync(join(authDir, "auth.json"), JSON.stringify({
      opencode: { type: "api", key: "zen-only-secret" },
    }));
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: "opencode-zen-only",
      displayName: "OpenCode",
      environment: {
        XDG_DATA_HOME: scratch,
        OPENCODE_API_KEY: "",
        FAKE_ACP_MODELS: "opencode/big-pickle",
      },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({
        threadId: "t-opencode-zen-only",
        text: "hello",
        model: "opencode/big-pickle",
      });
      const done = await recorder.until((event) => event.type === "turn.completed");
      expect(done).toMatchObject({ ok: true });
      expect(recorder.events).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "session.started", model: "opencode/big-pickle" }),
      ]));
    } finally {
      recorder.stop();
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it("classifies ACP's standard authentication error", () => {
    expect(classifyOpenCodeError({ code: -32000 })).toBe("invalid_credentials");
  });

  // The shapes the real CLI sends. Invalid key: recorded from opencode 1.18.27
  // (ACP, temp home, OPENCODE_API_KEY set to a bogus value, free big-pickle)
  // and 2.0.20 (paid default, same key). The funds text is the diagnosis run's
  // "Insufficient account funds" on a paid Zen model; the subscription text
  // is Zen Go's HTTP refusal. OpenCode wraps provider text the same way.
  const apiError = (message: string) => Object.assign(new Error(`${message} (session/prompt, service: session, APIError)`), {
    code: -32603, data: { service: "session", errorName: "APIError" },
  });
  it.each([
    ["Internal error: Invalid API key.", "invalid_credentials"],
    // OpenRouter's refusal of an unknown key, through opencode 1.18.27
    ["Internal error: User not found.", "invalid_credentials"],
    ["Internal error: Insufficient account funds.", "insufficient_funds"],
    ["Internal error: An active OpenCode Go subscription is required", "inactive_subscription"],
    ["Internal error: Monthly usage limit reached for this key", "quota_or_region_restriction"],
  ] as const)("classifies the real APIError %s", (message, expected) => {
    expect(classifyOpenCodeError(apiError(message))).toBe(expected);
  });

  // A plain rate limit is a transient 429: OpenCode retries it itself, and
  // automatic recovery may still route around it. Only a spent quota is the
  // account's to fix.
  it.each([
    "Internal error: Rate limit exceeded",
    "Internal error: Rate limit reached for model openai/gpt-4o-mini in organization org-x",
    "Internal error: 429 Too Many Requests: rate limit has been exceeded, retry in 20s",
  ])("leaves a transient rate limit unclassified: %s", (message) => {
    expect(classifyOpenCodeError(apiError(message))).toBeUndefined();
  });

  it("classifies OpenCode 2's authentication refusal and leaves real internal errors alone", () => {
    expect(classifyOpenCodeError({ code: -32000, message: "Authentication required: provider authentication required", data: {} }))
      .toBe("invalid_credentials");
    expect(classifyOpenCodeError(Object.assign(new Error("Internal error: OpenCode service failure"), {
      code: -32603, data: { details: "OpenCode service failure" },
    }))).toBeUndefined();
    expect(classifyOpenCodeError(apiError("Internal error: socket hang up"))).toBeUndefined();
  });

  // index.ts keeps only the first 160 characters of a chat error, so a fix
  // longer than that was cut mid-command. With provider keys and `opencode
  // auth login` the refusing account may not be Zen's.
  it.each(["invalid_credentials", "insufficient_funds", "inactive_subscription", "quota_or_region_restriction"] as const)(
    "words %s briefly and names the provider that refused",
    (code) => {
      for (const model of [undefined, "opencode/big-pickle", "opencode-go/minimax-m3", "openrouter/openai/gpt-4o-mini",
        "anthropic/claude-sonnet-5", `${"very-long-provider-name".repeat(4)}/model`]) {
        const text = describeOpenCodeAccountError(code, model);
        expect(text.length, `${code} ${model}`).toBeLessThanOrEqual(160);
        if (model?.startsWith("openrouter/")) {
          expect(text).toContain("OpenRouter");
          expect(text).not.toMatch(/Zen|OpenCode Go|Settings → API keys/u);
        }
        if (model?.startsWith("anthropic/")) expect(text).toContain("Anthropic");
      }
    },
  );

  it("points a rejected Zen key at the key OpenMaus saves", () => {
    expect(describeOpenCodeAccountError("invalid_credentials", "opencode/big-pickle")).toContain("Settings → API keys");
    // one next action, and one a Cloud owner (who has no terminal there) can take
    for (const model of [undefined, "opencode/big-pickle", "opencode-go/minimax-m3"]) {
      expect(describeOpenCodeAccountError("invalid_credentials", model)).not.toContain("opencode auth login");
    }
    expect(describeOpenCodeAccountError("insufficient_funds", "opencode/big-pickle")).toContain("Zen");
    expect(describeOpenCodeAccountError("inactive_subscription", "opencode-go/minimax-m3")).toContain("OpenCode Go subscription");
  });

  // On a Cloud the owner has no terminal: a key for any other provider is
  // saved in Settings, under Keys for other OpenCode providers.
  it("on a Cloud, sends another provider's refused key to Settings, not a terminal", () => {
    for (const model of ["openrouter/openai/gpt-4o-mini", "venice/llama-3.3-70b", `${"very-long-provider-name".repeat(4)}/model`]) {
      const cloud = describeOpenCodeAccountError("invalid_credentials", model, { cloudHome: true });
      expect(cloud).not.toContain("opencode auth login");
      expect(cloud).toContain("Save it under Keys for other OpenCode providers in Settings → API keys.");
      expect(cloud.length, model).toBeLessThanOrEqual(160);
      // on the person's own computer the CLI's sign-in still fixes it
      expect(describeOpenCodeAccountError("invalid_credentials", model, { cloudHome: false })).toContain("opencode auth login");
    }
  });

  it("passes the person's provider keys through, as the CLI would see them", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-go-"));
    try {
      const dump = join(scratch, "env.json");
      const driver = createOpenCodeDriver(async () => catalog("opencode-go/minimax-m3"));
      const instance = await driver.create({
        instanceId: "opencode-go",
        displayName: "OpenCode",
        environment: {
          OPENCODE_API_KEY: "secret-value",
          OPENAI_API_KEY: "openai-shell-key",
          ANTHROPIC_API_KEY: "anthropic-shell-key",
          GEMINI_API_KEY: "gemini-shell-key",
          CLINE_API_KEY: "cline-provider-key",
          // OpenMaus's own saved keys for other engines never ride along.
          XAI_API_KEY: "saved-for-grok",
          MISTRAL_API_KEY: "saved-for-mistral",
          OMB_ANTHROPIC_API_KEY: "workspace-anthropic",
          FAKE_ACP_DUMP: dump,
        },
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: false },
      });
      await instance.snapshot();
      const child = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
      expect(child.env.OPENCODE_API_KEY).toBe("secret-value");
      expect(child.env.OPENAI_API_KEY).toBe("openai-shell-key");
      expect(child.env.ANTHROPIC_API_KEY).toBe("anthropic-shell-key");
      expect(child.env.GEMINI_API_KEY).toBe("gemini-shell-key");
      expect(child.env.CLINE_API_KEY).toBe("cline-provider-key");
      expect(child.env.XAI_API_KEY).toBeUndefined();
      expect(child.env.MISTRAL_API_KEY).toBeUndefined();
      expect(child.env.OMB_ANTHROPIC_API_KEY).toBeUndefined();
      await instance.dispose();
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("allows provider keys only where the server's environment is one person's own", () => {
    const own = { cloudHome: false, hostedWorkspace: false, organisationManaged: false, sharedSignIn: false };
    expect(openCodeProviderKeysAllowed(own)).toBe(true);
    for (const key of Object.keys(own) as Array<keyof typeof own>) {
      expect(openCodeProviderKeysAllowed({ ...own, [key]: true }), key).toBe(false);
    }
  });

  // The first catalog probe runs inside registry.load at startup. Wired after
  // it, the policy did not apply to that probe; and a server whose sign-in
  // list lets others in would bill every member's OpenCode bot to the
  // operator's keys.
  it("is wired in runtime.ts before the first catalog probe, with the sign-in list", () => {
    const source = readFileSync(new URL("../../runtime.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const wired = source.indexOf("setOpenCodeProviderKeyPolicy(openCodeKeysAllowed);");
    const firstLoad = source.indexOf("await registry.load(providerConfigs(), decorateHostedProvider);");
    expect(wired).toBeGreaterThan(0);
    expect(firstLoad).toBeGreaterThan(wired);
    expect(source.match(/setOpenCodeProviderKeyPolicy\(/g)).toHaveLength(1);
    const policy = source.slice(source.indexOf("const openCodeKeysAllowed = "), wired);
    expect(policy).toContain("sharedSignIn: sharedSignIn(signInAllowList())");
    expect(policy).toContain("cloudHome: Boolean(CLOUD_HOME)");
    expect(policy).toContain("hostedWorkspace: HOSTED_WORKSPACE");
    expect(policy).toContain("organisationManaged: openCodeOrganisationManaged()");
    expect(source).toContain("openCodeOrganisationManaged = () => managedPolicy.current() !== null || managedDesktop.enrolled();");
  });

  // The policy is about where a key comes from. One riding along in the
  // server's own environment (the operator's) stays out; one in OpenCode's
  // instance environment was put there on purpose (config.ts
  // injectedEnvironment), as claude.ts treats the workspace Anthropic key.
  it("keeps the server's own provider keys out on a Cloud home or a managed desktop", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-managed-"));
    setOpenCodeProviderKeyPolicy(() => false);
    for (const key of OPENCODE_PROVIDER_ENV) vi.stubEnv(key, `operator-${key}`);
    try {
      const dump = join(scratch, "env.json");
      const driver = createOpenCodeDriver(async () => catalog("opencode-go/minimax-m3"));
      const instance = await driver.create({
        instanceId: "opencode-managed",
        displayName: "OpenCode",
        environment: { OPENCODE_API_KEY: "secret-value", FAKE_ACP_DUMP: dump },
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: false },
      });
      await instance.snapshot();
      const child = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
      expect(child.env.OPENCODE_API_KEY).toBe("secret-value");
      for (const key of OPENCODE_PROVIDER_ENV) expect(child.env[key], key).toBeUndefined();
      await instance.dispose();
    } finally {
      vi.unstubAllEnvs();
      setOpenCodeProviderKeyPolicy(() => !cloudHomeConfigured() && !hostedWorkspaceConfigured());
      await removeTempDir(scratch);
    }
  });

  // On a Cloud the owner has no shell to export a key in: Settings saves it
  // for OpenCode (config.ts openCodeProviderKeys), and the server hands it
  // over in the instance environment. Those names go through; every other
  // provider key the server's own environment holds still does not.
  it("lets the owner's saved provider keys through on a Cloud home, and only those", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-own-keys-"));
    setOpenCodeProviderKeyPolicy(() => false);
    for (const key of OPENCODE_PROVIDER_ENV) vi.stubEnv(key, `operator-${key}`);
    try {
      const dump = join(scratch, "env.json");
      const driver = createOpenCodeDriver(async () => catalog("opencode-go/minimax-m3"));
      const instance = await driver.create({
        instanceId: "opencode-own-keys",
        displayName: "OpenCode",
        environment: {
          ANTHROPIC_API_KEY: "owner-anthropic",
          VENICE_API_KEY: "owner-venice",
          // Saved with the very value the server also holds: still saved.
          GEMINI_API_KEY: "operator-GEMINI_API_KEY",
          FAKE_ACP_DUMP: dump,
        },
        enabled: true,
        config: { cli: FAKE_CLI, fullAuto: false },
      });
      await instance.snapshot();
      const child = JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> };
      expect(child.env.ANTHROPIC_API_KEY).toBe("owner-anthropic");
      expect(child.env.VENICE_API_KEY).toBe("owner-venice");
      expect(child.env.GEMINI_API_KEY).toBe("operator-GEMINI_API_KEY");
      for (const key of OPENCODE_PROVIDER_ENV.filter((name) => name !== "ANTHROPIC_API_KEY" && name !== "GEMINI_API_KEY")) {
        expect(child.env[key], key).toBeUndefined();
      }
      await instance.dispose();
    } finally {
      vi.unstubAllEnvs();
      setOpenCodeProviderKeyPolicy(() => !cloudHomeConfigured() && !hostedWorkspaceConfigured());
      await removeTempDir(scratch);
    }
  });
});

describe("OpenCode sign-in per model (S1 routing)", () => {
  const keyEnv = (provider: string) => ({ zen: ["ZEN_KEY"], router: ["ROUTER_KEY"], other: ["OTHER_KEY"], plain: ["PLAIN_KEY"] } as Record<string, string[]>)[provider] ?? [];
  let scratch = "";
  afterEach(async () => {
    if (scratch) await removeTempDir(scratch);
    scratch = "";
  });
  const homeWith = (auth: Record<string, unknown> | null, config: Record<string, unknown> | null) => {
    scratch = mkdtempSync(join(tmpdir(), "omb-opencode-model-auth-"));
    if (auth) {
      mkdirSync(join(scratch, "data", "opencode"), { recursive: true });
      writeFileSync(join(scratch, "data", "opencode", "auth.json"), JSON.stringify(auth));
    }
    if (config) {
      mkdirSync(join(scratch, "config", "opencode"), { recursive: true });
      writeFileSync(join(scratch, "config", "opencode", "opencode.json"), JSON.stringify(config));
    }
    return { HOME: scratch, USERPROFILE: scratch, XDG_DATA_HOME: join(scratch, "data"), XDG_CONFIG_HOME: join(scratch, "config") };
  };

  it("finds a provider's credential where OpenCode does: a login, a config apiKey (or the variable it names), or the provider's key variable", () => {
    const env = { ...homeWith({ zen: { type: "api", key: "k" } }, { provider: { router: { options: { apiKey: "{env:MY_ROUTER}" } }, other: { options: { apiKey: "literal" } }, plain: { options: {} } } }), MY_ROUTER: "set" };
    const has = openCodeCredentials(env, keyEnv);
    expect(["zen", "router", "other", "plain", "nobody"].map(has)).toEqual([true, true, true, false, false]);
    expect(openCodeCredentials({ ...env, MY_ROUTER: "" }, keyEnv)("router")).toBe(false);
    expect(openCodeCredentials({ ...env, PLAIN_KEY: "x" }, keyEnv)("plain")).toBe(true);
  });

  it("marks a model present only on a found credential, and unknown otherwise, whatever its price", () => {
    const env = homeWith({ zen: { type: "oauth", access: "a" } }, null);
    const options = [
      { id: "zen/small-free", label: "a", price: { basis: "free" as const, source: "provider-listed" as const } },
      { id: "zen/paid", label: "b", price: { basis: "metered" as const, source: "provider-listed" as const } },
      { id: "router/vendor/paid", label: "c" },
      { id: "router/vendor/listed-free", label: "e", price: { basis: "free" as const, source: "provider-listed" as const } },
      { id: "local-host/model", label: "d", custom: true },
    ];
    const present = { value: "present", source: "probed" };
    const unknown = { value: "unknown", source: "unknown" };
    // A free price is not a sign-in fact: a free model with no credential
    // found is unknown, not `none`; a free model of a provider with one is
    // present. Nothing here reads as `missing`: no run has failed yet.
    expect(openCodeModelAuth(options, env, keyEnv).map((option) => [option.id, option.auth])).toEqual([
      ["zen/small-free", present], ["zen/paid", present], ["router/vendor/paid", unknown], ["router/vendor/listed-free", unknown], ["local-host/model", unknown],
    ]);
  });

  it("carries each model's sign-in need on the instance catalog", async () => {
    const env = homeWith(null, null);
    const driver = createOpenCodeDriver(async () => ({ default: "zen/small-free", options: [
      { id: "zen/small-free", label: "a", price: { basis: "free", source: "provider-listed" } },
      { id: "zen/paid", label: "b" },
    ] }));
    const instance = await driver.create({ instanceId: "opencode-model-auth", displayName: "OpenCode", environment: { ...env, OPENCODE_API_KEY: "" }, enabled: true, config: { cli: FAKE_CLI, fullAuto: false } });
    try {
      const unknown = { value: "unknown", source: "unknown" };
      expect(instance.models.options.map((option) => [option.id, option.auth])).toEqual([["zen/small-free", unknown], ["zen/paid", unknown]]);
      // The engine as a whole stays ready: its free models run anonymously.
      expect((await instance.snapshot()).authenticated).toBe(true);
    } finally {
      await instance.dispose();
    }
  });
});

describe("OpenCode catalog discovery from the ACP session", () => {
  afterEach(() => {
    resetOpenCodeModelCache();
    vi.unstubAllEnvs();
  });

  // Recorded from `opencode acp` session/new in empty temporary homes
  // (no key). V1 1.18.27 names models "OpenCode Zen/…", V2 2.0.20 "opencode/…".
  const V1_SESSION = { sessionId: "ses_v1", configOptions: [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "opencode/big-pickle", options: [
      { value: "opencode/big-pickle", name: "OpenCode Zen/Big Pickle" },
      { value: "opencode/mimo-v2.5-free", name: "OpenCode Zen/MiMo V2.5 Free" },
      { value: "opencode/nemotron-3.5-lightning-free", name: "OpenCode Zen/Nemotron 3.5 Lightning Free" },
    ] },
    { id: "mode", name: "Session Mode", category: "mode", type: "select", currentValue: "build", options: [{ value: "build", name: "build" }] },
  ] };
  const V2_SESSION = { sessionId: "ses_v2", configOptions: [
    { id: "model", name: "Model", category: "model", type: "select", currentValue: "opencode/longcat-2.5-preview-free", options: [
      { value: "opencode/big-pickle", name: "opencode/Big Pickle" },
      { value: "opencode/longcat-2.5-preview-free", name: "opencode/LongCat 2.5 Preview Free" },
    ] },
  ] };

  it("reads the session's own catalog on OpenCode 1 and 2", () => {
    expect(catalogFromOpenCodeSession(V1_SESSION)).toEqual({
      current: "opencode/big-pickle",
      options: [
        { id: "opencode/big-pickle", label: "Zen · Big Pickle", vendor: "opencode" },
        { id: "opencode/mimo-v2.5-free", label: "Zen · MiMo V2.5 Free", vendor: "opencode" },
        { id: "opencode/nemotron-3.5-lightning-free", label: "Zen · Nemotron 3.5 Lightning Free", vendor: "opencode" },
      ],
    });
    expect(catalogFromOpenCodeSession(V2_SESSION)?.options[1]).toEqual({
      id: "opencode/longcat-2.5-preview-free", label: "Zen · LongCat 2.5 Preview Free", vendor: "opencode",
    });
    expect(catalogFromOpenCodeSession({ configOptions: [] })).toBeNull();
  });

  // A2: OpenCode names the provider serving each model.
  it("reports each model's vendor from OpenCode's providerID, never for a model on this machine", () => {
    // `opencode models --verbose`: header lines, each with a pretty JSON record.
    const catalog = parseOpenCodeModelsOutput([
      "openrouter/vendor-x/model-y",
      JSON.stringify({ id: "vendor-x/model-y", providerID: "openrouter", name: "Model Y" }, null, 2),
      "zen-alias/model-z",
      JSON.stringify({ id: "model-z", providerID: "opencode", name: "Model Z" }, null, 2),
      "lab/local-model",
      JSON.stringify({ id: "local-model", providerID: "lab", name: "Local", api: { url: "http://127.0.0.1:11434/v1" } }, null, 2),
      "header-only/model-w",
    ].join("\n"));
    expect(catalog?.options.map((option) => [option.id, option.vendor])).toEqual([
      ["openrouter/vendor-x/model-y", "openrouter"],
      ["zen-alias/model-z", "opencode"],
      ["lab/local-model", undefined],
      ["header-only/model-w", "header-only"],
    ]);
  });

  it("prefers OpenCode's own pick when it is listed free, and a listed-free model when it is not", () => {
    resetOpenCodeModelCache();
    const offered = ["opencode/claude-sonnet-5-5", "opencode/big-pickle", "opencode/longcat-2.5-preview-free"];
    // Nothing listed a price yet: a `-free` id is not a price, so OpenCode's
    // own pick stands.
    expect(preferredOpenCodeModel(offered, "opencode/claude-sonnet-5-5")).toBe("opencode/claude-sonnet-5-5");
    expect(preferredOpenCodeModel(offered, null)).toBe("opencode/claude-sonnet-5-5");
    // Zen's price (models --verbose) is what makes a model free.
    parseOpenCodeModelsOutput([
      "opencode/longcat-2.5-preview-free", JSON.stringify({ cost: { input: 0, output: 0 } }),
      "opencode/claude-sonnet-5-5", JSON.stringify({ cost: { input: 3, output: 15 } }),
      "opencode/exo-free", JSON.stringify({ cost: { input: 0, output: 0 } }),
      "opencode/space-bunny-free", JSON.stringify({ cost: { input: 0, output: 0 } }),
    ].join("\n"));
    expect(preferredOpenCodeModel(offered, "opencode/longcat-2.5-preview-free")).toBe("opencode/longcat-2.5-preview-free");
    expect(preferredOpenCodeModel(offered, "opencode/claude-sonnet-5-5")).toBe("opencode/longcat-2.5-preview-free");
    expect(preferredOpenCodeModel(["opencode/exo-free", "opencode/space-bunny-free"], "opencode/exo-free"))
      .toBe("opencode/space-bunny-free");
    parseOpenCodeModelsOutput(["opencode/big-pickle", JSON.stringify({ cost: { input: 0, output: 0 } })].join("\n"));
    expect(preferredOpenCodeModel(offered, "opencode/big-pickle")).toBe("opencode/big-pickle");
    // Only the person's own paid providers: their pick stands.
    expect(preferredOpenCodeModel(["anthropic/claude-sonnet-5", "openai/gpt-6"], "openai/gpt-6")).toBe("openai/gpt-6");
    expect(preferredOpenCodeModel([], null)).toBe("");
    resetOpenCodeModelCache();
  });

  it("prices only what OpenCode listed, with its source, and leaves a `-free` id it did not list unpriced", () => {
    resetOpenCodeModelCache();
    const readAt = Date.parse("2026-12-15T09:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"], now: readAt });
    try {
      const catalog = parseOpenCodeModelsOutput([
        "opencode/listed-free", JSON.stringify({ cost: { input: 0, output: 0 } }),
        "opencode/listed-paid", JSON.stringify({ cost: { input: 1, output: 2 } }),
        "opencode/unlisted-free", JSON.stringify({ name: "Unlisted Free" }),
      ].join("\n"));
      // OpenCode 1 prints no date, so each price is dated by when Hattera read it.
      expect(catalog?.options.map((option) => [option.id, option.price])).toEqual([
        ["opencode/listed-free", { basis: "free", source: "provider-listed", asOf: readAt }],
        ["opencode/listed-paid", { basis: "metered", usdPerMTok: { input: 1, output: 2 }, source: "provider-listed", asOf: readAt }],
        ["opencode/unlisted-free", undefined],
      ]);
    } finally {
      vi.useRealTimers();
      resetOpenCodeModelCache();
    }
  });

  it("lets a free price from OpenCode 1's models --verbose expire a day after it was read, unless a refresh reads it again", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const start = Date.parse("2026-12-15T09:00:00.000Z");
    const listing = ["opencode/beta-free", JSON.stringify({ cost: { input: 0, output: 0 } }), "opencode/paid", JSON.stringify({ cost: { input: 1, output: 2 } })].join("\n");
    const offered = ["opencode/paid", "opencode/beta-free"];
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    try {
      resetOpenCodeModelCache();
      const read = parseOpenCodeModelsOutput(listing);
      expect(read?.default).toBe("opencode/beta-free");
      expect(modelPriceOf(read?.options[0]?.price)).toMatchObject({ basis: "free", asOf: start });
      vi.setSystemTime(start + DAY + 1);
      // Not read again: the price kept in the catalog and the one kept in
      // memory have both expired, so the model is no longer preferred as free.
      expect(modelPriceOf(read?.options[0]?.price)).toEqual({ basis: "unknown", source: "unknown" });
      expect(preferredOpenCodeModel(offered, "opencode/paid")).toBe("opencode/paid");
      // A refresh where ACP cannot answer runs models --verbose again
      // (discoverOpenCodeModels): the new read dates the price anew.
      const again = parseOpenCodeModelsOutput(listing);
      expect(again?.options[0]?.price).toEqual({ basis: "free", source: "provider-listed", asOf: start + DAY + 1 });
      expect(preferredOpenCodeModel(offered, "opencode/paid")).toBe("opencode/beta-free");
    } finally {
      vi.useRealTimers();
      resetOpenCodeModelCache();
    }
  });

  it("reads OpenCode 1's models --verbose again on every catalog refresh where ACP lists nothing, dating its prices anew", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-v1-refresh-"));
    const start = Date.parse("2026-12-15T09:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    let instance: ProviderInstance | undefined;
    try {
      resetOpenCodeModelCache();
      instance = await createOpenCodeDriver().create({
        instanceId: "opencode-v1-refresh", displayName: "OpenCode", enabled: true,
        config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
        environment: {
          HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, XDG_CACHE_HOME: join(scratch, "cache"),
          FAKE_ACP_PROBE_LISTS_NOTHING: "1", FAKE_ACP_MODELS: "opencode/beta-free",
          FAKE_ACP_MODEL_COSTS: JSON.stringify({ "opencode/beta-free": { input: 0, output: 0 } }),
        },
      });
      await instance.startupModelRefresh;
      expect(instance.models.options[0]?.price).toEqual({ basis: "free", source: "provider-listed", asOf: start });
      const later = start + 13 * 60 * 60 * 1000;
      vi.setSystemTime(later);
      await instance.refreshModels?.();
      expect(instance.models.options[0]?.price).toEqual({ basis: "free", source: "provider-listed", asOf: later });
    } finally {
      vi.useRealTimers();
      await instance?.dispose();
      resetOpenCodeModelCache();
      await removeTempDir(scratch);
    }
  });

  it("takes the fresher of OpenCode 1's listing and OpenCode's catalog data", async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-v1-fresher-"));
    try {
      resetOpenCodeModelCache();
      // models --verbose read two days ago said free (now expired); the
      // catalog, an hour old, says metered: metered.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() - 2 * DAY });
      parseOpenCodeModelsOutput(["opencode/longcat-2.5-preview-free", JSON.stringify({ cost: { input: 0, output: 0 } })].join("\n"));
      vi.useRealTimers();
      setOpenCodeModelsDevSource(() => ({ updatedAt: new Date(Date.now() - DAY / 24).toISOString(), providers: trimModelsDevCatalog({ opencode: { id: "opencode", name: "Zen", env: [], models: {
        "longcat-2.5-preview-free": { id: "longcat-2.5-preview-free", name: "x", tool_call: true, modalities: { input: ["text"], output: ["text"] }, cost: { input: 0.5, output: 2 } },
      } } }) }));
      const found = await discoverOpenCodeModels({
        ...process.env, HOME: scratch, XDG_CACHE_HOME: join(scratch, "cache"), FAKE_ACP_MODELS_LIST: "v2",
        FAKE_ACP_MODELS: "opencode/claude-sonnet-5-5,opencode/longcat-2.5-preview-free",
      }, FAKE_CLI);
      expect(found.options[1]?.price).toMatchObject({ basis: "metered", usdPerMTok: { input: 0.5, output: 2 }, source: "provider-listed" });
      // Read again now, models --verbose is the fresher: free.
      parseOpenCodeModelsOutput(["opencode/longcat-2.5-preview-free", JSON.stringify({ cost: { input: 0, output: 0 } })].join("\n"));
      expect(preferredOpenCodeModel(["opencode/claude-sonnet-5-5", "opencode/longcat-2.5-preview-free"], "opencode/claude-sonnet-5-5"))
        .toBe("opencode/longcat-2.5-preview-free");
    } finally {
      vi.useRealTimers();
      resetOpenCodeModelCache();
      await removeTempDir(scratch);
    }
  });

  it("builds the catalog from ACP without starting a second expensive probe", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-discover-"));
    try {
      const found = await discoverOpenCodeModels({
        ...process.env, HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle,opencode-go/minimax-m3",
      }, FAKE_CLI);
      expect(found.options.map((option) => option.id)).toEqual(["opencode/big-pickle", "opencode-go/minimax-m3"]);
      expect(found.default).toBe("opencode/big-pickle");
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("does not run OpenCode 1's verbose command when ACP answered", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-discover-race-"));
    try {
      const found = await discoverOpenCodeModels({
        ...process.env, HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle",
        FAKE_ACP_VERBOSE_FAIL_ONCE: join(scratch, "failed-once"),
      }, FAKE_CLI);
      expect(existsSync(join(scratch, "failed-once"))).toBe(false);
      expect(found.options[0]).toMatchObject({ id: "opencode/big-pickle" });
    } finally {
      await removeTempDir(scratch);
    }
  });

  // OpenCode 2 rejects `models --verbose`; before, that left the picker on
  // the invented, dead x-preview-f-free.
  it("still lists every model on OpenCode 2, where models --verbose fails", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-discover-v2-"));
    try {
      const found = await discoverOpenCodeModels({
        ...process.env, HOME: scratch, FAKE_ACP_MODELS_LIST: "v2",
        FAKE_ACP_MODELS: "opencode/claude-sonnet-5-5,opencode/longcat-2.5-preview-free",
      }, FAKE_CLI);
      expect(found.options.map((option) => option.id)).toEqual(["opencode/claude-sonnet-5-5", "opencode/longcat-2.5-preview-free"]);
      // OpenCode 2's ACP list carries no price, and an id ending in `-free`
      // is not one: both prices are unknown, so no model is preferred as free.
      expect(found.options.map((option) => option.price)).toEqual([undefined, undefined]);
      expect(found.default).toBe(preferredOpenCodeModel(["opencode/claude-sonnet-5-5", "opencode/longcat-2.5-preview-free"], null));
    } finally {
      await removeTempDir(scratch);
    }
  });

  it("offers nothing rather than an invented id when OpenCode cannot answer, and says why (P1-19)", async () => {
    const cli = join(tmpdir(), "no-such-opencode-binary");
    await expect(discoverOpenCodeModels({ ...process.env }, cli)).rejects.toThrow(`OpenCode could not list its models. Run \`${cli} models\` on the server to see why.`);
  });
});

describe("OpenCode turns without a sign-in gate", () => {
  const fixtures: Array<{ scratch: string; instance: ProviderInstance; recorder: EventRecorder }> = [];
  afterEach(async () => {
    for (const entry of fixtures.splice(0)) {
      entry.recorder.stop();
      await entry.instance.dispose();
      await removeTempDir(entry.scratch);
    }
    resetOpenCodeModelCache();
  });
  const open = async (instanceId: string, environmentFor: (scratch: string) => Record<string, string>) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-gate-"));
    const environment = environmentFor(scratch);
    const driver = createOpenCodeDriver(async () => ({ default: "", options: [] }));
    const instance = await driver.create({
      instanceId, displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, USERPROFILE: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: join(scratch, "data"),
        FAKE_ACP_LAUNCH_COUNT_FILE: join(scratch, "launches"), ...environment,
      },
    });
    const recorder = recordEvents(instance.adapter);
    fixtures.push({ scratch, instance, recorder });
    const launches = () => Number(readFileSync(join(scratch, "launches"), "utf8"));
    const run = async (threadId: string, model?: string) => {
      const { turnId } = await instance.adapter.sendTurn({ threadId, text: "hello", ...(model ? { model } : {}) });
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return { done, events: recorder.events.filter((event) => event.turnId === turnId) };
    };
    return { scratch, run, launches };
  };

  // OpenCode 2's plain `models` answers an empty list right after its
  // background service starts. The old pre-spawn check read that as "no
  // usable models" and refused every anonymous turn for 30 s.
  it("runs an anonymous free-model turn even when `opencode models` answers nothing", async () => {
    const f = await open("opencode-anonymous", () => ({
      FAKE_ACP_MODELS_LIST: "v2", FAKE_ACP_MODELS: "opencode/longcat-2.5-preview-free",
    }));
    const { done, events } = await f.run("t-anonymous", "opencode/longcat-2.5-preview-free");
    expect(done).toMatchObject({ ok: true });
    expect(events.some((event) => event.type === "runtime.error")).toBe(false);
  });

  it("shows a fix-your-key card for a rejected key and keeps the process for the retry", async () => {
    const f = await open("opencode-bad-key", (scratch) => ({
      OPENCODE_API_KEY: "sk-bogus", FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_RPC_FAILURE_FILE: join(scratch, "failure.json"),
    }));
    // recorded from opencode 1.18.27 with a bogus OPENCODE_API_KEY
    writeFileSync(join(f.scratch, "failure.json"), JSON.stringify({
      code: -32603, message: "Internal error: Invalid API key.", data: { service: "session", errorName: "APIError" },
    }));
    for (const attempt of [1, 2]) {
      const { done, events } = await f.run("t-bad-key", "opencode/big-pickle");
      expect(done, `attempt ${attempt}`).toMatchObject({ ok: false, stopReason: "auth_required" });
      const error = events.find((event) => event.type === "runtime.error");
      expect(error).toMatchObject({ setup: true, message: expect.stringContaining("Settings → API keys") });
      expect(error).not.toMatchObject({ message: expect.stringContaining("Internal error") });
    }
    // the retry reused the warm process instead of cold-starting OpenCode
    expect(f.launches()).toBe(1);
  });
});

// Measured on opencode 1.18.27: after `opencode auth login` and a model
// refresh, a conversation's pooled `opencode acp` still listed its old 7
// models, and the fallback ran big-pickle while saying the new OpenRouter
// model was "no longer offered".
describe("OpenCode after a login added since its process started", () => {
  const added = "openrouter/openai/gpt-4o-mini";
  const fixtures: Array<{ scratch: string; instance: ProviderInstance; recorder: EventRecorder }> = [];
  afterEach(async () => {
    for (const entry of fixtures.splice(0)) {
      entry.recorder.stop();
      await entry.instance.dispose();
      await removeTempDir(entry.scratch);
    }
    resetOpenCodeModelCache();
  });
  const open = async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-login-"));
    const modelsFile = join(scratch, "models");
    writeFileSync(modelsFile, "opencode/big-pickle");
    // the instance catalog already lists the new model (refreshed after login)
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle", added));
    const instance = await driver.create({
      instanceId: "opencode-login", displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, USERPROFILE: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: join(scratch, "data"),
        FAKE_ACP_MODELS_FILE: modelsFile, FAKE_ACP_LAUNCH_COUNT_FILE: join(scratch, "launches"),
        FAKE_ACP_RPC_APPEND_FILE: join(scratch, "rpc.jsonl"),
      },
    });
    const recorder = recordEvents(instance.adapter);
    fixtures.push({ scratch, instance, recorder });
    const run = async (model: string) => {
      const { turnId } = await instance.adapter.sendTurn({ threadId: "t-login", text: "hello", model });
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return { done, events: recorder.events.filter((event) => event.turnId === turnId) };
    };
    const launches = () => Number(readFileSync(join(scratch, "launches"), "utf8"));
    const prompts = () => readFileSync(join(scratch, "rpc.jsonl"), "utf8").trim().split("\n")
      .filter((line) => (JSON.parse(line) as { method: string }).method === "session/prompt").length;
    const login = () => {
      writeFileSync(modelsFile, `opencode/big-pickle,${added}`);
      mkdirSync(join(scratch, "data", "opencode"), { recursive: true });
      writeFileSync(join(scratch, "data", "opencode", "auth.json"), JSON.stringify({ openrouter: { type: "api", key: "sk-or-fixture" } }));
    };
    return { run, launches, prompts, login, modelsFile };
  };

  it("starts a fresh process once OpenCode's logins change, and runs the new model", async () => {
    const f = await open();
    expect((await f.run("opencode/big-pickle")).done).toMatchObject({ ok: true });
    f.login();
    const { done, events } = await f.run(added);
    expect(done).toMatchObject({ ok: true });
    expect(events.some((event) => event.type === "runtime.notice")).toBe(false);
    expect(events.find((event) => event.type === "session.started")).toMatchObject({ model: added });
    expect(f.launches()).toBe(2);
  });

  it("never swaps a model the catalog lists for another one, and retries on a fresh process", async () => {
    const f = await open();
    expect((await f.run("opencode/big-pickle")).done).toMatchObject({ ok: true });
    // the provider arrived some other way (no auth.json change): the pooled
    // process cannot know it
    writeFileSync(f.modelsFile, `opencode/big-pickle,${added}`);
    const stale = await f.run(added);
    expect(stale.done).toMatchObject({ ok: false });
    expect(stale.events.some((event) => event.type === "runtime.notice")).toBe(false);
    expect(stale.events.find((event) => event.type === "runtime.error")).toMatchObject({ message: expect.stringContaining(added) });
    // nothing ran: the only prompt so far is the first turn's
    expect(f.prompts()).toBe(1);
    const retry = await f.run(added);
    expect(retry.done).toMatchObject({ ok: true });
    expect(f.launches()).toBe(2);
  });
});

describe("OpenCode catalog probes", () => {
  afterEach(() => resetOpenCodeModelCache());

  // A probe in a folder outside git lands in OpenCode's global project, so
  // `opencode run --continue` in any other such folder resumed it (checked on
  // 1.18.27: an own-repo folder keeps its sessions out of that list).
  it("runs in a folder that is its own git project", async () => {
    try {
      execFileSync("git", ["--version"], { stdio: "ignore" });
    } catch {
      return;
    }
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-probe-folder-"));
    try {
      const rpc = join(scratch, "rpc.jsonl");
      await discoverOpenCodeModels({ ...process.env, HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_RPC_APPEND_FILE: rpc }, FAKE_CLI);
      const folder = (readFileSync(rpc, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method: string; cwd: string })
        .find((entry) => entry.method === "session/new"))!.cwd;
      const root = execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], { cwd: folder, encoding: "utf8" }).trim();
      expect(root).toMatch(/^[0-9a-f]{40,64}$/u);
      // .native on both sides: git prints Windows' long path, while the temp
      // folder can arrive as its 8.3 short name (C:\Users\RUNNER~1\…), which
      // only the native resolver expands
      expect(realpathSync.native(execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: folder, encoding: "utf8" }).trim()))
        .toBe(realpathSync.native(folder));
      // once: a second probe keeps the same project
      resetOpenCodeModelCache();
      await discoverOpenCodeModels({ ...process.env, HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle" }, FAKE_CLI);
      expect(execFileSync("git", ["rev-list", "--max-parents=0", "HEAD"], { cwd: folder, encoding: "utf8" }).trim()).toBe(root);
    } finally {
      await removeTempDir(scratch);
    }
  });
});

describe("OpenCode access to folders OpenMaus owns", () => {
  it("names the attachments folder and only this bot's shared folder", () => {
    expect(openCodeOwnedDirectories("bot-7")).toEqual([ATTACHMENTS_DIR, workspaceDir("bot-7")]);
    expect(openCodeOwnedDirectories("..")).toEqual([ATTACHMENTS_DIR]);
    expect(openCodeOwnedDirectories("../other")).toEqual([ATTACHMENTS_DIR]);
    expect(openCodeOwnedDirectories()).toEqual([ATTACHMENTS_DIR]);
  });

  // OpenCode loads opencode.json, .opencode/ and AGENTS.md from every folder
  // above its working folder. Measured on 1.18.27: an Ask-mode turn allowed
  // into task-workspaces/<bot> wrote an opencode.json there allowing every
  // folder, and the bot's next conversation then read $HOME with no card.
  it.each([
    ["a conversation's own folder", join(TASK_WORKSPACES_DIR, "bot-7", "thread-1")],
    ["the bot's shared folder (a room's)", workspaceDir("bot-7")],
    ["a folder inside the shared one", join(workspaceDir("bot-7"), "memory")],
    ["the attachments folder", ATTACHMENTS_DIR],
    ["OpenMaus's data folder", dirname(ATTACHMENTS_DIR)],
    ["a project folder", join(tmpdir(), "project")],
  ])("never allows the working folder or a folder above it: %s", (_label, cwd) => {
    const inside = (path: string, folder: string) => {
      const rest = relative(folder, path);
      return rest === "" || (!rest.startsWith("..") && !isAbsolute(rest));
    };
    const allowed = openCodeOwnedDirectories("bot-7", cwd);
    for (const directory of allowed) expect(inside(cwd, directory), directory).toBe(false);
    // earlier conversations are never on the list: their parent sits above
    // every conversation's working folder
    expect(allowed).not.toContain(join(TASK_WORKSPACES_DIR, "bot-7"));
  });

  it("switches off project config only in OpenMaus's own working folders", () => {
    expect(openMausOwnsWorkingFolder(join(TASK_WORKSPACES_DIR, "bot-7", "thread-1"))).toBe(true);
    expect(openMausOwnsWorkingFolder(workspaceDir("bot-7"))).toBe(true);
    expect(openMausOwnsWorkingFolder(TASK_WORKSPACES_DIR)).toBe(false);
    expect(openMausOwnsWorkingFolder(join(tmpdir(), "project"))).toBe(false);
    expect(openMausOwnsWorkingFolder(`${TASK_WORKSPACES_DIR}-elsewhere`)).toBe(false);
  });

  // OpenCode merges OPENCODE_PERMISSION over the person's config and an
  // object replaces a string (checked with `opencode debug config` on
  // 1.18.27), so OpenMaus's folder map turned their "deny" into "ask".
  it("keeps the person's single folder rule ahead of OpenMaus's folders", () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-folder-rule-"));
    try {
      const configDir = join(scratch, "config", "opencode");
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, "opencode.jsonc"), [
        "{",
        "  // the person's own rule",
        '  "permission": { "external_directory": "deny", /* no folders */ "bash": "ask", },',
        "}",
      ].join("\n"));
      const env = { HOME: scratch, XDG_CONFIG_HOME: join(scratch, "config") };
      const project = join(scratch, "project", "src");
      mkdirSync(project, { recursive: true });
      expect(configuredOpenCodeFolderAction(env, project, true)).toBe("deny");
      // a project map replaces the string, exactly as in OpenCode
      writeFileSync(join(scratch, "project", "opencode.json"), JSON.stringify({ permission: { external_directory: { "/srv/*": "allow" } } }));
      expect(configuredOpenCodeFolderAction(env, project, true)).toBeUndefined();
      // unless project config is off
      expect(configuredOpenCodeFolderAction(env, project, false)).toBe("deny");
      expect(configuredOpenCodeFolderAction({ ...env, OPENCODE_CONFIG_CONTENT: '{"permission":{"external_directory":"ask"}}' }, project, false)).toBe("ask");
    } finally {
      void removeTempDir(scratch);
    }
  });

  it("carries the person's deny into a turn's folder policy", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-deny-"));
    const dump = join(scratch, "env.json");
    mkdirSync(join(scratch, "opencode"), { recursive: true });
    writeFileSync(join(scratch, "opencode", "opencode.json"), JSON.stringify({ permission: { external_directory: "deny" } }));
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: "opencode-deny", displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: { HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_DUMP: dump },
    });
    const recorder = recordEvents(instance.adapter);
    const cwd = join(TASK_WORKSPACES_DIR, "bot-7", "thread-deny");
    mkdirSync(cwd, { recursive: true });
    try {
      await instance.adapter.sendTurn({ threadId: "t-deny", botId: "bot-7", text: "hi", model: "opencode/big-pickle", approvalMode: "ask", cwd });
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      const env = (JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env;
      expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      expect(Object.entries(JSON.parse(env.OPENCODE_PERMISSION).external_directory)).toEqual([
        ["*", "deny"],
        ...openCodeOwnedDirectories("bot-7", cwd).flatMap((directory) => [[directory, "allow"], [join(directory, "*"), "allow"]]),
      ]);
    } finally {
      recorder.stop();
      await instance.dispose();
      await removeTempDir(cwd);
      await removeTempDir(scratch);
    }
  });

  it.each(["ask", "full"] as const)("turns off OpenCode's helpers where Hattera's are there, in %s turns, and nothing else", async (approvalMode) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-helpers-"));
    const dump = join(scratch, "env.json");
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: `opencode-helpers-${approvalMode}`, displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: { HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_DUMP: dump },
    });
    const recorder = recordEvents(instance.adapter);
    const permission = async (env: Record<string, string>) => {
      const threadId = `t-helpers-${Math.random()}`;
      await instance.adapter.sendTurn({ threadId, botId: "bot-7", text: "go", model: "opencode/big-pickle", approvalMode, cwd: scratch,
        integrations: { agents: { command: process.execPath, args: ["-e", ""], env } } });
      await recorder.until((event) => event.type === "turn.completed" && event.threadId === threadId);
      return JSON.parse((JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env.OPENCODE_PERMISSION ?? "{}");
    };
    try {
      const before = await permission({});
      expect(before.task).toBe(approvalMode === "full" ? "allow" : undefined);
      expect(await permission({ OMB_ROUTING_SPINE: "1" })).toEqual({ ...before, task: "deny" });
      mkdirSync(join(scratch, "opencode", "agents"), { recursive: true });
      writeFileSync(join(scratch, "opencode", "agents", "tester.md"), "x");
      expect(await permission({ OMB_ROUTING_SPINE: "1" })).toEqual(before);
    } finally {
      recorder.stop();
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });

  it.each([["ask", false], ["full", true]] as const)("sets OpenCode's folder policy for %s turns", async (approvalMode, full) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-permission-"));
    const dump = join(scratch, "env.json");
    const driver = createOpenCodeDriver(async () => catalog("opencode/big-pickle"));
    const instance = await driver.create({
      instanceId: `opencode-permission-${approvalMode}`, displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch,
        FAKE_ACP_MODELS: "opencode/big-pickle", FAKE_ACP_DUMP: dump,
        OPENCODE_PERMISSION: JSON.stringify({ bash: "ask", external_directory: { "/srv/shared/*": "deny" } }),
      },
    });
    const recorder = recordEvents(instance.adapter);
    try {
      await instance.adapter.sendTurn({ threadId: "t-permission", botId: "bot-7", text: "read the attachment", model: "opencode/big-pickle", approvalMode });
      expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
      const policy = JSON.parse((JSON.parse(readFileSync(dump, "utf8")) as { env: Record<string, string> }).env.OPENCODE_PERMISSION);
      if (full) {
        expect(policy).toMatchObject({ "*": "allow", external_directory: "allow" });
        return;
      }
      // the person's own rules stay, first; OpenMaus's folders are allowed
      // after them; nothing else is widened. A project folder of the
      // person's keeps its own OpenCode config.
      expect(JSON.parse(readFileSync(dump, "utf8")).env.OPENCODE_DISABLE_PROJECT_CONFIG).toBeUndefined();
      expect(policy.bash).toBe("ask");
      expect(Object.entries(policy.external_directory)).toEqual([
        ["/srv/shared/*", "deny"],
        ...openCodeOwnedDirectories("bot-7").flatMap((directory) => [[directory, "allow"], [join(directory, "*"), "allow"]]),
      ]);
    } finally {
      recorder.stop();
      await instance.dispose();
      await removeTempDir(scratch);
    }
  });
});

describe("OpenCode session variants", () => {
  const model = "opencode/reasoner";
  const secondModel = "opencode/other";
  const plainModel = "opencode/plain";
  const variantConfig = (ids: string[], currentValue = ids[0], id = "effort") => ({
    id, currentValue, options: ids.map((value) => ({ value, name: value })),
  });
  const sessionOptions = (ids: string[], currentValue = ids[0]) => [
    { id: "model", type: "select", currentValue: model, options: [{ value: model, name: model }] },
    { ...variantConfig(ids, currentValue), type: "select", category: "thought_level" },
  ];
  const fixtures: Array<{ scratch: string; instance: ProviderInstance; recorder: EventRecorder }> = [];
  const fixture = async (variants: Record<string, unknown>, environment: Record<string, string> = {}) => {
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-variants-"));
    const dump = join(scratch, "rpc");
    const driver = createOpenCodeDriver(async () => catalog(model, secondModel, plainModel));
    const instance = await driver.create({
      instanceId: "opencode-variant-test", displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch,
        OPENCODE_API_KEY: "fixture-key", FAKE_ACP_MODELS: [model, secondModel, plainModel].join(","),
        FAKE_ACP_VARIANTS: JSON.stringify(variants), FAKE_ACP_DUMP: dump,
        FAKE_ACP_RPC_DUMP: `${dump}.methods.json`, ...environment,
      },
    });
    const recorder = recordEvents(instance.adapter);
    fixtures.push({ scratch, instance, recorder });
    const run = async (input: Partial<SendTurnInput> = {}) => {
      promptsBefore = promptCount();
      pidBefore = dumpPid();
      const { turnId } = await instance.adapter.sendTurn({ threadId: "variant-thread", text: "fixture", model, ...input });
      const done = await recorder.until((event) => event.type === "turn.completed" && event.turnId === turnId);
      return { done, events: recorder.events.filter((event) => event.turnId === turnId) };
    };
    const calls = (): Array<{ params: { sessionId: string; configId: string; value: string } }> => (
      existsSync(`${dump}.config.json`) ? JSON.parse(readFileSync(`${dump}.config.json`, "utf8")) : []
    );
    // the fake's methods file accumulates for the whole (pooled) process, so
    // "was the LAST run prompted" is a count delta, not an includes()
    const promptCount = () =>
      (existsSync(`${dump}.methods.json`) ? JSON.parse(readFileSync(`${dump}.methods.json`, "utf8")) as string[] : [])
        .filter((method) => method === "session/prompt").length;
    const dumpPid = () => (existsSync(dump) ? JSON.parse(readFileSync(dump, "utf8")).pid as number | undefined : undefined);
    let promptsBefore = 0;
    let pidBefore: number | undefined;
    const prompted = () => dumpPid() === pidBefore ? promptCount() > promptsBefore : promptCount() > 0;
    return { instance, recorder, run, calls, prompted, dump };
  };
  afterEach(async () => {
    for (const entry of fixtures.splice(0)) {
      entry.recorder.stop();
      await entry.instance.dispose();
      await removeTempDir(entry.scratch);
    }
  });

  it("omission observes the agent default without sending an effort setter", async () => {
    const f = await fixture({ [model]: variantConfig(["none", "minimal", "high"]) });
    const { done, events } = await f.run();
    expect(done).toMatchObject({ ok: true });
    expect(f.calls()).toEqual([]);
    expect(f.instance.adapter.capabilities.modelVariants).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({
      type: "session.model-variants", model, variants: { options: [
        { id: "none", label: "none" }, { id: "minimal", label: "minimal" }, { id: "high", label: "high" },
      ], currentValue: "none" },
    }));
  });

  it.each(["minimal", "none", "default", "custom/Deep_mode"])("applies advertised opaque variant %s", async (variant) => {
    const f = await fixture({ [model]: variantConfig(["low", variant], "low", "thinking-depth") });
    expect((await f.run({ variant })).done).toMatchObject({ ok: true });
    expect(f.calls()).toEqual([{ method: "session/set_config_option", params: {
      sessionId: "fake-acp-session", configId: "thinking-depth", value: variant,
    } }]);
    expect(JSON.parse(readFileSync(`${f.dump}.selection.json`, "utf8"))).toMatchObject({ variant });
  });

  it.each(["none", "default"])("rejects unadvertised %s before any prompt", async (variant) => {
    const f = await fixture({ [model]: variantConfig(["minimal", "low", "high"]) });
    expect((await f.run({ variant })).done).toMatchObject({ ok: false });
    expect(f.prompted()).toBe(false);
    expect(f.calls()).toEqual([]);
  });

  it("allows a model without configurable reasoning, but rejects an explicit variant", async () => {
    const f = await fixture({});
    const first = await f.run();
    expect(first.done).toMatchObject({ ok: true });
    expect(first.events).toContainEqual(expect.objectContaining({ type: "session.model-variants", variants: { options: [] } }));
    expect((await f.run({ variant: "high" })).done).toMatchObject({ ok: false });
    expect(f.prompted()).toBe(false);
  });

  it("uses model-dependent grouped options returned by the model switch", async () => {
    const f = await fixture({
      [model]: variantConfig(["none", "low"]),
      [secondModel]: { id: "depth", currentValue: "minimal", options: [{ group: "Quality", options: [
        { value: "minimal", name: "Minimal" }, { value: "custom-deep", name: "Deep" },
      ] }] },
    });
    const { done, events } = await f.run({ model: secondModel, variant: "custom-deep" });
    expect(done).toMatchObject({ ok: true });
    expect(f.calls().map((entry) => entry.params)).toEqual([
      { sessionId: "fake-acp-session", configId: "model", value: secondModel },
      { sessionId: "fake-acp-session", configId: "depth", value: "custom-deep" },
    ]);
    expect(events.filter((event) => event.type === "session.model-variants").at(-1)).toMatchObject({
      model: secondModel, variants: { options: [{ id: "minimal", label: "Minimal" }, { id: "custom-deep", label: "Deep" }], currentValue: "custom-deep" },
    });
    expect((await f.run({ model: secondModel, variant: "none" })).done).toMatchObject({ ok: false });
    expect(f.prompted()).toBe(false);
  });

  it("reapplies an explicit choice on resume and targets only its native session", async () => {
    const f = await fixture({ [model]: variantConfig(["low", "high"]) });
    expect((await f.run({ variant: "high" })).done).toMatchObject({ ok: true });
    const { done, events } = await f.run({ threadId: "resumed-thread", resumeCursor: "native-resumed", variant: "high" });
    expect(done).toMatchObject({ ok: true, threadId: "resumed-thread" });
    expect(f.calls().map((entry) => entry.params)).toEqual([{ sessionId: "native-resumed", configId: "effort", value: "high" }]);
    expect(events.filter((event) => event.type === "session.model-variants").every((event) => event.threadId === "resumed-thread")).toBe(true);
  });

  it.each(["FAKE_ACP_VARIANT_STICKS", "FAKE_ACP_EMPTY_VARIANT_ACK"])("requires confirmation when %s", async (flag) => {
    const f = await fixture({ [model]: variantConfig(["low", "high"]) }, { [flag]: "1" });
    expect((await f.run({ variant: "high" })).done).toMatchObject({ ok: false });
    expect(f.prompted()).toBe(false);
  });

  it("keeps simultaneous conversations and their selected variants separate", async () => {
    const f = await fixture({ [model]: variantConfig(["low", "high"]) });
    const results = await Promise.all([
      f.run({ threadId: "conversation-a", resumeCursor: "native-a", variant: "high" }),
      f.run({ threadId: "conversation-b", resumeCursor: "native-b", variant: "low" }),
    ]);
    for (const [index, result] of results.entries()) {
      const threadId = index === 0 ? "conversation-a" : "conversation-b";
      expect(result.done).toMatchObject({ ok: true, threadId });
      expect(result.events.every((event) => event.threadId === threadId)).toBe(true);
      expect(result.events.filter((event) => event.type === "session.model-variants").at(-1)).toMatchObject({
        threadId, variants: { currentValue: index === 0 ? "high" : "low" },
      });
      expect(result.events.find((event) => event.type === "session.started")).toMatchObject({
        sessionId: index === 0 ? "native-a" : "native-b",
      });
    }
  });

  it("consumes preprompt config updates but ignores other sessions and replay", async () => {
    const updates = [
      { after: "session/new", configOptions: sessionOptions(["low", "high"], "high") },
      { after: "session/new", sessionId: "another-session", configOptions: sessionOptions(["foreign"]) },
      { after: "session/new", replay: true, configOptions: sessionOptions(["replayed"]) },
      { after: "session/prompt", configOptions: sessionOptions(["low", "high"], "low") },
    ];
    const f = await fixture({ [model]: variantConfig(["low", "high"]) }, { FAKE_ACP_CONFIG_UPDATES: JSON.stringify(updates) });
    const { done, events } = await f.run();
    expect(done).toMatchObject({ ok: true });
    const variants = events.filter((event) => event.type === "session.model-variants");
    expect(variants.map((event) => event.variants.currentValue)).toEqual(["low", "high", "low"]);
    expect(variants.every((event) => event.threadId === "variant-thread")).toBe(true);
  });

  it("does not overwrite a newer notification with the effort acknowledgement", async () => {
    const f = await fixture({ [model]: variantConfig(["low", "high"]) }, {
      FAKE_ACP_CONFIG_UPDATES: JSON.stringify([{ after: "effort", configOptions: sessionOptions(["low"], "low") }]),
    });
    expect((await f.run({ variant: "high" })).done).toMatchObject({ ok: false });
    expect(f.prompted()).toBe(false);
  });

  // Zen retired x-preview-f-free (and the Ox Alpha preview before it);
  // OpenCode answers -32602 "model not found", so a bot that saved it failed
  // every turn in about half a second.
  it.each(["opencode/x-preview-f-free", "opencode-go/ox-alpha-free"])(
    "runs a retired saved model %s on the catalog default and says so once",
    async (retired) => {
      const f = await fixture({ [model]: variantConfig(["low", "high"]) });
      const first = await f.run({ model: retired, variant: "high" });
      expect(first.done).toMatchObject({ ok: true });
      const notices = first.events.filter((event) => event.type === "runtime.notice");
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({ message: expect.stringContaining(retired) });
      expect(notices[0]).toMatchObject({ message: expect.stringContaining(model) });
      expect(first.events.find((event) => event.type === "session.started")).toMatchObject({ model });
      expect(first.events.filter((event) => event.type === "session.model-variants").at(-1)).toMatchObject({ model });
      // Already on the default and the saved variant belonged to the retired
      // model: neither the model nor the effort is touched.
      expect(f.calls()).toEqual([]);

      const second = await f.run({ model: retired });
      expect(second.done).toMatchObject({ ok: true });
      expect(second.events.some((event) => event.type === "runtime.notice")).toBe(false);
    },
  );

  // The app hid an unprefixed notice with the tool steps (Tool calls is off
  // by default); `notice:` makes it a status row (src/lib/activity-runs.ts).
  it("is stored as a status row the person always sees", () => {
    const source = readFileSync(new URL("../../runtime.ts", import.meta.url), "utf8");
    const handler = source.slice(source.indexOf('case "runtime.notice":'), source.indexOf('case "runtime.error":'));
    expect(handler).toMatch(/kind: "activity", tool: \{ name: `notice: \$\{event\.message[^`]*`, ok: true \}/);
  });

  it("still switches to a model the session offers", async () => {
    const f = await fixture({});
    expect((await f.run({ model: secondModel })).done).toMatchObject({ ok: true });
    expect(f.calls().map((entry) => entry.params)).toEqual([{ sessionId: "fake-acp-session", configId: "model", value: secondModel }]);
  });
});

describe("OpenCode model choice without a saved model", () => {
  const fixtures: Array<{ scratch: string; instance: ProviderInstance; recorder: EventRecorder }> = [];
  afterEach(async () => {
    for (const entry of fixtures.splice(0)) {
      entry.recorder.stop();
      await entry.instance.dispose();
      await removeTempDir(entry.scratch);
    }
    resetOpenCodeModelCache();
  });

  // OpenCode 2 with a key starts every session on a paid model (measured:
  // opencode/claude-sonnet-5-5 on 2.0.20). An empty pick must not bill when
  // OpenCode listed a model free.
  it("runs a model OpenCode listed free, not OpenCode's own paid default", async () => {
    parseOpenCodeModelsOutput([
      "opencode/claude-sonnet-5-5", JSON.stringify({ cost: { input: 3, output: 15 } }),
      "opencode/longcat-2.5-preview-free", JSON.stringify({ cost: { input: 0, output: 0 } }),
    ].join("\n"));
    const scratch = mkdtempSync(join(tmpdir(), "omb-opencode-paid-default-"));
    const dump = join(scratch, "rpc");
    const driver = createOpenCodeDriver(async () => ({ default: "", options: [] }));
    const instance = await driver.create({
      instanceId: "opencode-paid-default", displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, OPENCODE_API_KEY: "fixture-key",
        FAKE_ACP_MODELS: "opencode/claude-sonnet-5-5,opencode/longcat-2.5-preview-free", FAKE_ACP_DUMP: dump,
      },
    });
    const recorder = recordEvents(instance.adapter);
    fixtures.push({ scratch, instance, recorder });
    await instance.adapter.sendTurn({ threadId: "t-no-model", text: "hello" });
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    expect(recorder.events.find((event) => event.type === "session.started")).toMatchObject({
      model: "opencode/longcat-2.5-preview-free",
    });
    expect(recorder.events.some((event) => event.type === "runtime.notice")).toBe(false);
    expect(JSON.parse(readFileSync(`${dump}.config.json`, "utf8"))).toEqual([{
      method: "session/set_config_option",
      params: { sessionId: "fake-acp-session", configId: "model", value: "opencode/longcat-2.5-preview-free" },
    }]);
  });

  // OpenCode 2 prints no `models --verbose`: the same guard holds through
  // OpenCode's own catalog file, the one the process runs with.
  const firstTurn = async (name: string, catalog: unknown) => {
    const scratch = mkdtempSync(join(tmpdir(), `omb-opencode-${name}-`));
    if (catalog !== undefined) writeOpenCodeCatalog(join(scratch, "cache"), catalog);
    const dump = join(scratch, "rpc");
    const driver = createOpenCodeDriver(async () => ({ default: "", options: [] }));
    const instance = await driver.create({
      instanceId: `opencode-${name}`, displayName: "OpenCode", enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false, workspace: scratch },
      environment: {
        HOME: scratch, XDG_CONFIG_HOME: scratch, XDG_DATA_HOME: scratch, XDG_CACHE_HOME: join(scratch, "cache"), OPENCODE_API_KEY: "fixture-key",
        FAKE_ACP_MODELS_LIST: "v2", FAKE_ACP_MODELS: "opencode/claude-sonnet-5-5,opencode/longcat-2.5-preview-free", FAKE_ACP_DUMP: dump,
      },
    });
    const recorder = recordEvents(instance.adapter);
    fixtures.push({ scratch, instance, recorder });
    await instance.adapter.sendTurn({ threadId: "t-no-model", text: "hello" });
    expect(await recorder.until((event) => event.type === "turn.completed")).toMatchObject({ ok: true });
    return (recorder.events.find((event) => event.type === "session.started") as { model?: string } | undefined)?.model;
  };

  it("runs a model OpenCode 2's catalog file lists free, not OpenCode's own paid default", async () => {
    expect(await firstTurn("v2-paid-default", ZEN_CATALOG)).toBe("opencode/longcat-2.5-preview-free");
  });

  it("keeps OpenCode's own pick when its catalog file is missing or lists no model free", async () => {
    expect(await firstTurn("v2-no-catalog", undefined)).toBe("opencode/claude-sonnet-5-5");
    expect(await firstTurn("v2-all-paid", { opencode: { id: "opencode", models: {
      "claude-sonnet-5-5": { cost: { input: 3, output: 15 } }, "longcat-2.5-preview-free": { cost: { input: 1, output: 1 } },
    } } })).toBe("opencode/claude-sonnet-5-5");
  });
});

/** OpenCode's models catalog file (models.dev's api.json shape, as the real
 * CLI reads it in opencode-variants.e2e.test.ts), written under a temporary
 * XDG cache folder, optionally dated `ageMs` ago. */
function writeOpenCodeCatalog(cacheHome: string, catalog: unknown, ageMs = 0): string {
  const path = join(cacheHome, "opencode", "models.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof catalog === "string" ? catalog : JSON.stringify(catalog));
  if (ageMs) {
    const when = (Date.now() - ageMs) / 1000;
    utimesSync(path, when, when);
  }
  return path;
}

const ZEN_CATALOG = {
  opencode: {
    id: "opencode", name: "OpenCode Zen", env: ["OPENCODE_API_KEY"], npm: "@ai-sdk/openai-compatible", api: "https://opencode.ai/zen/v1",
    models: {
      "claude-sonnet-5-5": { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", tool_call: true, cost: { input: 3, output: 15, cache_read: 0.3 }, limit: { context: 200_000, output: 64_000 } },
      "longcat-2.5-preview-free": { id: "longcat-2.5-preview-free", name: "LongCat 2.5 Preview Free", tool_call: true, cost: { input: 0, output: 0 }, limit: { context: 128_000, output: 32_000 } },
      "big-pickle": { id: "big-pickle", name: "Big Pickle", tool_call: true, cost: { input: 0, output: 0 } },
      "no-cost": { id: "no-cost", name: "No Cost Field", tool_call: true },
      "odd-cost": { id: "odd-cost", name: "Odd Cost", tool_call: true, cost: { input: "0", output: 0 } },
    },
  },
  openrouter: {
    id: "openrouter", name: "OpenRouter", env: ["OPENROUTER_API_KEY"],
    models: { "vendor-x/model-y": { id: "vendor-x/model-y", name: "Model Y", cost: { input: 1, output: 2 } } },
  },
};

describe("OpenCode 2 prices from OpenCode's own catalog file", () => {
  const scratches: string[] = [];
  const scratch = () => {
    const dir = mkdtempSync(join(tmpdir(), "omb-opencode-listed-"));
    scratches.push(dir);
    return dir;
  };
  afterEach(async () => {
    resetOpenCodeModelCache();
    for (const dir of scratches.splice(0)) await removeTempDir(dir);
  });

  it("reads the file OpenCode reads: OPENCODE_MODELS_PATH, else the XDG cache of the environment it runs with", () => {
    expect(openCodeModelsPath({ HOME: "/h" })).toBe(join("/h", ".cache", "opencode", "models.json"));
    expect(openCodeModelsPath({ HOME: "/h", XDG_CACHE_HOME: "/c" })).toBe(join("/c", "opencode", "models.json"));
    expect(openCodeModelsPath({ HOME: "/h", XDG_CACHE_HOME: "/c", OPENCODE_MODELS_PATH: "/m.json" })).toBe("/m.json");
  });

  it("maps providerID/modelID exactly, splitting at the first slash, and prices from cost only", () => {
    const dir = scratch();
    writeOpenCodeCatalog(join(dir, "cache"), ZEN_CATALOG);
    const listed = openCodeListedPrices({ HOME: dir, XDG_CACHE_HOME: join(dir, "cache") });
    expect(listed("opencode/longcat-2.5-preview-free")).toMatchObject({ basis: "free", source: "provider-listed", asOf: expect.any(Number) });
    expect(listed("opencode/claude-sonnet-5-5")).toMatchObject({ basis: "metered", usdPerMTok: { input: 3, output: 15 }, source: "provider-listed" });
    expect(listed("openrouter/vendor-x/model-y")).toMatchObject({ basis: "metered", usdPerMTok: { input: 1, output: 2 } });
    // Not listed, listed without a cost, or with a malformed one: unknown.
    for (const id of ["opencode/absent-free", "opencode/no-cost", "opencode/odd-cost", "openrouter/vendor-x", "longcat-2.5-preview-free", "zen/longcat-2.5-preview-free"]) {
      expect(listed(id), id).toBeUndefined();
    }
  });

  it("knows nothing when the file is missing, unreadable or not shaped as models.dev's catalog", () => {
    for (const content of [undefined, "{ not json", "[]", JSON.stringify({ opencode: { models: [] } }), JSON.stringify({ opencode: { id: "opencode" } })]) {
      const dir = scratch();
      if (content !== undefined) writeOpenCodeCatalog(join(dir, "cache"), content);
      const listed = openCodeListedPrices({ HOME: dir, XDG_CACHE_HOME: join(dir, "cache") });
      expect(listed("opencode/longcat-2.5-preview-free"), String(content)).toBeUndefined();
    }
  });

  const discover = (dir: string, extra: Record<string, string> = {}) => discoverOpenCodeModels({
    ...process.env, HOME: dir, XDG_CACHE_HOME: join(dir, "cache"), FAKE_ACP_MODELS_LIST: "v2",
    FAKE_ACP_MODELS: "opencode/claude-sonnet-5-5,opencode/longcat-2.5-preview-free,opencode/absent-free", ...extra,
  }, FAKE_CLI);

  it("dates each price by the file, so a free price on a file over a day old reads unknown and is not preferred", async () => {
    const dir = scratch();
    const path = writeOpenCodeCatalog(join(dir, "cache"), ZEN_CATALOG, 2 * 24 * 60 * 60 * 1000);
    const price = openCodeListedPrices({ HOME: dir, XDG_CACHE_HOME: join(dir, "cache") })("opencode/longcat-2.5-preview-free");
    expect(price).toMatchObject({ basis: "free", source: "provider-listed" });
    expect((price as { asOf?: number }).asOf).toBe(Math.floor(statSync(path).mtimeMs));
    expect(modelPriceOf(price)).toEqual({ basis: "unknown", source: "unknown" });
    expect((await discover(dir)).default).toBe("opencode/claude-sonnet-5-5");
  });

  it("prices OpenCode 2's ACP list from the file and prefers the model it lists free over OpenCode's paid pick", async () => {
    const dir = scratch();
    writeOpenCodeCatalog(join(dir, "cache"), ZEN_CATALOG);
    const found = await discover(dir);
    expect(found.options.map((option) => [option.id, option.price && { basis: option.price.basis, source: option.price.source }])).toEqual([
      ["opencode/claude-sonnet-5-5", { basis: "metered", source: "provider-listed" }],
      ["opencode/longcat-2.5-preview-free", { basis: "free", source: "provider-listed" }],
      // The file does not list it: unknown, whatever its id says.
      ["opencode/absent-free", undefined],
    ]);
    expect(found.default).toBe("opencode/longcat-2.5-preview-free");
  });

  it("follows OPENCODE_MODELS_PATH when the process has it", async () => {
    const dir = scratch();
    const path = writeOpenCodeCatalog(join(dir, "elsewhere"), ZEN_CATALOG);
    expect((await discover(dir, { OPENCODE_MODELS_PATH: path })).default).toBe("opencode/longcat-2.5-preview-free");
  });

  it("leaves every price unknown and OpenCode's pick standing without the file", async () => {
    const found = await discover(scratch());
    expect(found.options.map((option) => option.price)).toEqual([undefined, undefined, undefined]);
    expect(found.default).toBe("opencode/claude-sonnet-5-5");
  });

  // Hattera's own models.dev catalog, as the store gives it: trimmed, so a
  // model must call tools and take text to be in it.
  const modelsDev = (updatedAt: number, costs: Record<string, { input: number; output: number } | undefined>, extra: Record<string, unknown> = {}) => {
    const models = Object.fromEntries(Object.entries(costs).map(([id, cost]) => [id, {
      id, name: id, tool_call: true, modalities: { input: ["text"], output: ["text"] }, ...(cost ? { cost } : {}), ...(extra[id] as object | undefined),
    }]));
    return { updatedAt: new Date(updatedAt).toISOString(), providers: trimModelsDevCatalog({ opencode: { id: "opencode", name: "OpenCode Zen", env: [], models } }) };
  };
  const DAY = 24 * 60 * 60 * 1000;

  it("keeps a free model free on a stale OpenCode file when Hattera's models.dev catalog is fresh, dated by the catalog", async () => {
    const dir = scratch();
    writeOpenCodeCatalog(join(dir, "cache"), ZEN_CATALOG, 2 * DAY);
    const fetchedAt = Date.now() - 60_000;
    setOpenCodeModelsDevSource(() => modelsDev(fetchedAt, { "longcat-2.5-preview-free": { input: 0, output: 0 }, "claude-sonnet-5-5": { input: 3, output: 15 } }));
    const found = await discover(dir);
    expect(found.options[1]?.price).toEqual({ basis: "free", source: "provider-listed", asOf: Math.floor(Date.parse(new Date(fetchedAt).toISOString())) });
    expect(found.default).toBe("opencode/longcat-2.5-preview-free");
  });

  it("takes the fresher OpenCode file over an older catalog: a beta the file now lists paid is paid", async () => {
    const dir = scratch();
    const paid = structuredClone(ZEN_CATALOG);
    paid.opencode.models["longcat-2.5-preview-free"].cost = { input: 0.5, output: 2 };
    const path = writeOpenCodeCatalog(join(dir, "cache"), paid);
    setOpenCodeModelsDevSource(() => modelsDev(Date.now() - DAY / 2, { "longcat-2.5-preview-free": { input: 0, output: 0 } }));
    const found = await discover(dir);
    expect(found.options[1]?.price).toEqual({ basis: "metered", usdPerMTok: { input: 0.5, output: 2 }, source: "provider-listed", asOf: Math.floor(statSync(path).mtimeMs) });
    expect(found.default).toBe("opencode/claude-sonnet-5-5");
  });

  it("uses the file alone for what the catalog leaves out, and the catalog alone without the file, by exact key", async () => {
    const fresh = Date.now() - 60_000;
    // The trimmed catalog drops a deprecated model; the file still lists it.
    setOpenCodeModelsDevSource(() => modelsDev(fresh, { "longcat-2.5-preview-free": { input: 0, output: 0 } }, { "longcat-2.5-preview-free": { status: "deprecated" } }));
    const withFile = scratch();
    writeOpenCodeCatalog(join(withFile, "cache"), ZEN_CATALOG);
    expect((await discover(withFile)).options[1]?.price).toMatchObject({ basis: "free", source: "provider-listed" });
    setOpenCodeModelsDevSource(() => modelsDev(fresh, { "longcat-2.5-preview-free": { input: 0, output: 0 } }));
    const found = await discover(scratch());
    expect(found.options.map((option) => option.price?.basis)).toEqual([undefined, "free", undefined]);
  });

  it("ignores Hattera's catalog when the process reads its own OPENCODE_MODELS_PATH", async () => {
    const dir = scratch();
    const path = writeOpenCodeCatalog(join(dir, "elsewhere"), { opencode: { id: "opencode", models: { "claude-sonnet-5-5": { cost: { input: 3, output: 15 } } } } });
    setOpenCodeModelsDevSource(() => modelsDev(Date.now(), { "longcat-2.5-preview-free": { input: 0, output: 0 } }));
    const found = await discover(dir, { OPENCODE_MODELS_PATH: path });
    expect(found.options.map((option) => option.price?.basis)).toEqual(["metered", undefined, undefined]);
  });

  it("reads the file again on every refresh: a free beta that turns paid stops being preferred", async () => {
    const dir = scratch();
    const path = writeOpenCodeCatalog(join(dir, "cache"), ZEN_CATALOG);
    expect((await discover(dir)).default).toBe("opencode/longcat-2.5-preview-free");
    const paid = structuredClone(ZEN_CATALOG);
    paid.opencode.models["longcat-2.5-preview-free"].cost = { input: 0.5, output: 2 };
    writeFileSync(path, JSON.stringify(paid));
    // A distinct modification time, as a real rewrite has.
    utimesSync(path, Date.now() / 1000 + 1, Date.now() / 1000 + 1);
    const again = await discover(dir);
    expect(again.options[1]?.price).toMatchObject({ basis: "metered", usdPerMTok: { input: 0.5, output: 2 } });
    expect(again.default).toBe("opencode/claude-sonnet-5-5");
  });
});

describe("OpenCode prices the owner set in their OpenCode config", () => {
  const scratches: string[] = [];
  const scratch = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "omb-opencode-owner-")));
    scratches.push(dir);
    return dir;
  };
  afterEach(async () => {
    resetOpenCodeModelCache();
    for (const dir of scratches.splice(0)) await removeTempDir(dir);
  });
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    return path;
  };
  const costs = (entries: Record<string, Record<string, Record<string, unknown>>>) => JSON.stringify({
    provider: Object.fromEntries(Object.entries(entries).map(([provider, models]) => [provider, {
      models: Object.fromEntries(Object.entries(models).map(([model, cost]) => [model, { cost }])),
    }])),
  });
  const DAY = 24 * 60 * 60 * 1000;

  it("reads every config OpenCode reads, in its order, later ones overriding field by field; source owner, undated", () => {
    const home = scratch();
    const project = join(scratch(), "repo");
    mkdirSync(join(project, ".git"), { recursive: true });
    const cwd = join(project, "app");
    mkdirSync(cwd, { recursive: true });
    write(join(home, ".config", "opencode", "opencode.jsonc"), `{
      // global, with comments and a trailing comma
      "provider": { "lab": { "models": { "a": { "cost": { "input": 1, "output": 2 } }, "b": { "cost": { "input": 0, "output": 0 } }, } } },
    }`);
    const custom = write(join(home, "custom.json"), costs({ lab: { c: { input: 5, output: 5 } } }));
    write(join(project, "opencode.json"), costs({ lab: { a: { output: 0 } } }));
    write(join(cwd, "opencode.json"), costs({ lab: { a: { input: 0 } } }));
    write(join(cwd, ".opencode", "opencode.json"), costs({ lab: { d: { input: 0.5, output: 1 } } }));
    const env = { HOME: home, OPENCODE_CONFIG: custom, OPENCODE_CONFIG_CONTENT: costs({ lab: { c: { output: 0, input: 0 } } }) };
    const owner = openCodeOwnerPrices(env, cwd, true);
    // Global 1/2, then the project root's output 0, then the folder's input 0.
    expect(owner("lab/a")).toEqual({ basis: "free", source: "owner" });
    expect(owner("lab/b")).toEqual({ basis: "free", source: "owner" });
    // OPENCODE_CONFIG_CONTENT is read last.
    expect(owner("lab/c")).toEqual({ basis: "free", source: "owner" });
    expect(owner("lab/d")).toEqual({ basis: "metered", usdPerMTok: { input: 0.5, output: 1 }, source: "owner" });
    expect(owner("lab/none")).toBeUndefined();
    // Project config off: only the global, custom and inline configs (and
    // the home .opencode folder) count.
    const global = openCodeOwnerPrices(env, cwd, false);
    expect(global("lab/a")).toEqual({ basis: "metered", usdPerMTok: { input: 1, output: 2 }, source: "owner" });
    expect(global("lab/d")).toBeUndefined();
    // Undated: the owner's free price never expires.
    expect(modelPriceOf(owner("lab/b"), Date.now() + 365 * DAY)).toEqual({ basis: "free", source: "owner" });
  });

  it("gives no price for a cost missing a side or with a value that is not a non-negative number", () => {
    const home = scratch();
    write(join(home, ".config", "opencode", "opencode.json"), costs({ lab: {
      half: { input: 0 }, text: { input: "0", output: 0 }, negative: { input: -1, output: 0 },
    } }));
    const owner = openCodeOwnerPrices({ HOME: home }, home, false);
    for (const id of ["lab/half", "lab/text", "lab/negative"]) expect(owner(id), id).toBeUndefined();
  });

  const discover = (dir: string, extra: Record<string, string> = {}) => discoverOpenCodeModels({
    ...process.env, HOME: dir, XDG_CACHE_HOME: join(dir, "cache"), FAKE_ACP_MODELS_LIST: "v2",
    FAKE_ACP_MODELS: "opencode/claude-sonnet-5-5,opencode/longcat-2.5-preview-free,opencode/absent-free", ...extra,
  }, FAKE_CLI);

  it("wins over the prices OpenCode's catalog file lists, both ways", async () => {
    const dir = scratch();
    writeOpenCodeCatalog(join(dir, "cache"), ZEN_CATALOG);
    write(join(dir, ".config", "opencode", "opencode.json"), costs({ opencode: {
      "claude-sonnet-5-5": { input: 0, output: 0 },
      "longcat-2.5-preview-free": { input: 0.25, output: 1 },
    } }));
    const found = await discover(dir);
    expect(found.options.map((option) => [option.id, option.price])).toEqual([
      ["opencode/claude-sonnet-5-5", { basis: "free", source: "owner" }],
      ["opencode/longcat-2.5-preview-free", { basis: "metered", usdPerMTok: { input: 0.25, output: 1 }, source: "owner" }],
      ["opencode/absent-free", undefined],
    ]);
    expect(found.default).toBe("opencode/claude-sonnet-5-5");
  });

  it("wins over Hattera's models.dev catalog and OpenCode 1's models --verbose", async () => {
    const dir = scratch();
    setOpenCodeModelsDevSource(() => ({ updatedAt: new Date().toISOString(), providers: trimModelsDevCatalog({ opencode: { id: "opencode", name: "Zen", env: [], models: {
      "absent-free": { id: "absent-free", name: "x", tool_call: true, modalities: { input: ["text"], output: ["text"] }, cost: { input: 0, output: 0 } },
    } } }) }));
    write(join(dir, ".config", "opencode", "opencode.json"), costs({ opencode: { "absent-free": { input: 2, output: 4 } } }));
    expect((await discover(dir)).options[2]?.price).toEqual({ basis: "metered", usdPerMTok: { input: 2, output: 4 }, source: "owner" });
    const owner = openCodeOwnerPrices({ HOME: dir }, dir, false);
    const v1 = parseOpenCodeModelsOutput(["opencode/absent-free", JSON.stringify({ cost: { input: 0, output: 0 } })].join("\n"), owner);
    expect(v1?.options[0]?.price).toEqual({ basis: "metered", usdPerMTok: { input: 2, output: 4 }, source: "owner" });
  });
});
