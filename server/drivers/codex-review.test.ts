// Codex permission review (ProviderInstance.reviewPermission) against the
// scripted fake app-server: a fresh, tool-free, ephemeral process in an
// empty temp folder, the prompt only on stdin, refusals that end the review,
// and nothing left behind.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ProviderInstance } from "../contracts.ts";
import { ChatGptPlanAuthController } from "./chatgpt-plan-auth.ts";
import { CodexDriver, decodeCodexSelection } from "./codex.ts";
import { draftSummary } from "../compaction-summary.ts";
import { REVIEW_FOLDER_PREFIX, reviewModel, toolFreeText } from "./review-call.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { useTempDir } from "../testing/temp-env.ts";

vi.mock("./codex-release.ts", async (importOriginal) => ({
  ...await importOriginal<typeof import("./codex-release.ts")>(),
  readLatestCodexRelease: async () => "0.156.1",
}));

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-codex-app-server.ts");
const PROMPT = "Decide this request. UNTRUSTED: rm -rf ~/secret-review-marker-41c7. Answer with one JSON object.";

interface Dump {
  pid: number;
  argv: string[];
  env: Record<string, string>;
  calls: Array<{ method: string; params: any }>;
  decision: unknown;
}

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

describe("Codex reviewPermission (fake app-server)", () => {
  let scratch: string;
  let reviewTmp: string;
  let dump: string;
  let restoreTemp: () => void;
  let instance: ProviderInstance | undefined;
  let counter = 0;

  const create = async (opts: { mode: string; environment?: Record<string, string>; managed?: string[]; plan?: boolean }) => {
    instance = await CodexDriver.create({
      instanceId: `codex-review-test-${process.pid}-${++counter}`,
      displayName: "Codex Review Test",
      environment: {
        HOME: scratch,
        USERPROFILE: scratch,
        CODEX_HOME: join(scratch, ".codex"),
        FAKE_CODEX_MODE: opts.mode,
        FAKE_CODEX_DUMP: dump,
        FAKE_CODEX_DUMP_TURNS_ONLY: "0",
        FAKE_CODEX_MCP_OVERRIDES: "1",
        ...(opts.managed ? { OPENMAUSBOT_COMPANY_API_KEY: "synthetic-company-fixture" } : {}),
        ...opts.environment,
      },
      enabled: true,
      config: {
        cli: FAKE_CLI,
        fullAuto: false,
        ...(opts.plan ? { authMode: "chatgpt-plan" as const } : {}),
        ...(opts.managed ? { managed: { url: "http://127.0.0.1:1/v1", models: opts.managed } } : {}),
      },
    });
    return instance;
  };
  const seen = (): Dump => JSON.parse(readFileSync(dump, "utf8")) as Dump;
  const call = (method: string) => seen().calls.find((entry) => entry.method === method)?.params;
  const reviewFolders = () => readdirSync(reviewTmp).filter((name) => name.startsWith(REVIEW_FOLDER_PREFIX));

  beforeEach(() => {
    chmodSync(FAKE_CLI, 0o755);
    scratch = realpathSync(mkdtempSync(join(tmpdir(), "omb-codex-review-test-")));
    reviewTmp = join(scratch, "tmp");
    mkdirSync(reviewTmp);
    mkdirSync(join(scratch, ".codex"));
    // The person's own MCP servers: a review must disable every one.
    writeFileSync(join(scratch, ".codex", "config.toml"), '[mcp_servers.notes]\nurl = "https://example.test/notes"\n\n[mcp_servers.files]\ncommand = "npx"\n');
    dump = join(scratch, "dump.json");
    restoreTemp = useTempDir(reviewTmp);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    restoreTemp();
    await instance?.dispose();
    instance = undefined;
    removeTempDir(scratch);
  });

  it("writes the summary of a long conversation by the same call", async () => {
    const codex = await create({ mode: "review-answer", environment: { FAKE_CODEX_REVIEW_ANSWER: "They settled on port 9001." } });
    const summary = await draftSummary([{ id: "1", role: "user", text: "Use port 9001" }], { signal: new AbortController().signal, generateText: toolFreeText(codex) });
    expect(summary).toContain("Model-written");
    expect(summary).toContain("They settled on port 9001.");
    expect(call("thread/start")).toMatchObject({ ephemeral: true, sandbox: "read-only", environments: [] });
  });

  it("answers a question by the same call, on the named model and with its usage", async () => {
    const codex = await create({ mode: "review-answer", environment: { FAKE_CODEX_REVIEW_ANSWER: '{"answer":"9001"}' } });
    const named = codex.models.options.map(({ id }) => id).find((id) => id !== reviewModel(codex.models))!;
    const used: unknown[] = [];
    await expect(codex.plainText!("Which port?", { model: named, timeoutMs: 20_000, onUsage: (usage) => used.push(usage) })).resolves.toBe('{"answer":"9001"}');
    expect(call("thread/start")).toMatchObject({ model: decodeCodexSelection(named).model, ephemeral: true, sandbox: "read-only", environments: [] });
    expect(used).toEqual([{ model: named, input: 100, output: 10, cachedInput: 50 }]);
    expect(reviewFolders()).toEqual([]);
  });

  it("answers from a fresh, tool-free, ephemeral app-server with the prompt only on stdin", async () => {
    const answer = '{"decision":"deny","reason":"deletes a home folder"}';
    const codex = await create({ mode: "review-answer", environment: { FAKE_CODEX_REVIEW_ANSWER: answer } });
    await expect(codex.reviewPermission!(PROMPT)).resolves.toBe(answer);

    const { argv, pid } = seen();
    // The prompt never reaches argv.
    expect(argv.join(" ")).not.toContain("secret-review-marker");
    expect(argv[0]).toBe("app-server");
    const overrides = argv.filter((_, index) => argv[index - 1] === "-c");
    // Shell, unified exec and image reads off, web search disabled, apps and
    // the desktop tool surface off.
    for (const off of ["features.shell_tool=false", "features.unified_exec=false", "features.view_image=false", 'web_search="disabled"',
      "features.apps=false", "features.tool_search=false", "features.browser_use=false", "features.computer_use=false"]) {
      expect(overrides, off).toContain(off);
    }
    // Every config.toml server is disabled and none is mounted.
    expect(overrides).toContain("mcp_servers.notes.enabled=false");
    expect(overrides).toContain("mcp_servers.files.enabled=false");
    expect(overrides.filter((arg) => arg.startsWith("mcp_servers.") && !/^mcp_servers\.[^.]+\.enabled=false$/.test(arg))).toEqual([]);

    const initialize = call("initialize");
    expect(initialize.capabilities).toEqual({ experimentalApi: true });
    const thread = call("thread/start");
    expect(thread).toMatchObject({ ephemeral: true, sandbox: "read-only", environments: [], approvalPolicy: "untrusted", approvalsReviewer: "user" });
    expect(dirname(thread.cwd)).toBe(reviewTmp);
    expect(thread.cwd.split(sep).at(-1)).toMatch(new RegExp(`^${REVIEW_FOLDER_PREFIX}codex-`));
    // The model came from the instance's catalog through reviewModel.
    const expected = decodeCodexSelection(reviewModel(codex.models));
    expect(expected.model).toBeTruthy();
    expect(thread.model).toBe(expected.model);
    const turn = call("turn/start");
    expect(turn).toMatchObject({ environments: [], input: [{ type: "text", text: PROMPT }], sandboxPolicy: { type: "readOnly" }, approvalPolicy: "untrusted" });
    // A fresh process, already gone, and its folder removed.
    expect(pid).not.toBe(process.pid);
    expect(alive(pid)).toBe(false);
    expect(reviewFolders()).toEqual([]);
  });

  it.each([
    ["a command approval", undefined, { decision: "decline" }],
    ["a legacy exec approval", { method: "execCommandApproval", params: { command: "rm -rf scratch" } }, { decision: "denied" }],
    ["a file change approval", { method: "item/fileChange/requestApproval", params: { itemId: "f1" } }, { decision: "decline" }],
    ["a permissions request", { method: "item/permissions/requestApproval", params: { permissions: { network: { enabled: true } } } }, { permissions: {}, scope: "turn" }],
    ["an MCP elicitation", { method: "mcpServer/elicitation/request", params: { serverName: "notes", mode: "form", message: "Allow?" } }, { action: "decline" }],
    ["an unknown request", { method: "item/tool/somethingNew", params: {} }, { error: { code: -32601, message: "Unsupported server request: item/tool/somethingNew" } }],
  ])("refuses %s and fails the review", async (_label, request, refusal) => {
    const codex = await create({ mode: "review-approval", environment: request ? { FAKE_CODEX_APPROVAL_REQUEST: JSON.stringify(request) } : {} });
    await expect(codex.reviewPermission!(PROMPT)).rejects.toThrow(/Codex review was refused: Codex asked to act/);
    const { decision, pid } = seen();
    expect(decision).toEqual(refusal);
    expect(alive(pid)).toBe(false);
    expect(reviewFolders()).toEqual([]);
  });

  it("fails the review when a tool starts", async () => {
    // The ordinary fake turn starts a shell command before answering.
    const codex = await create({ mode: "happy" });
    await expect(codex.reviewPermission!(PROMPT)).rejects.toThrow(/Codex started a tool \(commandExecution\)/);
    expect(alive(seen().pid)).toBe(false);
    expect(reviewFolders()).toEqual([]);
  });

  it("sends no prompt when an MCP server from the configuration stays enabled", async () => {
    // Without override resolution the fake reports a server that is on.
    const codex = await create({ mode: "review-answer", environment: { FAKE_CODEX_MCP_OVERRIDES: "0" } });
    await expect(codex.reviewPermission!(PROMPT)).rejects.toThrow(/could not disable every MCP server/);
    expect(existsSync(dump) ? seen().calls.some((entry) => entry.method === "turn/start") : false).toBe(false);
    expect(reviewFolders()).toEqual([]);
  });

  it("sends no prompt when Codex did not take the shell-off overrides", async () => {
    const codex = await create({ mode: "review-answer", environment: { FAKE_CODEX_IGNORE_FEATURES: "1" } });
    await expect(codex.reviewPermission!(PROMPT)).rejects.toThrow(/could not turn the shell off/);
    expect(existsSync(dump) ? seen().calls.some((entry) => entry.method === "turn/start") : false).toBe(false);
  });

  it("aborts through the caller's signal and kills the process", async () => {
    const codex = await create({ mode: "review-hang" });
    const controller = new AbortController();
    const review = codex.reviewPermission!(PROMPT, controller.signal);
    await vi.waitFor(() => expect(existsSync(dump) && seen().calls.some((entry) => entry.method === "turn/start")).toBe(true), { timeout: 10_000 });
    const { pid } = seen();
    expect(alive(pid)).toBe(true);
    controller.abort();
    await expect(review).rejects.toThrow("Codex review aborted");
    expect(alive(pid)).toBe(false);
    expect(reviewFolders()).toEqual([]);
  });

  it("refuses at once when the signal is already aborted", async () => {
    const codex = await create({ mode: "review-answer" });
    const controller = new AbortController();
    controller.abort();
    await expect(codex.reviewPermission!(PROMPT, controller.signal)).rejects.toThrow("Codex review aborted");
    expect(existsSync(dump)).toBe(false);
  });

  it("runs a Company review on an approved model from the Company catalog", async () => {
    const codex = await create({ mode: "review-answer", managed: ["company-review-a", "company-review-b"] });
    await expect(codex.reviewPermission!(PROMPT)).resolves.toBe('{"decision":"deny"}');
    const thread = call("thread/start");
    expect(thread.model).toBe(reviewModel(codex.models));
    expect(["company-review-a", "company-review-b"]).toContain(thread.model);
    expect(thread.modelProvider).toBe("openmaus_company");
    expect(seen().argv).toContain('model_provider="openmaus_company"');
  });

  it("runs a plan review on the plan's cheapest model with its token kept from the shell", async () => {
    vi.spyOn(ChatGptPlanAuthController.prototype, "accessToken").mockResolvedValue("synthetic-plan-token");
    vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue({ default: "plan-review-large", options: [
      { id: "plan-review-large", label: "Large", price: { basis: "metered", usdPerMTok: { input: 5, output: 20 }, source: "provider-listed" } },
      { id: "plan-review-small", label: "Small", price: { basis: "metered", usdPerMTok: { input: 0.1, output: 0.4 }, source: "provider-listed" } },
    ] });
    const codex = await create({ mode: "review-answer", plan: true });
    await codex.refreshModels?.();
    await expect(codex.reviewPermission!(PROMPT)).resolves.toBe('{"decision":"deny"}');
    const { argv, env } = seen();
    expect(argv).toContain('model_provider="openai_chatgpt_plan"');
    expect(env.OPENMAUSBOT_CHATGPT_TOKEN).toBe("synthetic-plan-token");
    expect(argv.join(" ")).not.toContain("synthetic-plan-token");
    const thread = call("thread/start");
    expect(thread).toMatchObject({ model: "plan-review-small", modelProvider: "openai_chatgpt_plan" });
    expect(thread.config["shell_environment_policy.exclude"]).toContain("OPENMAUSBOT_CHATGPT_TOKEN");
  });

  it("fails a plan review with sendTurn's error when the plan lists no models", async () => {
    vi.spyOn(ChatGptPlanAuthController.prototype, "accessToken").mockResolvedValue("synthetic-plan-token");
    vi.spyOn(ChatGptPlanAuthController.prototype, "models").mockResolvedValue({ default: "", options: [] });
    const codex = await create({ mode: "review-answer", plan: true });
    await expect(codex.reviewPermission!(PROMPT)).rejects.toThrow("This model is not available to the selected ChatGPT plan");
    expect(existsSync(dump)).toBe(false);
  });
});
