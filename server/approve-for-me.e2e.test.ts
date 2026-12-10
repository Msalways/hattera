// "Approve for me everywhere" (SV-11) on the real server with fake engines.
// Ada (Ask) and Bea (Auto-accept edits) run on the fake Claude CLI, which has
// an automatic reviewer; Scout runs on the fake ACP CLI as an engine without
// one. Full access and Custom cannot be made over HTTP; that they are left
// alone is server/approve-for-me.test.ts and the store test.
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
const MEMBER = "member@example.test";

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
const everything = async () => (await api("GET", "/api/bots?messages=0")).body as { bots: any[]; groups: any[] };

async function until<T>(read: () => Promise<T | null | undefined | false>, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${log.slice(-3_000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function makeBot(name: string, instanceId: string, model: string, approvalMode?: string) {
  const created = await api("POST", "/api/bots", { name });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const patched = await api("PATCH", `/api/bots/${created.body.bot.id}`, { modelSelection: { instanceId, model }, ...(approvalMode ? { approvalMode } : {}) });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return patched.body.bot as { id: string; name: string; approvalMode?: string };
}

async function makeRoom(name: string, memberIds: string[], as?: string) {
  const created = await api("POST", "/api/groups", { name, memberIds, setup: { bulletin: "", defaultResponder: { kind: "member", botId: memberIds[0] } } }, as);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.group as { id: string; threadId: string; approvalMode: string | null };
}

posixOnly("Approve for me everywhere", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    chmodSync(FAKE_ACP, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-approve-everywhere-"));
    const data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, "config.json"), JSON.stringify({
      signIn: { admins: [BOSS], members: [MEMBER] },
      instances: {
        claude: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE } },
        opencode: { driver: "opencodeGo", config: { cli: FAKE_ACP }, environment: { FAKE_ACP_MODELS: "fixture/scout" } },
      },
    }));
    const role = (email: string) => (email === BOSS ? ["admin", "client"] as const : ["client"] as const);
    const registry = new SessionRegistry({ file: join(data, "sessions.json"), emailScopes: (email) => [...role(email)] });
    for (const email of [BOSS, MEMBER]) tokens[email] = registry.issue({ label: email, email, scopes: [...role(email)] }).token;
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
  }, 120_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("moves Ask and Auto-accept edits to Approve for me, says which engine has none, and starts new bots and rooms there", async () => {
    const ada = await makeBot("Ada", "claude", "claude-fake");
    const bea = await makeBot("Bea", "claude", "claude-fake", "edits");
    const scout = await makeBot("Scout", "opencode", "fixture/scout");
    const desk = await makeRoom("Desk", [ada.id]);
    expect((await api("PATCH", `/api/groups/${desk.id}/approval-mode`, { mode: "edits" })).status).toBe(200);
    const open = await makeRoom("Open", [bea.id]);

    // A member is refused, reading or writing.
    expect((await api("GET", "/api/approvals/approve-for-me", undefined, MEMBER)).status).toBe(403);
    expect((await api("PUT", "/api/approvals/approve-for-me", { on: true }, MEMBER)).status).toBe(403);
    expect((await everything()).bots.find((bot) => bot.id === ada.id).approvalMode ?? "ask").toBe("ask");

    const preview = await api("GET", "/api/approvals/approve-for-me");
    expect(preview.body).toMatchObject({ on: false, needsLocalWarning: false });
    const outcomes = (entries: any[]) => Object.fromEntries(entries.map((entry) => [entry.name, entry.outcome]));
    expect(outcomes(preview.body.bots)).toMatchObject({ Ada: "moved", Bea: "moved", Scout: "no-engine" });
    expect(outcomes(preview.body.rooms)).toMatchObject({ Desk: "moved", Open: "own-levels" });

    const on = await api("PUT", "/api/approvals/approve-for-me", { on: true });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(on.body.on).toBe(true);
    const after = await everything();
    const level = (id: string) => after.bots.find((bot) => bot.id === id).approvalMode ?? "ask";
    expect([level(ada.id), level(bea.id), level(scout.id)]).toEqual(["auto", "auto", "ask"]);
    expect(after.groups.find((group) => group.id === desk.id).approvalMode).toBe("auto");
    expect(after.groups.find((group) => group.id === open.id).approvalMode).toBeNull();
    expect(outcomes(on.body.bots)).toMatchObject({ Ada: "already", Bea: "already", Scout: "no-engine" });

    // New bots and new rooms start on Approve for me.
    const nova = await api("POST", "/api/bots", { name: "Nova" });
    expect(nova.status, JSON.stringify(nova.body)).toBe(201);
    expect(nova.body.bot.approvalMode).toBe("auto");
    const fresh = await makeRoom("Fresh", [ada.id]);
    expect(fresh.approvalMode).toBe("auto");
    // A room a member makes keeps each bot's own level.
    const theirs = await makeRoom("Theirs", [ada.id], MEMBER);
    expect(theirs.approvalMode).toBeNull();

    // Off lowers nothing; it only stops the defaults.
    const off = await api("PUT", "/api/approvals/approve-for-me", { on: false });
    expect(off.status).toBe(200);
    const later = await everything();
    expect(later.bots.find((bot) => bot.id === ada.id).approvalMode).toBe("auto");
    expect(later.groups.find((group) => group.id === desk.id).approvalMode).toBe("auto");
    const plain = await api("POST", "/api/bots", { name: "Plain" });
    expect(plain.body.bot.approvalMode ?? "ask").toBe("ask");
    expect((await makeRoom("Later", [ada.id])).approvalMode).toBeNull();
    // The owner can still lower one bot afterwards.
    expect((await api("PATCH", `/api/bots/${ada.id}`, { approvalMode: "ask" })).body.bot.approvalMode).toBe("ask");
  }, 120_000);
});
