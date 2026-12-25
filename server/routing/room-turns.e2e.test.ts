// P1-21 acceptance, end to end: group turns run on a per-run selection, on
// the real harness with the routing spine on and a fake engine.
//
// Bots Alpha and Bravo share a group. The owner sets Bravo's model in thread
// T: Bravo's turn in T runs on it; Bravo elsewhere and Alpha run on their
// per-thread router picks (A6), never their defaults. A change made while
// Bravo's turn is held open applies from the next turn. Usage rows carry the run id and the actual model, and no room
// turn writes a bot's model to bots.json (watched for the whole test).
//
// Turns on the gated fake Claude are held open until the test writes their
// gate, so "mid-turn" is observed, not raced. Runs are read straight from
// hattera.db (read-only). Same POSIX gating as the other fake-engine e2e
// tests (shebang scripts).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { runEnforcementChecks } from "../testing/enforcement-checks.ts";
import { admitOfferedModels } from "../testing/pool-admission.ts";
import { freePortBlock } from "../testing/ports.ts";
import { flushUsageLedger, readUsage } from "../usage-ledger.ts";
import type { PoolResponse, RoomOverridesResponse } from "../../shared/routing.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");

let child: ChildProcess;
let home = "";
let data = "";
let gates = "";
let base = "";
let stderr = "";
let watcher: FSWatcher | undefined;
/** Each bot's model in bots.json at every write the watch saw. */
const botsJsonWrites: Array<Record<string, unknown>> = [];

const api = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};
const release = (key: string) => writeFileSync(join(gates, `${key}.gate`), "finish");
const argvOf = (key: string): string[] | undefined => {
  try {
    return JSON.parse(readFileSync(join(gates, `${key}.json`), "utf8")).argv;
  } catch {
    return undefined;
  }
};
const modelArg = (argv: string[] | undefined) => argv?.[argv.indexOf("--model") + 1];
const pool = async (): Promise<PoolResponse> => (await api("GET", "/api/routing/pool")).body;
const state = async () => (await api("GET", "/api/bots?messages=0")).body as { bots: any[]; groups: any[] };
const readDb = <T>(work: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(data, "hattera.db"), { readOnly: true });
  try {
    return work(db);
  } finally {
    db.close();
  }
};
/** The router's frozen pick for this bot in this thread (A6). */
const pickOf = (botId: string, threadId: string): string | undefined => readDb((db) => {
  const row = db.prepare("SELECT selection_json FROM thread_selections WHERE bot_id = ? AND thread_id = ?").get(botId, threadId) as { selection_json: string } | undefined;
  return row ? JSON.parse(row.selection_json).model : undefined;
});
const roomRuns = (): any[] => readDb((db) => (db.prepare("SELECT * FROM runs WHERE kind = 'room_turn' ORDER BY created_at, id").all() as any[])
  .map((row) => ({ ...row, requested: JSON.parse(row.requested_json) })));
const createBot = async (name: string, model: string) => {
  const created = (await api("POST", "/api/bots", {})).body.bot;
  const patched = await api("PATCH", `/api/bots/${created.id}`, { name, notifications: true, modelSelection: { instanceId: "gated", model } });
  expect(patched.status).toBe(200);
  return patched.body.bot as { id: string; name: string };
};
const recordBotsJson = () => {
  try {
    const bots = JSON.parse(readFileSync(join(data, "bots.json"), "utf8")) as { id: string; modelSelection?: unknown }[] | { bots: { id: string; modelSelection?: unknown }[] };
    const list = Array.isArray(bots) ? bots : bots.bots;
    botsJsonWrites.push(Object.fromEntries(list.map((bot) => [bot.id, bot.modelSelection])));
  } catch {
    // mid-rename: the next event reads the finished file
  }
};

beforeAll(async () => {
  chmodSync(FAKE_CLAUDE, 0o755);
  home = mkdtempSync(join(tmpdir(), "omb-room-turns-"));
  gates = join(home, "gates");
  data = join(home, ".openmausbot");
  mkdirSync(data, { recursive: true });
  mkdirSync(gates, { recursive: true });
  // The gated Claude of delegate.e2e.test.ts: a launch holds its turns until
  // <gates>/<thread>.gate exists and dumps its argv under <thread>, the
  // thread being the agents server's.
  const gated = join(home, "gated-claude.mjs");
  writeFileSync(gated, [
    "#!/usr/bin/env node",
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { PassThrough } from "node:stream";',
    'const at = process.argv.indexOf("--mcp-config");',
    "let thread = null;",
    "if (at >= 0) {",
    "  try {",
    '    const servers = JSON.parse(readFileSync(process.argv[at + 1], "utf8")).mcpServers ?? {};',
    "    for (const server of Object.values(servers)) thread ??= server?.env?.OMB_THREAD_ID ?? null;",
    "  } catch {}",
    "}",
    "const relay = new PassThrough();",
    "const real = process.stdin;",
    'Object.defineProperty(process, "stdin", { value: relay, configurable: true });',
    "let decided = false;",
    'let held = "";',
    'real.on("data", (chunk) => {',
    "  if (decided) { relay.write(chunk); return; }",
    "  held += chunk;",
    '  const nl = held.indexOf("\\n");',
    "  if (nl === -1) return;",
    '  const key = thread ?? "peer";',
    `  process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(${JSON.stringify(gates)}, key + ".gate");`,
    `  process.env.FAKE_CLAUDE_DUMP = join(${JSON.stringify(gates)}, key + ".json");`,
    "  decided = true;",
    "  relay.write(held);",
    '  held = "";',
    "});",
    'real.on("end", () => relay.end());',
    'process.env.FAKE_CLAUDE_MODE = "slow";',
    `await import(${JSON.stringify(pathToFileURL(FAKE_CLAUDE).href)});`,
  ].join("\n"), { mode: 0o700 });
  writeFileSync(join(data, "config.json"), JSON.stringify({
    features: { routingSpine: true, enforcementAutoCheck: false },
    instances: { gated: { driver: "claudeAgent", displayName: "Gated fixture", config: { cli: gated } } },
  }));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home,
      USERPROFILE: home,
      OMB_PORT: String(port),
      OMB_WEBHOOK_PORT: String(port + 1),
      OMB_LOOPBACK_TRUST: "owner",
      OMB_TEST_HARNESS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${stderr}`);
    try {
      if ((await fetch(`${base}/api/health`)).status === 200) break;
    } catch {}
    if (Date.now() >= deadline) throw new Error(`server never became healthy: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const seeded = Date.now() + 30_000;
  // The owner admits the fixture's models as they appear (S1 admission).
  while ((await admitOfferedModels(base)).entries.filter((entry) => entry.instanceId === "gated" && entry.status === "in_pool").length < 3) {
    if (Date.now() > seeded) throw new Error(`the pool never held three fixture models: ${JSON.stringify(await pool())}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  // Writer roles go only to engines that passed the permission check.
  expect(await runEnforcementChecks(base, ["gated"])).toEqual({ gated: "pass" });
}, 60_000);

afterAll(async () => {
  watcher?.close();
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

posixOnly("group turns on a per-run selection (P1-21)", () => {
  it("runs Bravo on the owner's model in thread T only, freezes it per run, books usage to the run, and never writes a bot's model", async () => {
    const [m0, m1, m2] = (await pool()).entries.filter((entry) => entry.instanceId === "gated" && entry.status === "in_pool").map((entry) => entry.model);
    const alpha = await createBot("Alpha", m0!);
    const bravo = await createBot("Bravo", m0!);
    const created = await api("POST", "/api/groups", {
      name: "Feature room", memberIds: [alpha.id, bravo.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: alpha.id } },
    });
    expect(created.status).toBe(201);
    const group = created.body.group as { id: string; threadId: string };
    const threadT = group.threadId;
    const other = await api("POST", `/api/groups/${group.id}/tasks`, { title: "Other thread" });
    expect(other.status).toBe(201);
    const threadU = other.body.group.threadId as string;
    expect(threadU).not.toBe(threadT);

    // Every bots.json write from here on is recorded.
    recordBotsJson();
    const before = botsJsonWrites[0]!;
    expect(before[alpha.id]).toMatchObject({ instanceId: "gated", model: m0 });
    watcher = watch(data, (_event, file) => {
      if (file === "bots.json") recordBotsJson();
    });

    const quiet = async () => {
      // `working` covers the whole operation, a chained mention included.
      await expect.poll(async () => {
        const room = (await state()).groups.find((candidate) => candidate.id === group.id);
        return Boolean(room?.working) || Boolean(room?.busyBotId);
      }, { timeout: 20_000 }).toBe(false);
      await expect.poll(() => roomRuns().filter((run) => run.status === "running").length, { timeout: 20_000 }).toBe(0);
      return roomRuns();
    };
    const say = async (threadId: string, text: string) => {
      const sent = await api("POST", `/api/groups/${group.id}/messages`, { text, threadId });
      expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    };
    /** The room turns a message started, once the room is quiet again. */
    const turnsOf = async (threadId: string, text: string) => {
      const seen = (await quiet()).length;
      await say(threadId, text);
      await expect.poll(() => roomRuns().length, { timeout: 20_000 }).toBeGreaterThan(seen);
      return (await quiet()).slice(seen).map((run) => [run.bot_id, run.thread_id, run.selection_source, run.requested.model, run.status, run.actual_model]);
    };
    // A chained mention runs without the agents server, so its gate is
    // "peer"; only the first turn below is held.
    release("peer");

    // The owner sets Bravo's model in T: one person change of scope thread.
    const overridden = await api("PUT", `/api/routing/rooms/${threadT}/overrides/${bravo.id}`, { selection: { instanceId: "gated", model: m1 } });
    expect(overridden.status, JSON.stringify(overridden.body)).toBe(200);
    expect((overridden.body as RoomOverridesResponse).overrides).toEqual([expect.objectContaining({ botId: bravo.id, selection: { instanceId: "gated", model: m1 }, poolStatus: "in_pool" })]);
    expect((await api("GET", `/api/routing/rooms/${threadU}/overrides`)).body).toEqual({ threadId: threadU, overrides: [] });
    // Outside the pool, or for a bot not in the room, it is refused.
    expect((await api("PUT", `/api/routing/rooms/${threadT}/overrides/${bravo.id}`, { selection: { instanceId: "gated", model: "no-such-model" } })).status).toBe(409);
    expect((await api("PUT", `/api/routing/rooms/${threadT}/overrides/no-such-bot`, { selection: { instanceId: "gated", model: m1 } })).status).toBe(404);

    // Bravo's turn in T runs on M (held open at its gate).
    rmSync(join(gates, `${threadT}.gate`), { force: true });
    rmSync(join(gates, `${threadT}.json`), { force: true });
    await say(threadT, "@Bravo what do you think?");
    await expect.poll(() => modelArg(argvOf(threadT)), { timeout: 20_000 }).toBe(m1);
    await expect.poll(() => roomRuns().map((run) => [run.bot_id, run.thread_id, run.requested.model, run.selection_source, run.status]), { timeout: 10_000 })
      .toEqual([[bravo.id, threadT, m1, "owner_override", "running"]]);

    // Mid-turn the owner changes it: the running turn keeps its run's model.
    expect((await api("PUT", `/api/routing/rooms/${threadT}/overrides/${bravo.id}`, { selection: { instanceId: "gated", model: m2 } })).status).toBe(200);
    expect(roomRuns()[0]).toMatchObject({ status: "running", requested: { model: m1 } });
    release(threadT);
    expect((await quiet())[0]).toMatchObject({ status: "succeeded", actual_model: m1, actual_source: "engine_reported", requested: { model: m1 } });

    // The next turn uses the new override.
    expect(await turnsOf(threadT, "@Bravo and now?")).toEqual([[bravo.id, threadT, "owner_override", m2, "succeeded", m2]]);

    // Alpha in T runs on its router pick for T (A6). The fake engine echoes
    // the room, so Alpha's reply mentions Bravo, whose chained turn in T
    // keeps the override.
    expect(await turnsOf(threadT, "@Alpha your view?")).toEqual([
      [alpha.id, threadT, "router_top", pickOf(alpha.id, threadT), "succeeded", pickOf(alpha.id, threadT)],
      [bravo.id, threadT, "owner_override", m2, "succeeded", m2],
    ]);
    expect(pickOf(alpha.id, threadT)).toEqual(expect.any(String));
    // Bravo in another thread runs on its router pick there.
    release(threadU);
    expect(await turnsOf(threadU, "@Bravo hello here")).toEqual([[bravo.id, threadU, "router_top", pickOf(bravo.id, threadU), "succeeded", pickOf(bravo.id, threadU)]]);

    // Usage rows carry each run's id, the model it was booked to and the
    // model the engine reported.
    const runs = roomRuns();
    const booked = async () => {
      await flushUsageLedger(data);
      return readUsage(data, { from: new Date(0), to: new Date(Date.now() + 60_000) }).filter((row) => row.runId);
    };
    await expect.poll(async () => (await booked()).length, { timeout: 10_000 }).toBe(runs.length);
    expect((await booked()).map((row) => [row.runId, row.botId, row.threadId, row.instanceId, row.model, row.actualModel, row.actualSource])).toEqual(runs.map((run) => [
      run.id, run.bot_id, run.thread_id, "gated", run.requested.model, run.actual_model, "engine_reported",
    ]));

    // Clearing the override puts Bravo on its router pick in T, never its default.
    const cleared = await api("DELETE", `/api/routing/rooms/${threadT}/overrides/${bravo.id}`);
    expect(cleared.body).toEqual({ threadId: threadT, overrides: [] });
    const last = await turnsOf(threadT, "@Bravo last one");
    expect(last[0]).toEqual([bravo.id, threadT, "router_top", pickOf(bravo.id, threadT), "succeeded", pickOf(bravo.id, threadT)]);
    expect(last.every((run) => run[2] === "router_top")).toBe(true);

    // Each router pick is one router change of its thread.
    const picks = readDb((db) => db.prepare("SELECT scope_id FROM model_changes WHERE scope = 'thread' AND source = 'router' ORDER BY rowid").all() as any[]);
    expect(picks.map((row) => row.scope_id).sort()).toEqual([`${alpha.id}/${threadT}`, `${bravo.id}/${threadT}`, `${bravo.id}/${threadU}`].sort());
    // The override changes were recorded; no room turn changed a bot: the two
    // bot rows are the defaults the fixture gave Alpha and Bravo at creation.
    const changes = readDb((db) => db.prepare("SELECT scope, scope_id, source, to_json FROM model_changes WHERE scope IN ('thread', 'bot') AND source NOT IN ('migration', 'router') ORDER BY rowid").all() as any[]);
    expect(changes.map((row) => [row.scope, row.scope_id, row.source, row.to_json && JSON.parse(row.to_json).model])).toEqual([
      ["bot", alpha.id, "person", m0],
      ["bot", bravo.id, "person", m0],
      ["thread", `${bravo.id}/${threadT}`, "person", m1],
      ["thread", `${bravo.id}/${threadT}`, "person", m2],
      ["thread", `${bravo.id}/${threadT}`, "person", null],
    ]);
    expect(botsJsonWrites.length).toBeGreaterThan(0);
    for (const write of botsJsonWrites) {
      expect(write[alpha.id]).toEqual(before[alpha.id]);
      expect(write[bravo.id]).toEqual(before[bravo.id]);
    }
    const now = await state();
    for (const bot of [alpha, bravo]) expect(now.bots.find((candidate) => candidate.id === bot.id)?.modelSelection).toMatchObject({ instanceId: "gated", model: m0 });
  }, 120_000);
  it("an override that cannot be read stops the turn with a line in its thread, never runs the default, and the owner sees the failure and its recovery", async () => {
    const [m0, m1] = (await pool()).entries.filter((entry) => entry.instanceId === "gated" && entry.status === "in_pool").map((entry) => entry.model);
    const charlie = await createBot("Charlie", m0!);
    const delta = await createBot("Delta", m0!);
    const created = await api("POST", "/api/groups", {
      name: "Store room", memberIds: [charlie.id, delta.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: charlie.id } },
    });
    expect(created.status).toBe(201);
    const group = created.body.group as { id: string; threadId: string };
    const thread = group.threadId;
    // Turns here finish at once: nothing is held.
    release("peer");
    release(thread);
    const runsHere = () => roomRuns().filter((run) => run.thread_id === thread);
    const lines = async () => ((await api("GET", `/api/threads/${thread}/messages?limit=200`)).body.messages as any[]).map((message) => String(message.tool?.name ?? ""));
    const quiet = async () => {
      await expect.poll(async () => {
        const room = (await state()).groups.find((candidate) => candidate.id === group.id);
        return Boolean(room?.working) || Boolean(room?.busyBotId);
      }, { timeout: 20_000 }).toBe(false);
      await expect.poll(() => runsHere().filter((run) => run.status === "running").length, { timeout: 20_000 }).toBe(0);
    };
    const say = async (text: string) => {
      const sent = await api("POST", `/api/groups/${group.id}/messages`, { text, threadId: thread });
      expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    };
    expect((await api("PUT", `/api/routing/rooms/${thread}/overrides/${delta.id}`, { selection: { instanceId: "gated", model: m1 } })).status).toBe(200);

    // hattera.db cannot read the overrides (their table hidden): Delta's
    // turn does not run, on its default or at all, and its thread says why.
    const db = new DatabaseSync(join(data, "hattera.db"), { timeout: 5_000 });
    try {
      db.exec("ALTER TABLE room_thread_overrides RENAME TO room_thread_overrides_hidden");
      rmSync(join(gates, `${thread}.json`), { force: true });
      await say("@Delta what do you think?");
      await expect.poll(async () => (await lines()).some((line) => line.includes("Delta's turn did not run: Hattera could not choose the model of thread")), { timeout: 20_000 }).toBe(true);
      await quiet();
      expect(runsHere().filter((run) => run.bot_id === delta.id)).toEqual([]);
      expect(argvOf(thread)).toBeUndefined();
      const failing = await api("GET", "/api/routing/health");
      expect(failing.status).toBe(200);
      expect(failing.body).toMatchObject({ status: "failing", lastOperation: "room-plan", lastKind: "must", failingOperations: expect.arrayContaining(["room-plan"]) });
      expect(failing.body.lastMessage).toContain("room_thread_overrides");
    } finally {
      db.exec("ALTER TABLE room_thread_overrides_hidden RENAME TO room_thread_overrides");
      db.close();
    }

    // Readable again: the next turn runs on the owner's override, and the
    // owner sees the spine has recovered.
    await say("@Delta and now?");
    await expect.poll(() => runsHere().filter((run) => run.bot_id === delta.id).length, { timeout: 20_000 }).toBe(1);
    await quiet();
    expect(runsHere().filter((run) => run.bot_id === delta.id).map((run) => [run.selection_source, run.requested.model, run.status]))
      .toEqual([["owner_override", m1, "succeeded"]]);
    const recovered = (await api("GET", "/api/routing/health")).body;
    expect(recovered).toMatchObject({ status: "recovered", failingOperations: [] });
    expect(recovered.recoveredAt).toBeGreaterThanOrEqual(recovered.lastFailureAt);
  }, 120_000);
});
