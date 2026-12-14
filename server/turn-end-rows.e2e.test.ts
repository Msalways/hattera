import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

// How a turn that did not finish is stored, end to end with the fake claude
// CLI. M6: an API error the CLI reports as assistant text ("API Error: 529
// Overloaded…", flagged is_api_error_message) is a failed turn, not a reply:
// the same "error: …" row every other failed turn is. M14: a turn the person
// stops leaves a Stopped row, whatever the engine said on its way out.

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");

let child: ChildProcess;
let home = "";
let base = "";
let output = "";

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
};

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), "omb-turn-end-rows-"));
  const data = join(home, ".openmausbot");
  const staticDir = join(home, "static");
  mkdirSync(data, { recursive: true });
  mkdirSync(join(staticDir, "assets"), { recursive: true });
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>Turn end rows test</title>");
  writeFileSync(join(staticDir, "assets", "smoke.css"), "body{}");
  writeFileSync(join(data, "config.json"), JSON.stringify({
    instances: {
      failing: {
        driver: "claudeAgent", displayName: "Failing fixture", config: { cli: FAKE_CLAUDE },
        environment: { FAKE_CLAUDE_MODE: "api-error" },
      },
      hanging: {
        driver: "claudeAgent", displayName: "Hanging fixture", config: { cli: FAKE_CLAUDE },
        environment: { FAKE_CLAUDE_MODE: "hang" },
      },
    },
  }));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home,
      USERPROFILE: home,
      OMB_LOOPBACK_TRUST: "owner", // test harness opt-in: loopback requests act as the owner
      OMB_PORT: String(port),
      OMB_WEBHOOK_PORT: String(port + 1),
      OMB_STATIC_DIR: staticDir,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", (chunk) => (output += chunk));
  child.stderr!.on("data", (chunk) => (output += chunk));
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${output}`);
    try {
      if ((await fetch(`${base}/api/health`)).status === 200) break;
    } catch {
      // still starting
    }
    if (Date.now() >= deadline) throw new Error(`server never became healthy: ${output}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}, 30_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

type Row = { role: string; kind: string; text?: string; tool?: { name: string; ok?: boolean } };
const rowsOf = async (threadId: string): Promise<Row[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body?.messages ?? [];
const idle = async (botId: string): Promise<boolean> =>
  !(await api("GET", "/api/bots?messages=0")).body.bots.find((candidate: { id: string }) => candidate.id === botId)?.busy;

describe("a turn the person stops", { timeout: 60_000 }, () => {
  it("leaves one Stopped row", async () => {
    const bot = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "hanging", model: "claude-sonnet-5" }, requireAvailableModel: true,
    })).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { memoryUpkeep: false })).status).toBe(200);
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "Run a long job" });
    expect(sent.status).toBe(202);
    const threadId = sent.body.threadId;
    await expect.poll(async () => !(await idle(bot.id)), { timeout: 20_000, interval: 100 }).toBe(true);
    expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId })).status).toBe(200);
    await expect.poll(async () => await idle(bot.id) && (await rowsOf(threadId)).some((row) => row.tool?.name === "stopped: Stopped"),
      { timeout: 20_000, interval: 150 }).toBe(true);
    expect((await rowsOf(threadId)).filter((row) => row.tool?.name === "stopped: Stopped")).toHaveLength(1);
  });
});

describe("an API error the engine reports as text", { timeout: 60_000 }, () => {
  it("is stored as a failed-turn row, never as the bot's reply", async () => {
    const bot = (await api("POST", "/api/bots", {
      modelSelection: { instanceId: "failing", model: "claude-sonnet-5" }, requireAvailableModel: true,
    })).body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { memoryUpkeep: false })).status).toBe(200);
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "Try something that fails" });
    expect(sent.status).toBe(202);
    const threadId = sent.body.threadId;
    let rows: Row[] = [];
    await expect.poll(async () => {
      rows = await rowsOf(threadId);
      return await idle(bot.id) && rows.some((row) => row.kind === "activity" && row.tool?.name.startsWith("error:"));
    }, { timeout: 20_000, interval: 150 }).toBe(true);
    const failed = rows.filter((row) => row.kind === "activity" && row.tool?.name.startsWith("error:"));
    expect(failed).toHaveLength(1);
    expect(failed[0].tool).toMatchObject({ name: "error: API Error: 529 Overloaded. This is a server-side issue, usually temporary.", ok: false });
    expect(rows.filter((row) => row.role === "bot" && row.kind === "text" && row.text?.includes("API Error"))).toEqual([]);
  });
});
