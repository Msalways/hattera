// pi's permission review (ProviderInstance.reviewPermission) against the
// scripted fake `pi` CLI: one fresh tool-free process per review, in an empty
// temp folder that is gone afterwards, with the prompt only on stdin and only
// after the extension confirmed the empty tool scope.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { PiDriver, splitPiModel } from "./pi.ts";
import { draftSummary } from "../compaction-summary.ts";
import { REVIEW_FOLDER_PREFIX, reviewModel, toolFreeText } from "./review-call.ts";

const FAKE_CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "testing", "fake-pi-cli.ts");
const PROMPT = "Decide: rm -rf /secret/path with token sk-review-secret";

type DumpRow = {
  pid?: number;
  argv?: string[];
  cwd?: string;
  mcpConfig?: { mcpServers?: unknown; toolScope?: unknown; scopeReadyPath?: string };
  prompt?: { message: string };
  setModel?: { provider: string; modelId: string };
};

describe("PiDriver reviewPermission (fake CLI)", () => {
  let instance: ProviderInstance | undefined;
  let scratch: string;
  let dump: string;
  let savedTmp: string | undefined;

  const create = async (environment: Record<string, string> = {}) => {
    instance = await PiDriver.create({
      instanceId: `pi-review-${randomUUID()}`,
      displayName: "pi review",
      environment: { HOME: scratch, FAKE_PI_DUMP: dump, FAKE_PI_SCOPE_READY: "1", ...environment },
      enabled: true,
      config: { cli: FAKE_CLI, fullAuto: false },
    });
    // Only the review's own folder should land in the scratch TMPDIR.
    process.env.TMPDIR = join(scratch, "tmp");
    return instance;
  };
  const rows = (): DumpRow[] => readFileSync(dump, "utf8").trim().split("\n").map((line) => JSON.parse(line) as DumpRow);
  const reviewRow = () => rows().find((row) => row.argv?.includes("-e"));
  const reviewFolders = () => readdirSync(join(scratch, "tmp")).filter((name) => name.startsWith(REVIEW_FOLDER_PREFIX));
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  beforeEach(() => {
    ensureDirs();
    chmodSync(FAKE_CLI, 0o755);
    scratch = mkdtempSync(join(tmpdir(), "omb-pi-review-test-"));
    dump = join(scratch, "rpc.jsonl");
    savedTmp = process.env.TMPDIR;
    // mkdtemp inside the review needs the folder to exist.
    mkdirSync(join(scratch, "tmp"));
  });
  afterEach(async () => {
    if (savedTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmp;
    await instance?.dispose();
    instance = undefined;
  });

  it("writes the summary of a long conversation by the same call", async () => {
    const pi = await create({ FAKE_PI_ANSWER: "They settled on port 9001." });
    const summary = await draftSummary([{ id: "1", role: "user", text: "Use port 9001" }], { signal: new AbortController().signal, generateText: toolFreeText(pi) });
    expect(summary).toContain("Model-written");
    expect(summary).toContain("They settled on port 9001.");
  });

  it("answers from a fresh tool-free process, prompt on stdin, in a temp folder removed after", async () => {
    const review = await create({ FAKE_PI_ANSWER: '{"decision":"deny"}' });
    expect(review.reviewPermission).toBeTypeOf("function");
    await expect(review.reviewPermission!(PROMPT)).resolves.toBe('{"decision":"deny"}');

    const row = reviewRow()!;
    expect(row.argv).toEqual(["--mode", "rpc", "--no-session", "-e", SPAWNED_PROXIES.piMcpExtension]);
    expect(rows().some((entry) => entry.argv?.some((arg) => arg.includes("sk-review-secret")))).toBe(false);
    expect(row.mcpConfig).toMatchObject({ mcpServers: {}, toolScope: { allow: [] } });
    // The config and its receipt live in the review folder (cwd is realpath'd).
    expect(basename(dirname(row.mcpConfig!.scopeReadyPath!))).toBe(basename(row.cwd!));
    expect(row.cwd).toContain(`${REVIEW_FOLDER_PREFIX}pi-`);
    expect(rows().filter((entry) => entry.prompt).map((entry) => entry.prompt!.message)).toEqual([PROMPT]);
    expect(existsSync(row.cwd!)).toBe(false);
    expect(reviewFolders()).toEqual([]);
  });

  it("answers a question by the same call, on the named model and with its usage", async () => {
    const pi = await create({ FAKE_PI_ANSWER: '{"answer":"9001"}' });
    const named = pi.models.options.map(({ id }) => id).find((id) => id !== reviewModel(pi.models))!;
    const used: Array<{ model: string; input?: number; output?: number }> = [];
    await expect(pi.plainText!("Which port?", { model: named, timeoutMs: 20_000, onUsage: (usage) => used.push(usage) })).resolves.toBe('{"answer":"9001"}');
    expect(rows().filter((row) => row.setModel).map((row) => row.setModel)).toEqual([splitPiModel(named)]);
    expect(reviewRow()!.mcpConfig).toMatchObject({ mcpServers: {}, toolScope: { allow: [] } });
    expect(used).toHaveLength(1);
    expect(used[0]).toMatchObject({ model: named });
    expect(used[0]!.input).toBeGreaterThan(0);
  });

  it("runs on reviewModel's pick from the catalog", async () => {
    const review = await create({ FAKE_PI_ANSWER: "ok" });
    const picked = reviewModel(review.models);
    expect(picked).not.toBe("");
    await review.reviewPermission!(PROMPT);
    expect(rows().filter((row) => row.setModel).map((row) => row.setModel)).toEqual([splitPiModel(picked)]);
  });

  it("stays on pi's own default when the catalog is empty", async () => {
    const review = await create({ FAKE_PI_ANSWER: "ok", FAKE_PI_MODELS: "", FAKE_PI_MODE: "no-models" });
    expect(review.models.options).toEqual([]);
    await expect(review.reviewPermission!(PROMPT)).resolves.toBe("ok");
    expect(rows().some((row) => row.setModel)).toBe(false);
  });

  it("refuses before sending any prompt when the extension never confirms the scope", async () => {
    const review = await create({ FAKE_PI_SCOPE_READY: "" });
    await expect(review.reviewPermission!(PROMPT)).rejects.toThrow(/enforcement is unavailable/);
    expect(reviewRow()).toBeDefined();
    expect(rows().some((row) => row.prompt)).toBe(false);
    expect(reviewFolders()).toEqual([]);
  });

  it("ends the review with an error when pi runs a tool anyway", async () => {
    const review = await create({ FAKE_PI_MODE: "review-tool" });
    await expect(review.reviewPermission!(PROMPT)).rejects.toThrow(/attempted a tool/);
    expect(alive(reviewRow()!.pid!)).toBe(false);
    expect(reviewFolders()).toEqual([]);
  });

  it("cancels a dialog and ends the review with an error", async () => {
    const review = await create({ FAKE_PI_MODE: "review-ui" });
    await expect(review.reviewPermission!(PROMPT)).rejects.toThrow(/asked for input/);
    // The cancel frame is written, but the process is killed right after, so
    // whether the fake logged it first is a race; the end of the run is not.
    expect(alive(reviewRow()!.pid!)).toBe(false);
    expect(reviewFolders()).toEqual([]);
  });

  it("aborts on the caller's signal and kills the process", async () => {
    const review = await create({ FAKE_PI_MODE: "hang" });
    const controller = new AbortController();
    const pending = review.reviewPermission!(PROMPT, controller.signal);
    // Abort once the prompt has reached the hanging process.
    for (let i = 0; i < 200 && !(existsSync(dump) && rows().some((row) => row.prompt)); i++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const pid = reviewRow()!.pid!;
    expect(alive(pid)).toBe(true);
    controller.abort();
    await expect(pending).rejects.toThrow("pi review aborted");
    expect(alive(pid)).toBe(false);
    expect(reviewFolders()).toEqual([]);
  });

  it("rejects at once on an already aborted signal without spawning", async () => {
    const review = await create();
    await expect(review.reviewPermission!(PROMPT, AbortSignal.abort())).rejects.toThrow("pi review aborted");
    expect(reviewRow()).toBeUndefined();
  });
});
