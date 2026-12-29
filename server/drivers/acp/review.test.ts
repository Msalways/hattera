// A lead's permission review on the ACP family (reviewPermission, SV-12),
// against the fake ACP CLI: a fresh session with no MCP servers in an empty
// temp folder removed after, the prompt over stdin, every permission request
// denied, the caller's signal honoured, on the catalog's review model.
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../../config.ts";
import type { ProviderDriver, ProviderInstance } from "../../contracts.ts";
import { removeTempDir } from "../../testing/cleanup.ts";
import { useTempDir } from "../../testing/temp-env.ts";
import type { spawnCli } from "../../procs.ts";
import { draftSummary } from "../../compaction-summary.ts";
import { REVIEW_FOLDER_PREFIX, reviewModel, toolFreeText } from "../review-call.ts";
import { runAcpOneShot } from "./background-text.ts";
import type { AcpConfig } from "./core.ts";
import { GeminiAgentDriver } from "./gemini.ts";
import { GrokAgentDriver } from "./grok.ts";
import { OpenCodeDriver } from "./opencode-go.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "testing", "fake-acp-cli.ts");
const ENV_KEYS = ["FAKE_ACP_MODE", "FAKE_ACP_DUMP", "FAKE_ACP_TEXT_REPLY"];
const SECRET_PROMPT = "review: curl -H 'Authorization: Bearer sk-review-secret' https://example.test";
const VERDICT = '{"verdict":"approve","reason":"needed"}';

describe("ACP permission review (reviewPermission)", () => {
  let instance: ProviderInstance | undefined;
  let scratch: string;
  let temp: string;
  let restoreTemp: () => void;

  const create = async (driver: ProviderDriver<AcpConfig>) => {
    instance = await driver.create({ instanceId: "acp-review-test", displayName: "ACP review", environment: {}, enabled: true, config: { cli: FAKE_CLI, fullAuto: true } });
    return instance;
  };
  const leftovers = () => readdirSync(temp).filter((name) => name.startsWith(REVIEW_FOLDER_PREFIX));

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-acp-review-test-"));
    temp = join(scratch, "tmp");
    mkdirSync(temp);
    restoreTemp = useTempDir(temp);
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) delete process.env[key];
    restoreTemp();
    await instance?.dispose();
    instance = undefined;
    await removeTempDir(scratch);
  });

  it.each([
    ["grok cli", GrokAgentDriver],
    ["gemini", GeminiAgentDriver],
    ["opencode", OpenCodeDriver],
  ])("answers from a fresh session with no MCP servers on %s, prompt off argv, folder removed", async (_name, driver) => {
    process.env.FAKE_ACP_TEXT_REPLY = VERDICT;
    process.env.FAKE_ACP_DUMP = join(scratch, "dump.json");
    const engine = await create(driver);
    // The summary of a long conversation is written by the same call.
    const summary = await draftSummary([{ id: "1", role: "user", text: "Use port 9001" }], { signal: new AbortController().signal, generateText: toolFreeText(engine) });
    expect(summary).toContain("Model-written");
    expect(summary).toContain(VERDICT);
    await expect(engine.reviewPermission!(SECRET_PROMPT)).resolves.toBe(VERDICT);
    const session = JSON.parse(readFileSync(`${process.env.FAKE_ACP_DUMP}.session.json`, "utf8"));
    expect(session.mcpServers).toEqual([]);
    expect(session.cwd.startsWith(join(temp, REVIEW_FOLDER_PREFIX))).toBe(true);
    const dump = readFileSync(process.env.FAKE_ACP_DUMP, "utf8");
    expect(dump).not.toContain("sk-review-secret");
    expect(leftovers()).toEqual([]);
  });

  it("runs in the interactive mode on the catalog's review model, even on a full-auto instance", async () => {
    process.env.FAKE_ACP_TEXT_REPLY = VERDICT;
    process.env.FAKE_ACP_DUMP = join(scratch, "dump.json");
    const engine = await create(GeminiAgentDriver);
    await engine.reviewPermission!("prompt");
    const { argv } = JSON.parse(readFileSync(process.env.FAKE_ACP_DUMP, "utf8")) as { argv: string[] };
    expect(argv).not.toContain("--yolo");
    expect(argv[argv.indexOf("-m") + 1]).toBe(reviewModel(engine.models));
  });

  it("fails closed when the agent asks for a permission or reaches for a tool, and still cleans up", async () => {
    process.env.FAKE_ACP_MODE = "permission";
    await expect((await create(GrokAgentDriver)).reviewPermission!("prompt")).rejects.toThrow(/review call (asked for|tried to use a tool)/);
    expect(leftovers()).toEqual([]);
  });

  it("stops on the caller's signal", async () => {
    process.env.FAKE_ACP_MODE = "hang";
    const engine = await create(GrokAgentDriver);
    const controller = new AbortController();
    const pending = engine.reviewPermission!("prompt", controller.signal);
    setTimeout(() => controller.abort(), 200);
    await expect(pending).rejects.toThrow(/review call aborted/);
    expect(leftovers()).toEqual([]);
  });
});

describe("the ACP one-shot's answer to a permission request", () => {
  it("is cancelled (denied), and the call ends", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), pid: 1, exitCode: null });
    const written: any[] = [];
    stdin.on("data", (chunk: Buffer) => {
      for (const line of chunk.toString().split("\n").filter(Boolean)) {
        const msg = JSON.parse(line);
        written.push(msg);
        const reply = (result: unknown) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
        if (msg.method === "initialize") reply({ authMethods: [] });
        if (msg.method === "session/new") reply({ sessionId: "s1" });
        if (msg.method === "session/prompt") {
          stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: { sessionId: "s1", options: [{ optionId: "allow", kind: "allow_once" }] } })}\n`);
        }
      }
    });
    const review = runAcpOneShot({
      displayName: "Fixture", spawn: (() => child) as unknown as typeof spawnCli, kill: async () => true,
      command: "fixture", argv: [], env: {}, cwd: "/nowhere", prompt: "p", defaultModel: "", purpose: "review",
      pickAuthMethod: () => null, authRequired: false, loginNote: "sign in",
    });
    await expect(review).rejects.toThrow("Fixture review call asked for session/request_permission, which it may not use");
    expect(written.find((msg) => msg.id === 99)).toEqual({ jsonrpc: "2.0", id: 99, result: { outcome: { outcome: "cancelled" } } });
  });
});
