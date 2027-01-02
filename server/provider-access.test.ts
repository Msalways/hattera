import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PROVIDER_ACCESS, providerAccessRoute } from "../shared/provider-access.ts";
import { awsSignedFetch, awsSignIn, signAwsRequest } from "./aws-sign-in.ts";
import { CODEX_API_INSTANCE, instanceConfigs } from "./config.ts";
import type { InstanceConfig } from "./contracts.ts";
import { KimiAgentDriver } from "./drivers/acp/kimi.ts";
import { claudeEnvironment } from "./drivers/claude.ts";
import { CodexDriver, codexApiKeyArgs } from "./drivers/codex.ts";
import { configureProviderAccess, configureProviderAccount } from "./provider-account-setup.ts";
import { publicAccountAccess, publicAccountSetup } from "./provider-profiles.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const dirs: string[] = [];
const tempDir = () => { const dir = mkdtempSync(join(tmpdir(), "hattera-access-")); dirs.push(dir); return dir; };
afterEach(async () => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) await removeTempDir(dir); });
const answers = (route: { fields: readonly { id: string }[] }) => Object.fromEntries(route.fields.map(({ id }) =>
  [id, id === "url" ? "https://models.example.test/v1" : id === "credentialsFile" ? join(tmpdir(), "service.json") : `fixture-${id}`]));
const every = Object.entries(PROVIDER_ACCESS).flatMap(([driver, routes]) => routes.map((route) => [driver, route.id, route] as const));

describe("saving another way in", () => {
  it.each(every)("%s by %s is recognised, and never shows a secret", (driver, id, route) => {
    const saved = configureProviderAccess({ driver }, { route: id, values: answers(route) });
    expect(providerAccessRoute(driver, saved.environment)?.id).toBe(id);
    const shown = publicAccountAccess(saved);
    expect(shown?.route).toBe(id);
    for (const field of route.fields) expect(Object.hasOwn(shown!.values, field.id)).toBe(!field.secret);
    expect(JSON.stringify(publicAccountSetup("fixture", saved))).not.toMatch(/fixture-(?:token|key)/);
  });

  it.each(every)("%s by %s leaves nothing of the way used before, and can be removed", (driver, id, route) => {
    let entry: InstanceConfig = { driver, environment: { KEEP: "mine" } };
    for (const other of PROVIDER_ACCESS[driver]!) entry = configureProviderAccess(entry, { route: other.id, values: answers(other) });
    const saved = configureProviderAccess(entry, { route: id, values: answers(route) });
    expect(Object.keys(saved.environment!).sort()).toEqual(["KEEP", ...Object.keys(route.fixed ?? {}), ...route.fields.map((field) => field.env)].sort());
    expect(configureProviderAccess(saved, { route: null }).environment).toEqual({ KEEP: "mine" });
  });

  it("refuses an unknown way, a missing field, a second line and an unsafe address", () => {
    const save = (driver: string, raw: unknown) => () => configureProviderAccess({ driver }, raw);
    expect(save("claudeAgent", { route: "key", values: { key: "x" } })).toThrow(/cannot be connected/);
    expect(save("claudeAgent", { route: "token", values: {} })).toThrow(/Fill in/);
    expect(save("claudeAgent", { route: "token", values: { token: "a\nb" } })).toThrow();
    expect(save("claudeAgent", { route: "token", values: { token: "a" }, environment: { EVIL: "1" } })).toThrow();
    expect(save("kimiAgent", { route: "key", values: { key: "a", model: "m", url: "http://models.example.test/v1" } })).toThrow(/HTTPS/);
    expect(save("geminiAgent", { route: "vertex", values: { project: "p", location: "l", credentialsFile: "key.json" } })).toThrow(/full path/);
    expect(save("cursorAgent", { route: "key", values: { key: "a" } })).toThrow();
    expect(() => configureProviderAccess({ driver: "claudeAgent", config: { requireApiKey: true } }, { route: "token", values: { token: "a" } })).toThrow();
  });
});

describe("Claude", () => {
  const parent = { PATH: "/bin", HOME: tmpdir(), ANTHROPIC_BASE_URL: "https://parent.example.test", ANTHROPIC_AUTH_TOKEN: "parent", CLAUDE_CODE_OAUTH_TOKEN: "parent-token", CLAUDE_CODE_USE_VERTEX: "1" };
  const env = (own: Record<string, string>, configDir?: string) => claudeEnvironment(null, { ...parent, ...own }, configDir, own);

  it.each([undefined, join(tmpdir(), "second-account")])("runs on the saved token alone (own folder: %s)", (configDir) => {
    const own = env({ CLAUDE_CODE_OAUTH_TOKEN: "saved" }, configDir);
    expect(own.CLAUDE_CODE_OAUTH_TOKEN).toBe("saved");
    for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_USE_VERTEX"]) expect(own[name]).toBeUndefined();
  });

  it("runs on the saved cloud alone", () => {
    const own = env({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-1" });
    expect(own).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: "eu-west-1" });
    for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_VERTEX"]) expect(own[name]).toBeUndefined();
  });

  it("keeps the parent's sign-in for an account with nothing saved", () => {
    expect(env({}).CLAUDE_CODE_OAUTH_TOKEN).toBe("parent-token");
    expect(env({}, join(tmpdir(), "second-account")).CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it("gives an account with a token of its own no workspace key", () => {
    const all = instanceConfigs({ anthropic: { key: "workspace" }, instances: { claude: { driver: "claudeAgent", environment: { CLAUDE_CODE_OAUTH_TOKEN: "saved" } } } } as never);
    expect(all.claude!.environment).not.toHaveProperty("ANTHROPIC_API_KEY");
  });
});

describe("Codex on the OpenAI key", () => {
  it("gets the key saved for OpenAI, which no other Codex entry sees", () => {
    const all = instanceConfigs({ openai: { key: "fixture-openai" } } as never);
    expect(all[CODEX_API_INSTANCE]!.environment).toMatchObject({ OMB_CODEX_API_KEY: "fixture-openai" });
    for (const id of ["codex", "chatgpt"]) expect(JSON.stringify(all[id])).not.toContain("fixture-openai");
    expect(all.gemini?.driver).toBe("geminiAgent");
  });

  it("never falls back to a login, and never names the key in its arguments", async () => {
    const config = CodexDriver.decodeConfig({ authMode: "api-key", cli: process.execPath });
    const create = (environment: Record<string, string>) => CodexDriver.create({ instanceId: "codexApi", displayName: "Codex (API key)", enabled: true, environment, config });
    const without = await create({}), withKey = await create({ OMB_CODEX_API_KEY: "fixture-openai" });
    expect(await without.snapshot()).toMatchObject({ state: "unavailable", reason: expect.stringContaining("API key") });
    expect(await withKey.snapshot()).toMatchObject({ state: "available", authenticated: true, billing: "metered" });
    await expect(withKey.startAuthentication!()).rejects.toThrow(/API key/);
    expect(codexApiKeyArgs().join(" ")).not.toContain("fixture-openai");
  });
});

describe("Kimi on a key", () => {
  const create = (environment: Record<string, string>) => KimiAgentDriver.create({ instanceId: "kimi", displayName: "Kimi", enabled: true,
    environment: { KIMI_CODE_HOME: tempDir(), ...environment }, config: KimiAgentDriver.decodeConfig({ cli: process.execPath }) });

  it("lists the key's model and needs no Kimi login", async () => {
    const saved = configureProviderAccess({ driver: "kimiAgent" }, { route: "key", values: { key: "fixture-key", model: "fixture-model" } });
    expect(saved.environment).toMatchObject({ KIMI_MODEL_BASE_URL: "https://api.moonshot.ai/v1", KIMI_MODEL_PROVIDER_TYPE: "kimi" });
    const kimi = await create(saved.environment!);
    expect(kimi.models.default).toBe("fixture-model");
    expect(await kimi.snapshot()).toMatchObject({ authenticated: true, billing: "metered" });
    expect(kimi.usesOwnSignIn?.("fixture-model")).toBe(false);
  });

  it("ignores a key that only rides along in the server's environment", async () => {
    vi.stubEnv("KIMI_MODEL_API_KEY", "ambient"); vi.stubEnv("KIMI_MODEL_NAME", "ambient-model");
    const kimi = await create({});
    expect(kimi.models.options.map((option) => option.id)).not.toContain("ambient-model");
    expect(await kimi.snapshot()).toMatchObject({ authenticated: false });
  });
});

describe("AWS sign-in", () => {
  it("signs as AWS's published example does", () => {
    const headers = signAwsRequest({ method: "GET", url: new URL("https://example.amazonaws.com/"), headers: {}, body: "" },
      { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" }, { region: "us-east-1", service: "service" }, new Date("2015-08-30T12:36:00Z"));
    expect(headers.authorization).toBe("AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  });

  it("uses the named profile, and says so plainly when it is not signed in", async () => {
    const file = join(tempDir(), "credentials");
    writeFileSync(file, "[work]\naws_access_key_id = AKIDWORK\naws_secret_access_key = fixture\naws_session_token = session\n");
    vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", file); vi.stubEnv("AWS_CONFIG_FILE", join(tempDir(), "none"));
    vi.stubEnv("AWS_ACCESS_KEY_ID", ""); vi.stubEnv("AWS_SECRET_ACCESS_KEY", ""); vi.stubEnv("AWS_PROFILE", ""); vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
    const send = vi.fn(async () => Response.json({}));
    await awsSignedFetch({ region: "eu-west-1", service: "bedrock" }, awsSignIn("eu-west-1", "work"), send as never)("https://bedrock-runtime.eu-west-1.amazonaws.com/model/a%3A0/converse", { method: "POST", headers: { authorization: "Bearer leaked" }, body: "{}" });
    const headers = (send.mock.calls as unknown as Array<[URL, { headers: Record<string, string> }]>)[0]![1].headers;
    expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDWORK\/\d{8}\/eu-west-1\/bedrock\//);
    expect(headers["x-amz-security-token"]).toBe("session");
    await expect(awsSignIn("eu-west-1", "missing")()).rejects.toThrow(/not signed in.*"missing"/);
  });

  it("is saved for Bedrock in place of a key, and replaced by one", () => {
    const aws = configureProviderAccount("bedrock", { driver: "openai-compat" }, { key: "", awsSignIn: true, awsProfile: "work", model: "m", region: "eu-west-1" });
    expect(aws.config).toMatchObject({ awsSignIn: true, awsProfile: "work", key: "" });
    expect(publicAccountSetup("bedrock", aws)).toMatchObject({ awsSignIn: true, awsProfile: "work", region: "eu-west-1" });
    const keyed = configureProviderAccount("bedrock", aws, { key: "fixture", model: "m", region: "eu-west-1" });
    expect(keyed.config).not.toHaveProperty("awsSignIn");
    expect(() => configureProviderAccount("bedrock", aws, { key: "", model: "m", region: "eu-west-1" })).toThrow();
    expect(() => configureProviderAccount("cursor", { driver: "cursorAgent" }, { key: "", awsSignIn: true })).toThrow();
  });
});
