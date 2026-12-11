// A room's own permission level (SV-08), on the real server with fake
// engines. Ada runs on the fake Claude CLI, told to read a file, write one
// and run a command each turn (FAKE_CLAUDE_ASK_TOOL), deciding by its own
// permission mode first as the real CLI does (FAKE_CLAUDE_NATIVE_PERMISSIONS).
// Scout runs on the fake ACP CLI as an engine with no Auto-accept edits,
// which leaves every permission to the app.
//
//   1. a room with no level: Ada asks at her own level, as before
//   2. the level changed while a turn runs applies from the next turn
//   3. in Approve for me, Ada reads and runs a command with no card
//   4. in Auto-accept edits, Ada applies the edit; Scout, whose engine has
//      no such level, asks, and the room says why
//   5. Full access and Custom are refused over HTTP, and a member session
//      (not an admin) cannot change the level at all
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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
const ADA_PERSON = "member@example.test";

let child: ChildProcess;
let home = "";
let base = "";
let log = "";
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
const room = async (groupId: string) => ((await api("GET", "/api/bots?messages=0")).body.groups as any[]).find((g) => g.id === groupId);
const setLevel = (groupId: string, mode: string | null, as?: string) => api("PATCH", `/api/groups/${groupId}/approval-mode`, { mode }, as);

async function until<T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${log.slice(-3_000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/** Allow every card the turn raises until the room is idle; returns them. */
async function answerUntilIdle(groupId: string, threadId: string): Promise<any[]> {
  const answered: any[] = [];
  await until(async () => {
    for (const card of (await cards(threadId)).filter((m) => !m.card.answered)) {
      const reply = await api("POST", `/api/threads/${threadId}/respond`, { requestId: card.card.requestId, behavior: "allow" });
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      answered.push(card);
    }
    return (await room(groupId)).working === false && (await cards(threadId)).every((m) => m.card.answered);
  }, "the room to finish its turn");
  return answered;
}

async function makeBot(name: string, instanceId: string, model: string) {
  const created = await api("POST", "/api/bots", { name });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const patched = await api("PATCH", `/api/bots/${created.body.bot.id}`, { modelSelection: { instanceId, model } });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return created.body.bot as { id: string; name: string };
}

async function makeRoom(name: string, memberIds: string[]) {
  const created = await api("POST", "/api/groups", { name, memberIds,
    setup: { bulletin: "", defaultResponder: memberIds.length > 1 ? { kind: "everyone" } : { kind: "member", botId: memberIds[0] } } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.group as { id: string; threadId: string };
}

const say = async (group: { id: string; threadId: string }, text: string) => {
  const sent = await api("POST", `/api/groups/${group.id}/messages`, { text, threadId: group.threadId });
  expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
};
const replyAfter = async (threadId: string, botId: string, count: number) =>
  (await messages(threadId)).filter((m) => m.role === "bot" && m.kind === "text" && m.from?.botId === botId).slice(count).map((m) => m.text).join("\n");

posixOnly("a room's own permission level", () => {
  let ada: { id: string; name: string };
  let scout: { id: string; name: string };

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    chmodSync(FAKE_ACP, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-room-approval-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({
      signIn: { admins: [BOSS], members: [ADA_PERSON] },
      instances: {
        claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_ASK_TOOL: "Read,Write,Bash", FAKE_CLAUDE_NATIVE_PERMISSIONS: "1" }, config: { cli: FAKE_CLAUDE } },
        opencode: { driver: "opencodeGo", config: { cli: FAKE_ACP }, environment: {
          FAKE_ACP_MODELS: "fixture/scout", FAKE_ACP_MODE: "permission",
          FAKE_ACP_PERMISSION_TOOL_CALL: JSON.stringify({ kind: "edit", title: "Edit fixture.txt", rawInput: { file_path: "fixture.txt" } }),
        } },
      },
    }));
    const role = (email: string) => (email === BOSS ? ["admin", "client"] as const : ["client"] as const);
    const registry = new SessionRegistry({ file: join(data, "sessions.json"), emailScopes: (email) => [...role(email)] });
    for (const email of [BOSS, ADA_PERSON]) tokens[email] = registry.issue({ label: email, email, scopes: [...role(email)] }).token;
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
    ada = await makeBot("Ada", "claude", "claude-fake");
    scout = await makeBot("Scout", "opencode", "fixture/scout");
  }, 120_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("leaves a room with no level as it was, and takes a change made mid-turn from the next turn", async () => {
    const desk = await makeRoom("Desk", [ada.id]);
    expect(await room(desk.id)).toMatchObject({ approvalMode: null, memberApproval: [] });

    await say(desk, "read the file, write one, run a command");
    // Ada's own level is Ask: her first action stops on a card.
    const first = await until(async () => (await cards(desk.threadId)).find((m) => !m.card.answered), "Ada's first card");
    expect((await room(desk.id)).working).toBe(true);

    // The person sets Approve for me while that turn waits on its card.
    const raised = await setLevel(desk.id, "auto");
    expect(raised.status, JSON.stringify(raised.body)).toBe(200);
    expect(raised.body.group).toMatchObject({ approvalMode: "auto", memberApproval: [{ botId: ada.id, mode: "auto", stepDown: null }] });
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    // The running turn keeps the level it was sent with: the card waits.
    expect((await cards(desk.threadId)).find((m) => m.card.requestId === first.card.requestId).card.answered).toBeUndefined();
    const answered = await answerUntilIdle(desk.id, desk.threadId);
    expect(answered.map((card) => card.card.requestId)).toContain(first.card.requestId);
    expect(await replyAfter(desk.threadId, ada.id, 0)).toMatch(/ask allowed in default mode/);

    // The next turn runs in Approve for me: a file read and a command, no card.
    const before = (await cards(desk.threadId)).length;
    const repliesBefore = (await messages(desk.threadId)).filter((m) => m.role === "bot" && m.kind === "text" && m.from?.botId === ada.id).length;
    await say(desk, "again, please");
    const reply = await until(async () => (await replyAfter(desk.threadId, ada.id, repliesBefore)) || null, "Ada's second reply");
    expect(reply).toContain("Read ran unasked in auto mode");
    expect(reply).toContain("Bash ran unasked in auto mode");
    expect(await cards(desk.threadId)).toHaveLength(before);
  }, 120_000);

  it("in Auto-accept edits lets a member that has it apply the edit, and one that has not asks, saying why", async () => {
    const pair = await makeRoom("Pair", [ada.id, scout.id]);
    const set = await setLevel(pair.id, "edits");
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.group.memberApproval).toEqual([
      { botId: ada.id, mode: "edits", stepDown: null },
      { botId: scout.id, mode: "ask", stepDown: "no-edits" },
    ]);

    await say(pair, "edit fixture.txt");
    const answered = await answerUntilIdle(pair.id, pair.threadId);
    // Ada read and wrote without asking; only her command asked.
    const adaReply = await replyAfter(pair.threadId, ada.id, 0);
    expect(adaReply).toContain("Read ran unasked in acceptEdits mode");
    expect(adaReply).toContain("Write ran unasked in acceptEdits mode");
    expect(adaReply).toMatch(/Bash ask allowed in acceptEdits mode/);
    // Scout's edit asked: its engine has no Auto-accept edits.
    expect(answered.map((card) => card.from?.botId).sort()).toEqual([ada.id, scout.id].sort());
  }, 120_000);

  it("sets Full access and Custom only through Hattera on this computer, and only for an admin", async () => {
    const shut = await makeRoom("Shut", [ada.id]);
    for (const mode of ["full", "custom"]) {
      const refused = await setLevel(shut.id, mode);
      expect(refused.status).toBe(403);
      expect(refused.body.error).toMatch(/need Hattera on this computer/);
    }
    const member = await setLevel(shut.id, "auto", ADA_PERSON);
    expect(member.status).toBe(403);
    expect(await room(shut.id)).toMatchObject({ approvalMode: null });
    // Clearing goes back to each member's own level.
    expect((await setLevel(shut.id, "ask")).status).toBe(200);
    expect((await setLevel(shut.id, null)).body.group).toMatchObject({ approvalMode: null, memberApproval: [] });
  }, 60_000);
});
