// A one-time yes stays one-time, on the real server with the fake ACP agent
// set to offer only a lasting yes: the plain answer is refused with the card
// left open, an action the level would answer by itself brings the card
// instead (a web search under Approve for me; Full access takes the same
// branch), and only the lasting yes the owner names is sent. CI only: it
// starts a server.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { signInFakeGrok } from "./testing/signed-in-grok.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const LASTING_ONLY = [
  { optionId: "allow-always", kind: "allow_always", name: "Allow every shell command" },
  { optionId: "reject", kind: "reject_once" },
];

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

async function until<T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 40_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${log.slice(-3_000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

posixOnly("an agent that offers only a lasting yes", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-one-time-yes-"));
    signInFakeGrok(home);
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    const engine = (environment: Record<string, string> = {}) => ({
      driver: "grokAgent", config: { cli: FAKE_CLI, fullAuto: false },
      environment: { FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_OPTIONS: JSON.stringify(LASTING_ONLY), ...environment },
    });
    writeFileSync(join(data, "config.json"), JSON.stringify({ instances: {
      shell: engine(),
      search: engine({ FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify({ kind: "web_search", title: "Search", rawInput: { query: "weather" } }) }),
    } }));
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
  }, 120_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it.each([
    { instanceId: "shell", autoApprove: false }, { instanceId: "search", autoApprove: true },
  ])("asks the owner, refuses a plain yes and takes the named one ($instanceId)", async ({ instanceId, autoApprove }) => {
    const created = await api("POST", "/api/bots", { name: `Scout ${instanceId}` });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    const patched = await api("PATCH", `/api/bots/${bot.id}`, {
      modelSelection: { instanceId, model: "fake-model" }, autoApprove,
    });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "run it", threadId: bot.threadId })).status).toBe(202);
    const messages = async (): Promise<any[]> => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages ?? [];
    const card = await until(async () => (await messages()).find((m) => m.kind === "options" && m.card?.requestId), "the approval card");
    expect(card.card).toMatchObject({
      allowOnce: false, lastingAllows: [{ id: "allow-always", scope: { kind: "agent", label: "Allow every shell command" }, lasts: "agent" }],
    });

    const respond = (body: Record<string, unknown>) => api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card.requestId, behavior: "allow", ...body });
    for (const body of [{}, { always: true }, { lastingId: "something-else" }]) {
      expect((await respond(body)).status, JSON.stringify(body)).toBe(403);
    }
    expect((await messages()).find((m) => m.id === card.id).card.answered).toBeUndefined();

    const answered = await respond({ lastingId: "allow-always" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.outcome).toBe("allowed-once");
    await until(async () => (await messages()).find((m) => m.id === card.id)?.card.answered === "allow", "the card to settle");
    // the log keeps how wide and how long the yes was, not "once"
    const row = await until(async () => ((await api("GET", "/api/decisions")).body.decisions as any[])
      .find((r) => r.requestId === card.card.requestId && r.decision === "user-approved"), "the decision row");
    expect(row.reach).toEqual({ covers: { kind: "agent", label: "Allow every shell command" }, lasts: "agent" });
    // and the owner sees it, as something Hattera cannot take back
    const { answers } = (await api("GET", "/api/kept-answers")).body;
    const listed = answers.find((answer: any) => answer.botId === bot.id);
    expect(listed).toMatchObject({ threadId: bot.threadId, heldBy: "agent", covers: { kind: "agent", label: "Allow every shell command" } });
    expect((await api("DELETE", `/api/kept-answers/${listed.id}`)).status).toBe(409);
  }, 90_000);
});
