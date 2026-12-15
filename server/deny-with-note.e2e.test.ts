// Denying an approval with a note (F4), on the real server with the fake
// Claude CLI. Its scripted call asks a person (FAKE_CLAUDE_ASK_SCRIPT), and
// its closing reply repeats what the denial told it, so the test reads what
// the bot was given. The card keeps the person's words; a denial without a
// note is unchanged.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const SCRIPT = { "clean the build": [{ tool: "Bash", input: { command: "rm -rf dist" }, ask: true }] };

let child: ChildProcess;
let home = "";
let base = "";
let log = "";

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const messages = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? [];

async function until<T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 40_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${log.slice(-3_000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

posixOnly("denying an approval with a note", () => {
  let bot: { id: string; threadId: string };

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-deny-note-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    const script = join(home, "ask-script.json");
    writeFileSync(script, JSON.stringify(SCRIPT));
    writeFileSync(join(data, "config.json"), JSON.stringify({
      instances: { claude: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE }, environment: { FAKE_CLAUDE_ASK_SCRIPT: script } } },
    }));
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1),
        OMB_LOOPBACK_TRUST: "owner", TMPDIR: tmpdir(),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.on("data", (chunk) => (log += chunk));
    child.stderr!.on("data", (chunk) => (log += chunk));
    await until(async () => (await fetch(`${base}/api/health`).catch(() => null))?.ok, "the server to come up", 90_000);
    const created = await api("POST", "/api/bots", { name: "Scout" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    bot = created.body.bot;
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-fake" } })).status).toBe(200);
  }, 120_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  const askAndDeny = async (body: Record<string, unknown>) => {
    const before = (await messages(bot.threadId)).length;
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "please clean the build", threadId: bot.threadId })).status).toBe(202);
    const card = await until(async () => (await messages(bot.threadId)).slice(before)
      .find((m) => m.kind === "options" && m.card?.requestId && !m.card.answered), "the approval card");
    const answered = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card.requestId, behavior: "deny", message: "Denied by the user.", ...body });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.outcome).toBe("rejected");
    const reply = await until(async () => (await messages(bot.threadId)).slice(before)
      .find((m) => m.role === "bot" && m.kind === "text" && /ask denied/.test(m.text ?? "")), "the bot's reply");
    const settled = (await messages(bot.threadId)).find((m) => m.id === card.id)!.card;
    return { reply: reply.text as string, settled };
  };

  it("gives the bot the person's words as the reason and keeps them on the card", async () => {
    const { reply, settled } = await askAndDeny({ note: "  use rm -rf dist/cache only  " });
    expect(reply).toContain("(The user denied this and said: use rm -rf dist/cache only)");
    expect(settled.answered).toBe("deny");
    expect(settled.answeredText).toBe("use rm -rf dist/cache only");
  }, 60_000);

  it("a denial without a note is unchanged", async () => {
    const { reply, settled } = await askAndDeny({});
    expect(reply).toContain("(Denied by the user.)");
    expect(settled.answeredText).toBeUndefined();
  }, 60_000);
});
