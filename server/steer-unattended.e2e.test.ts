// A webhook's run stays what it is, whatever is sent into it.
//
// The bot is on Auto. A message POSTed into the running turn is steered into
// it, and gives the turn no more than it had: the next thing it asks for ends
// the run, and nobody is shown a card.
//
// Boots the real harness with the fake Claude CLI in `slow` mode (the turn
// stays open behind a gate file) and drives the permission broker directly,
// the way the CLI's permission proxy does, so the ask is exactly what a tool
// call would raise mid-turn. POSIX-gated like the other CLI e2es.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");

let child: ChildProcess;
let home = "";
let base = "";
let stderr = "";
let finishGate = "";

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const getBot = async (id: string) => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: { id: string }) => b.id === id);
const threadMessages = async (threadId: string): Promise<Array<{ kind: string; card?: { requestId?: string; answered?: string }; tool?: { name: string } }>> =>
  (await api("GET", `/api/threads/${threadId}/messages`)).body.messages ?? [];

/** The broker's bind candidates, as server/drivers/claude.ts derives them —
 * duplicated rather than imported because DATA_DIR there is fixed at import
 * time from this process's HOME, not the fixture's. botId is folded into
 * both the deterministic and fallback paths (#1017/#1102) so this must stay
 * in lockstep with permissionSocketPath/brokerSocketCandidates there. */
function brokerCandidates(threadId: string, botId: string): string[] {
  const dataDir = join(home, ".openmausbot");
  const prefix = threadId.replace(/[^\w-]/g, "").slice(0, 4);
  const digest = createHash("sha256").update(`${botId}\0${threadId}`).digest("hex").slice(0, 4);
  const scope = createHash("sha256").update(`${dataDir}\0${child.pid}\0${botId}\0${threadId}`).digest("hex").slice(0, 16);
  return [join(dataDir, `perm-${prefix}${digest}.sock`), join(tmpdir(), `omb-perm-${scope}.sock`)];
}

async function connectBroker(threadId: string, botId: string): Promise<Socket> {
  await expect.poll(() => brokerCandidates(threadId, botId).some((path) => existsSync(path)), { timeout: 20_000 }).toBe(true);
  for (const path of brokerCandidates(threadId, botId)) {
    if (!existsSync(path)) continue;
    const socket = await new Promise<Socket | null>((resolve) => {
      const conn = connect(path);
      conn.once("connect", () => resolve(conn));
      conn.once("error", () => resolve(null));
    });
    if (socket) return socket;
  }
  throw new Error(`no broker socket among ${brokerCandidates(threadId, botId).join(", ")}`);
}

/** Raise one permission ask and report whether the harness answered it. */
function ask(conn: Socket, id: string, command: string): { answered: () => boolean } {
  let answered = false;
  conn.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString().split("\n")) {
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.t === "answer" && msg.id === id) answered = true;
      } catch {
        /* partial line */
      }
    }
  });
  conn.write(JSON.stringify({ t: "ask", id, kind: "permission", tool: "Bash", input: { command } }) + "\n");
  return { answered: () => answered };
}

posixOnly("a steered message does not lift the unattended mark on its own", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-steer-unattended-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    finishGate = join(home, "finish.gate");
    writeFileSync(join(data, "config.json"), JSON.stringify({
      instances: {
        claude: {
          driver: "claudeAgent",
          environment: { FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: finishGate },
          // acceptEdits: permission asks reach the broker, which is where a
          // real tool call's ask would arrive from
          config: { cli: FAKE_CLAUDE, permissionMode: "acceptEdits" },
        },
      },
    }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        OMB_LOOPBACK_TRUST: "owner", // test harness opt-in: loopback requests act as the owner
        OMB_PORT: String(port),
        OMB_WEBHOOK_PORT: String(port + 1),
        // the broker falls back to os.tmpdir() under a deep HOME; the child
        // has to agree with this process about where that is
        TMPDIR: tmpdir(),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    const deadline = Date.now() + 20_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${stderr}`);
      try {
        if ((await fetch(`${base}/api/health`)).ok) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }, 40_000);

  afterAll(async () => {
    writeFileSync(finishGate, "finish");
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("ends at its first request after a line was steered into it, with no card", async () => {
    const bot = (await api("GET", "/api/bots?messages=0")).body.bots[0];
    // auto mode ON: an attended turn would sail straight through
    expect((await api("PATCH", `/api/bots/${bot.id}`, {
      autoApprove: true,
      modelSelection: { instanceId: "claude", model: "claude-fake" },
    })).status).toBe(200);
    const hook = await api("POST", "/api/webhooks", {
      name: "Nightly build",
      prompt: "Handle the incoming build event",
      botId: bot.id,
      runOn: "maus",
    });
    expect(hook.status).toBe(201);
    const delivered = await fetch(hook.body.credential.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "failed" }),
    });
    expect(delivered.status).toBe(202);
    const { runId } = (await delivered.json()) as { runId: string };

    let runThreadId = "";
    await expect.poll(async () => {
      const run = ((await api("GET", "/api/routines")).body.runs ?? []).find((r: { id: string }) => r.id === runId);
      runThreadId = run?.threadId ?? "";
      return Boolean(runThreadId);
    }, { timeout: 20_000 }).toBe(true);
    const runTask = async () => (await getBot(bot.id))?.tasks.find((task: { threadId: string }) => task.threadId === runThreadId);
    await expect.poll(async () => (await runTask())?.busy, { timeout: 20_000 }).toBe(true);
    // the chat the person has open stays theirs
    expect((await getBot(bot.id))?.threadId).toBe(bot.threadId);

    const conn = await connectBroker(runThreadId, bot.id);
    try {
      // the bot's own loopback POST into its running turn — no session, no
      // desktop capability, the way a shell inside the turn would send it
      const steer = await api("POST", `/api/bots/${bot.id}/messages`, { text: "continue", threadId: runThreadId });
      expect(steer.status).toBe(202);
      expect(steer.body.steered).toBe(true);

      // An ordinary command, deliberately: nothing about it is dangerous.
      ask(conn, "ask-after-steer", "ls -la ./dist");
      const why = "Stopped: the bot asked to run a command. A run started from outside cannot run commands.";
      await expect.poll(async () => ((await api("GET", "/api/routines")).body.runs ?? []).find((r: { id: string }) => r.id === runId), { timeout: 20_000 })
        .toMatchObject({ status: "failed", error: why });
      await expect.poll(async () => (await runTask())?.busy, { timeout: 20_000 }).toBeFalsy();
      // The run ended once, as failed: its own conversation does not light up as a finished one does.
      expect((await runTask())?.unread).not.toBe(true);
      const lines = await threadMessages(runThreadId);
      expect(lines.filter((m) => m.card)).toEqual([]);
      const said = lines.flatMap((m) => m.tool ? [m.tool.name] : []);
      expect(said.filter((line) => line.includes(why))).toHaveLength(1);
      expect(said.some((line) => line.startsWith("The bot asked: ") && line.includes("ls -la ./dist"))).toBe(true);
      const row = ((await api("GET", "/api/decisions")).body.decisions as Array<Record<string, unknown>>).find((r) => r.requestId === "ask-after-steer");
      expect(row).toMatchObject({ threadId: runThreadId, decision: "auto-denied", source: "outside-text", unattended: true });
    } finally {
      conn.destroy();
      writeFileSync(finishGate, "finish");
      await api("POST", `/api/bots/${bot.id}/interrupt`, {}).catch(() => undefined);
    }
  }, 60_000);
});
