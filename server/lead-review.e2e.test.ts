// Lead review of risky requests (SV-12) on the real server with fake engines.
// Pepper leads each room (it answers the room's messages) and is the Chief of
// Staff; Scout works. Both run on the fake Claude CLI with native permission
// modes (FAKE_CLAUDE_NATIVE_PERMISSIONS): Scout's scripted calls marked `ask`
// are ones its engine's reviewer leaves for a person even under Approve for
// me (FAKE_CLAUDE_ASK_SCRIPT). Pepper's review is the same CLI's tool-free
// one-shot, answering by the command it is shown (FAKE_CLAUDE_TEXT_ROUTES).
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
const posixOnly = describe.skipIf(process.platform === "win32");
const BOSS = "boss@example.test";
const MEMBER = "member@example.test";

/** What Scout does when the person's message contains each phrase. */
const SCRIPT = {
  "install the deps": [{ tool: "Bash", input: { command: "pnpm install" }, ask: true }],
  "add left-pad": [{ tool: "Bash", input: { command: "pnpm add left-pad" }, ask: true }],
  "add lodash": [{ tool: "Bash", input: { command: "pnpm add lodash" }, ask: true }],
  "dedupe please": [{ tool: "Bash", input: { command: "pnpm dedupe" }, ask: true }],
  "clean the build": [{ tool: "Bash", input: { command: "rm -rf dist" }, ask: true }],
  "ship it": [{ tool: "Bash", input: { command: "git push origin main" }, ask: true }],
  "outside the sandbox": [{ tool: "Bash", input: { command: "pnpm install", dangerouslyDisableSandbox: true }, ask: true }],
};
/** What Pepper answers, by the command in the review prompt. */
const REVIEWS = {
  '"pnpm add left-pad"': JSON.stringify({ verdict: "not_needed", reason: "padding is built in", alternative: "use String.prototype.padStart" }),
  '"pnpm add lodash"': JSON.stringify({ verdict: "unsure", recommendation: "allow", reason: "a large new dependency" }),
  '"pnpm dedupe"': "Looks fine to me, go ahead.",
  '"pnpm install"': JSON.stringify({ verdict: "approve", reason: "needed to run the tests" }),
};

let child: ChildProcess;
let home = "";
let data = "";
let base = "";
let log = "";
let reviewDump = "";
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

async function makeBot(name: string) {
  const created = await api("POST", "/api/bots", { name });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const patched = await api("PATCH", `/api/bots/${created.body.bot.id}`, { modelSelection: { instanceId: "claude", model: "claude-fake" } });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return created.body.bot as { id: string; name: string; threadId: string };
}

posixOnly("lead review of risky requests", () => {
  let pepper: { id: string; name: string; threadId: string };
  let scout: { id: string; name: string; threadId: string };

  async function room(name: string) {
    const created = await api("POST", "/api/groups", { name, memberIds: [pepper.id, scout.id],
      setup: { bulletin: "Get the release tests green", defaultResponder: { kind: "member", botId: pepper.id } } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const group = created.body.group as { id: string; threadId: string };
    expect((await api("PATCH", `/api/groups/${group.id}/approval-mode`, { mode: "auto" })).status).toBe(200);
    return group;
  }
  const ask = async (group: { id: string; threadId: string }, text: string, who = "Scout") => {
    const sent = await api("POST", `/api/groups/${group.id}/messages`, { text: `@${who} ${text}`, threadId: group.threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
  };
  const idle = (groupId: string) => until(async () => {
    const group = ((await api("GET", "/api/bots?messages=0")).body.groups as any[]).find((g) => g.id === groupId);
    return group?.working === false;
  }, "the room to go idle");

  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "omb-lead-review-"));
    data = join(home, ".openmausbot");
    mkdirSync(data, { recursive: true });
    const script = join(home, "ask-script.json");
    const routes = join(home, "review-routes.json");
    reviewDump = join(home, "review-dump.json");
    writeFileSync(script, JSON.stringify(SCRIPT));
    writeFileSync(routes, JSON.stringify(REVIEWS));
    writeFileSync(join(data, "config.json"), JSON.stringify({
      signIn: { admins: [BOSS], members: [MEMBER] },
      instances: {
        claude: { driver: "claudeAgent", config: { cli: FAKE_CLAUDE }, environment: {
          FAKE_CLAUDE_NATIVE_PERMISSIONS: "1", FAKE_CLAUDE_ASK_SCRIPT: script, FAKE_CLAUDE_TEXT_ROUTES: routes, FAKE_CLAUDE_TEXT_DUMP: reviewDump,
        } },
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
    pepper = await makeBot("Pepper");
    scout = await makeBot("Scout");
  }, 120_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("approve: the lead allows an ordinary request, the room shows why, and the decision is logged", async () => {
    const group = await room("Approve");
    await ask(group, "install the deps");
    const line = await until(async () => (await notices(group.threadId)).find((text) => text.includes("Pepper approved")), "the lead's line");
    expect(line).toBe("notice: Pepper approved Scout's `pnpm install`: needed to run the tests");
    await idle(group.id);
    expect(await cards(group.threadId)).toEqual([]);
    expect((await replies(group.threadId, scout.id)).join("\n")).toContain("ask allowed in auto mode");
    // The review ran outside Pepper's conversation, with the request as untrusted data.
    const prompt = JSON.parse(readFileSync(reviewDump, "utf8")).prompt as string;
    expect(prompt).toMatch(/<untrusted-data-[0-9a-f]+>/);
    expect(prompt).toContain('"command": "pnpm install"');
    expect(prompt).toContain("Get the release tests green");
    expect(await replies(group.threadId, pepper.id)).toEqual([]);
    await until(async () => decisions().find((row) => row.source === "lead-review" && row.decision === "auto-approved" && row.threadId === group.threadId), "the decision row");
    expect(decisions().find((row) => row.source === "lead-review" && row.threadId === group.threadId)).toMatchObject({
      botId: scout.id, tool: "Bash", reviewer: { botId: pepper.id, verdict: "approve", reason: "needed to run the tests" },
    });
  }, 90_000);

  it("not needed: the request is denied and the requester hears why", async () => {
    const group = await room("Refuse");
    await ask(group, "add left-pad");
    await until(async () => (await notices(group.threadId)).find((text) => text.includes("Pepper turned down")), "the lead's line");
    await idle(group.id);
    const said = (await replies(group.threadId, scout.id)).join("\n");
    expect(said).toContain("ask denied in auto mode");
    expect(said).toContain("padding is built in");
    expect(said).toContain("Instead: use String.prototype.padStart");
    expect(await cards(group.threadId)).toEqual([]);
  }, 90_000);

  it("unsure: a Needs you item with the lead's recommendation, answered in one tap; a peer never sees its text", async () => {
    const group = await room("Unsure");
    await ask(group, "add lodash");
    const card = await until(async () => (await cards(group.threadId)).find((m) => !m.card.answered), "the owner's card");
    expect(card.card.leadReview).toEqual({ outcome: "unsure", leadId: pepper.id, leadName: "Pepper", recommendation: "allow", reason: "a large new dependency" });
    const item = await until(async () => ((await api("GET", "/api/needs-you")).body.items as any[]).find((entry) => entry.kind === "lead_review" && entry.where?.threadId === group.threadId), "the needs-you item");
    expect(item).toMatchObject({ botId: scout.id, blocking: true, text: "Pepper is unsure and recommends allowing it: a large new dependency" });
    // The same card is not also listed as a plain approval.
    expect(((await api("GET", "/api/needs-you")).body.items as any[]).filter((entry) => entry.where?.threadId === group.threadId)).toHaveLength(1);
    const peer = ((await api("GET", "/api/needs-you", undefined, MEMBER)).body.items as any[]).find((entry) => entry.id === item.id);
    expect(peer).toBeTruthy();
    expect(peer).not.toHaveProperty("text");

    expect((await api("POST", `/api/threads/${group.threadId}/respond`, { requestId: card.card.requestId, behavior: "allow" })).status).toBe(200);
    await idle(group.id);
    expect((await replies(group.threadId, scout.id)).join("\n")).toContain("ask allowed in auto mode");
    await until(async () => !((await api("GET", "/api/needs-you")).body.items as any[]).some((entry) => entry.id === item.id), "the item to leave");
  }, 90_000);

  it("a malformed answer reaches the owner, saying the lead could not review it", async () => {
    const group = await room("Garbled");
    await ask(group, "dedupe please");
    const card = await until(async () => (await cards(group.threadId)).find((m) => !m.card.answered), "the owner's card");
    expect(card.card.leadReview).toEqual({ outcome: "failed", leadId: pepper.id, leadName: "Pepper", failure: "malformed" });
    await api("POST", `/api/threads/${group.threadId}/respond`, { requestId: card.card.requestId, behavior: "deny" });
    await idle(group.id);
  }, 90_000);

  it("hard stops skip the lead and reach the owner", async () => {
    // One room each: a room turn's prompt carries the room's earlier messages.
    for (const [text, stop] of [["clean the build", "destructive"], ["ship it", "outbound"]] as const) {
      const group = await room(`Stop ${stop}`);
      await ask(group, text);
      const card = await until(async () => (await cards(group.threadId)).find((m) => !m.card.answered), `the ${stop} card`);
      await api("POST", `/api/threads/${group.threadId}/respond`, { requestId: card.card.requestId, behavior: "deny" });
      await idle(group.id);
      expect(card.card.leadReview).toEqual({ outcome: "hard_stop", stop });
      expect((await notices(group.threadId)).filter((line) => line.includes("Pepper"))).toEqual([]);
    }
  }, 90_000);

  it("the lead never approves above the room's level, nor its own request", async () => {
    const group = await room("Ceiling");
    await ask(group, "outside the sandbox");
    const widen = await until(async () => (await cards(group.threadId)).find((m) => !m.card.answered), "the sandbox card");
    await api("POST", `/api/threads/${group.threadId}/respond`, { requestId: widen.card.requestId, behavior: "deny" });
    await idle(group.id);
    expect(widen.card.heldCode).toBe("approval.held.sandbox");
    expect(widen.card.leadReview).toBeUndefined();

    const own = await room("Own");
    await ask(own, "install the deps", "Pepper");
    const card = await until(async () => (await cards(own.threadId)).find((m) => !m.card.answered), "the lead's own card");
    await api("POST", `/api/threads/${own.threadId}/respond`, { requestId: card.card.requestId, behavior: "allow" });
    await idle(own.id);
    expect(card.from?.botId).toBe(pepper.id);
    expect(card.card.leadReview).toBeUndefined();
    expect((await notices(own.threadId)).filter((line) => line.includes("approved"))).toEqual([]);
  }, 90_000);

  it("off means today's card, and only an admin turns it back on", async () => {
    const group = await room("Off");
    expect((await api("PATCH", `/api/groups/${group.id}/lead-review`, { on: false }, MEMBER)).status).toBe(403);
    const off = await api("PATCH", `/api/groups/${group.id}/lead-review`, { on: false });
    expect(off.status, JSON.stringify(off.body)).toBe(200);
    expect(off.body.group.leadReview).toBe(false);
    await ask(group, "install the deps");
    const card = await until(async () => (await cards(group.threadId)).find((m) => !m.card.answered), "the owner's card");
    await api("POST", `/api/threads/${group.threadId}/respond`, { requestId: card.card.requestId, behavior: "allow" });
    await idle(group.id);
    expect(card.card.leadReview).toBeUndefined();
    expect(card.card.heldCode).toBe("approval.held.native");
    expect(await notices(group.threadId)).toEqual([]);
    expect((await api("PATCH", `/api/groups/${group.id}/lead-review`, { on: true })).body.group.leadReview).toBe(true);
  }, 90_000);

  it("in a bot's own chat the Chief of Staff reviews, and the bot's switch turns that off", async () => {
    expect((await api("PATCH", `/api/bots/${pepper.id}`, { chiefOfStaff: true })).status).toBe(200);
    expect((await api("PATCH", `/api/bots/${scout.id}`, { approvalMode: "auto" })).status).toBe(200);
    const sent = await api("POST", `/api/bots/${scout.id}/messages`, { text: "install the deps", threadId: scout.threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    const line = await until(async () => (await notices(scout.threadId)).find((text) => text.includes("Pepper approved")), "the Chief's line");
    expect(line).toBe("notice: Pepper approved Scout's `pnpm install`: needed to run the tests");

    await until(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === scout.id)?.busy === false, "Scout to finish");
    expect((await api("PATCH", `/api/bots/${scout.id}/lead-review`, { on: false })).body.bot.leadReview).toBe(false);
    await api("POST", `/api/bots/${scout.id}/messages`, { text: "install the deps again", threadId: scout.threadId });
    const card = await until(async () => (await cards(scout.threadId)).find((m) => !m.card.answered), "the owner's card");
    expect(card.card.leadReview).toBeUndefined();
    await api("POST", `/api/threads/${scout.threadId}/respond`, { requestId: card.card.requestId, behavior: "allow" });
  }, 90_000);
});
