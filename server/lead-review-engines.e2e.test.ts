// Lead review (SV-12) whatever engine the lead runs on, on the real server
// with fake engines. Scout works on the fake Claude CLI, whose scripted
// `pnpm install` is a call its engine's reviewer leaves for a person even
// under Approve for me (FAKE_CLAUDE_ASK_SCRIPT). The leads are not on Claude:
// - Pepper runs on a fake ACP engine (OpenCode), which reviews on its own
//   isolated one-shot session and approves;
// - Quill runs on a second fake ACP engine whose review cannot start (its
//   session/new is refused), so the review runs on another connected engine,
//   still as Quill, and the decision log names that engine.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const BOSS = "boss@example.test";
const ACP_MODEL = "fixture/lead";

const SCRIPT = { "install the deps": [{ tool: "Bash", input: { command: "pnpm install" }, ask: true }] };
/** What the Claude engine answers when it reviews as a fallback. */
const FALLBACK_REVIEWS = { '"pnpm install"': JSON.stringify({ verdict: "approve", reason: "the tests need the deps" }) };

let child: ChildProcess;
let home = "";
let data = "";
let base = "";
let log = "";
let claudeReviewDump = "";
const tokens: Record<string, string> = {};

const api = async (method: string, path: string, body?: unknown, as: string = BOSS): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), authorization: `Bearer ${tokens[as]}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
const messages = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? [];
const cards = async (threadId: string) => (await messages(threadId)).filter((m) => m.kind === "options" && m.card?.requestType === "permission");
const notices = async (threadId: string) => (await messages(threadId)).filter((m) => m.kind === "activity" && m.tool?.name?.startsWith("notice:")).map((m) => m.tool.name as string);
const replies = async (threadId: string, botId: string) => (await messages(threadId)).filter((m) => m.role === "bot" && m.kind === "text" && m.from?.botId === botId).map((m) => m.text as string);
const decisions = (): any[] => readdirSync(join(data, "decisions")).filter((name) => name.endsWith(".ndjson"))
  .flatMap((name) => readFileSync(join(data, "decisions", name), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)));

async function until<T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 40_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${log.slice(-3_000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function makeBot(name: string, instanceId: string, model: string) {
  const created = await api("POST", "/api/bots", { name });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const patched = await api("PATCH", `/api/bots/${created.body.bot.id}`, { modelSelection: { instanceId, model } });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return created.body.bot as { id: string; name: string; threadId: string };
}

posixOnly("lead review on any engine", () => {
  let pepper: { id: string; name: string; threadId: string };
  let quill: { id: string; name: string; threadId: string };
  let scout: { id: string; name: string; threadId: string };

  async function room(name: string, lead: { id: string }) {
    const created = await api("POST", "/api/groups", { name, memberIds: [lead.id, scout.id],
      setup: { bulletin: "Get the release tests green", defaultResponder: { kind: "member", botId: lead.id } } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const group = created.body.group as { id: string; threadId: string };
    expect((await api("PATCH", `/api/groups/${group.id}/approval-mode`, { mode: "auto" })).status).toBe(200);
    return group;
  }
  const ask = async (group: { id: string; threadId: string }, text: string) => {
    const sent = await api("POST", `/api/groups/${group.id}/messages`, { text: `@Scout ${text}`, threadId: group.threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
  };
  const idle = (groupId: string) => until(async () => {
    const group = ((await api("GET", "/api/bots?messages=0")).body.groups as any[]).find((g) => g.id === groupId);
    return group?.working === false;
  }, "the room to go idle");

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    chmodSync(FAKE_ACP, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-lead-review-engines-"));
    data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    const script = join(home, "ask-script.json");
    const routes = join(home, "review-routes.json");
    const refusal = join(home, "session-new-refused.json");
    claudeReviewDump = join(home, "claude-review-dump.json");
    writeFileSync(script, JSON.stringify(SCRIPT));
    writeFileSync(routes, JSON.stringify(FALLBACK_REVIEWS));
    writeFileSync(refusal, JSON.stringify({ code: -32000, message: "Authentication required" }));
    writeFileSync(join(data, "config.json"), JSON.stringify({
      signIn: { admins: [BOSS] },
      instances: {
        claude: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE }, environment: {
          FAKE_CLAUDE_NATIVE_PERMISSIONS: "1", FAKE_CLAUDE_ASK_SCRIPT: script, FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TEXT_DUMP: claudeReviewDump,
        } },
        acp: { driver: "opencodeGo", displayName: "OpenCode lead", config: { cli: FAKE_ACP }, environment: {
          FAKE_ACP_MODELS: ACP_MODEL, FAKE_ACP_TEXT_REPLY: JSON.stringify({ verdict: "approve", reason: "needed to run the tests" }),
        } },
        broken: { driver: "opencodeGo", displayName: "OpenCode signed out", config: { cli: FAKE_ACP }, environment: {
          FAKE_ACP_MODELS: ACP_MODEL, FAKE_ACP_RPC_FAILURE_METHOD: "session/new", FAKE_ACP_RPC_FAILURE_FILE: refusal,
        } },
      },
    }));
    const registry = new SessionRegistry({ file: join(data, "sessions.json"), emailScopes: () => ["admin", "client"] });
    tokens[BOSS] = registry.issue({ label: BOSS, email: BOSS, scopes: ["admin", "client"] }).token;
    registry.close();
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
    pepper = await makeBot("Pepper", "acp", ACP_MODEL);
    quill = await makeBot("Quill", "broken", ACP_MODEL);
    scout = await makeBot("Scout", "claude", "claude-fake");
  }, 120_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("a lead on an ACP engine reviews on its own engine and approves", async () => {
    const group = await room("ACP lead", pepper);
    await ask(group, "install the deps");
    const line = await until(async () => (await notices(group.threadId)).find((text) => text.includes("Pepper approved")), "the lead's line");
    expect(line).toBe("notice: Pepper approved Scout's `pnpm install`: needed to run the tests");
    await idle(group.id);
    expect(await cards(group.threadId)).toEqual([]);
    expect((await replies(group.threadId, scout.id)).join("\n")).toContain("ask allowed in auto mode");
    const row = await until(async () => decisions().find((entry) => entry.source === "lead-review" && entry.threadId === group.threadId), "the decision row");
    expect(row).toMatchObject({ decision: "auto-approved", botId: scout.id,
      reviewer: { botId: pepper.id, verdict: "approve", engine: { instanceId: "acp", name: "OpenCode lead", fallback: false } } });
  }, 90_000);

  it("a lead whose engine cannot review is reviewed for on another engine, still as the lead", async () => {
    const group = await room("Fallback lead", quill);
    await ask(group, "install the deps");
    const line = await until(async () => (await notices(group.threadId)).find((text) => text.includes("Quill approved")), "the lead's line");
    expect(line).toBe("notice: Quill approved Scout's `pnpm install`: the tests need the deps");
    await idle(group.id);
    expect(await cards(group.threadId)).toEqual([]);
    // The fallback engine was asked as Quill, with the request as untrusted data.
    const prompt = JSON.parse(readFileSync(claudeReviewDump, "utf8")).prompt as string;
    expect(prompt).toContain("You are Quill");
    expect(prompt).toContain("You review it as the lead of this room");
    expect(prompt).toMatch(/<untrusted-data-[0-9a-f]+>/);
    const row = await until(async () => decisions().find((entry) => entry.source === "lead-review" && entry.threadId === group.threadId), "the decision row");
    expect(row).toMatchObject({ decision: "auto-approved",
      reviewer: { botId: quill.id, botName: "Quill", verdict: "approve", engine: { instanceId: "claude", fallback: true } } });
  }, 90_000);
});
