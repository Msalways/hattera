// A6 acceptance, end to end: every session gets its own model (owner
// answer of 2026-12-08), on the real harness with the routing spine on and
// the gated fake Claude, whose three catalog models the test places in the
// pool's tiers.
//
// - A direct chat with a bot bound to a role runs its first turn on the
//   router's top candidate for that role, frozen for the thread: the next
//   turn keeps it after the pool's ranking moves and after the bot's own
//   model is changed. The owner's per-thread switch is used from the next
//   turn, with one `person` ModelChange. A bot with no role gets the general
//   role's pick. bots.json is never written with a routed choice.
// - A group turn with no override and no lead ask runs on the same kind of
//   per-thread pick for that bot; two threads can differ.
// - A pool with no model at all fails the turn in its own conversation.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { PoolResponse } from "../../shared/routing.ts";
import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

let h: SpineHarness;
/** Current versions, to pick from. */
let models: string[] = [];
/** Every model of the account, older versions too: what is taken out of use. */
let everyModel: string[] = [];

/** Places three of the gated engine's models, one per level, and removes its
 * other models. */
const placeLevels = async (easy: string, normal: string, hard: string) => {
  const placed = await h.api("PATCH", "/api/routing/pool", { entries: [
    { instanceId: "gated", model: easy, level: "easy", status: "in_pool" },
    { instanceId: "gated", model: normal, level: "normal", status: "in_pool" },
    { instanceId: "gated", model: hard, level: "hard", status: "in_pool" },
    ...everyModel.filter((model) => ![easy, normal, hard].includes(model)).map((model) => ({ instanceId: "gated", model, status: "removed_by_owner" })),
  ] });
  expect(placed.status, JSON.stringify(placed.body)).toBe(200);
};
const modelArg = (key: string) => {
  const argv = h.dumpOf(key)?.argv;
  return argv ? argv[argv.indexOf("--model") + 1] : undefined;
};
/** Each bot's model in bots.json as it is now. */
const botsJsonModels = (): Record<string, unknown> => {
  const raw = JSON.parse(readFileSync(join(h.home, ".openmausbot", "bots.json"), "utf8")) as { id: string; modelSelection?: unknown }[] | { bots: { id: string; modelSelection?: unknown }[] };
  return Object.fromEntries((Array.isArray(raw) ? raw : raw.bots).map((bot) => [bot.id, bot.modelSelection]));
};
const threadRow = (botId: string, threadId: string) =>
  h.query("SELECT selection_json, source, route_decision_id FROM thread_selections WHERE bot_id = ? AND thread_id = ?", botId, threadId)
    .map((row) => ({ model: JSON.parse(row.selection_json).model as string, source: row.source as string, decision: row.route_decision_id as string | null }))[0];
const threadChanges = (botId: string, threadId: string) =>
  h.query("SELECT source, to_json FROM model_changes WHERE scope = 'thread' AND scope_id = ? ORDER BY rowid", `${botId}/${threadId}`)
    .map((row) => [row.source, JSON.parse(row.to_json).model]);

beforeAll(async () => {
  h = await startSpineHarness({ prefix: "omb-session-models-", seededInstances: 1, instances: () => ({}) });
  models = (await h.usableModels()).map((entry) => entry.model).sort();
  everyModel = ((await h.pool()) as PoolResponse).entries.filter((entry) => entry.instanceId === "gated" && entry.usable).map((entry) => entry.model);
  expect(models.length).toBeGreaterThanOrEqual(3);
}, 60_000);

afterAll(async () => {
  await h?.stop();
});

posixOnly("every session gets its own model (A6)", () => {
  it("a direct chat runs on the router's pick for the bot's role, frozen for the thread; the owner's switch is used next; the bot's own model is neither read nor written", async () => {
    const [m0, m1, m2] = models as [string, string, string];
    await placeLevels(m0, m1, m2);
    // The bot's own model is the easy one: a chat is normal work.
    const bot = await h.createBot("Builder Bee", "gated", m0);
    const bound = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "builder", bots: [bot.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    const thread = bot.threadId;
    h.release(thread);
    const before = botsJsonModels()[bot.id];
    expect(before).toMatchObject({ instanceId: "gated", model: m0 });
    // Before its first turn the thread says the router will pick.
    expect(await h.taskOf(bot.id, thread)).toMatchObject({ modelRouting: "pending" });
    const replies = async () => (await h.messages(thread)).filter((message) => message.role === "bot" && message.kind === "text").length;
    const send = async (text: string) => {
      const before = await replies();
      const sent = await h.api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: thread });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      await expect.poll(replies, { timeout: 30_000 }).toBeGreaterThan(before);
      await expect.poll(async () => Boolean((await h.botState(bot.id))?.busy), { timeout: 20_000 }).toBe(false);
    };

    // First turn: the builder role's top candidate, frozen with its decision.
    await send("FIRST");
    expect(modelArg(thread)).toBe(m1);
    expect(threadRow(bot.id, thread)).toMatchObject({ model: m1, source: "router", decision: expect.any(String) });
    expect(h.query("SELECT role_id, chosen_model FROM route_decisions WHERE id = ?", threadRow(bot.id, thread)!.decision!)).toEqual([{ role_id: "builder", chosen_model: m1 }]);
    expect(threadChanges(bot.id, thread)).toEqual([["router", m1]]);
    expect((await h.messages(thread)).some((message) => String(message.tool?.name ?? "").includes("picked by model routing for Builder Bee"))).toBe(true);
    expect(await h.taskOf(bot.id, thread)).toMatchObject({ modelRouting: "router", followsBotModel: false, modelSelection: { instanceId: "gated", model: m1 } });

    // The ranking moves (m2 is now the normal one) and the bot's own model
    // changes: the thread keeps its pick.
    await placeLevels(m0, m2, m1);
    expect((await h.api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "gated", model: m2 } })).status).toBe(200);
    await send("SECOND");
    expect(threadRow(bot.id, thread)).toMatchObject({ model: m1, source: "router" });
    expect(threadChanges(bot.id, thread)).toEqual([["router", m1]]);
    expect(modelArg(thread)).toBe(m1);

    // The owner switches this thread to the easy model: one person row,
    // and the next turn runs on it. Changing the bot's own model through the
    // thread switch is refused: it has none to change.
    expect((await h.api("PATCH", `/api/bots/${bot.id}/tasks/${thread}`, { modelSelection: { instanceId: "gated", model: m0 }, updateBotDefault: true, resetApprovalToAsk: true })).status).toBe(400);
    const switched = await h.api("PATCH", `/api/bots/${bot.id}/tasks/${thread}`, { modelSelection: { instanceId: "gated", model: m0 }, resetApprovalToAsk: true });
    expect(switched.status, JSON.stringify(switched.body)).toBe(200);
    expect(switched.body.task).toMatchObject({ modelRouting: "person", modelSelection: { model: m0 } });
    expect(threadChanges(bot.id, thread)).toEqual([["router", m1], ["person", m0]]);
    // A model outside the pool is refused.
    expect((await h.api("PATCH", `/api/bots/${bot.id}/tasks/${thread}`, { modelSelection: { instanceId: "gated", model: "no-such-model" }, resetApprovalToAsk: true })).status).toBeGreaterThanOrEqual(400);
    await send("THIRD");
    await expect.poll(() => modelArg(thread), { timeout: 20_000 }).toBe(m0);
    expect(threadRow(bot.id, thread)).toMatchObject({ model: m0, source: "person" });

    // Only the owner's bot settings edit wrote the bot's own model; no routed
    // choice reached bots.json.
    expect(botsJsonModels()[bot.id]).toMatchObject({ instanceId: "gated", model: m2 });
    expect(h.query("SELECT count(*) AS n FROM model_changes WHERE scope = 'bot' AND source = 'router'")[0].n).toBe(0);

    // A bot with no role: the general role's pick (normal now holds m2).
    const plain = await h.createBot("Plain Pat", "gated", m0);
    h.release(plain.threadId);
    expect((await h.api("POST", `/api/bots/${plain.id}/messages`, { text: "HELLO", threadId: plain.threadId })).status).toBe(202);
    await expect.poll(() => threadRow(plain.id, plain.threadId)?.model, { timeout: 20_000 }).toBe(m2);
    expect(h.query("SELECT role_id FROM route_decisions WHERE id = ?", threadRow(plain.id, plain.threadId)!.decision!)).toEqual([{ role_id: "general" }]);
    await expect.poll(() => modelArg(plain.threadId), { timeout: 20_000 }).toBe(m2);
    await expect.poll(async () => Boolean((await h.botState(plain.id))?.busy), { timeout: 20_000 }).toBe(false);
  }, 180_000);

  it("a group turn with no override and no lead ask runs on the bot's per-thread pick; two threads can differ", async () => {
    const [m0, m1, m2] = models as [string, string, string];
    await placeLevels(m0, m1, m2);
    const alpha = await h.createBot("Alpha Room", "gated", m0);
    const bravo = await h.createBot("Bravo Room", "gated", m0);
    const created = await h.api("POST", "/api/groups", {
      name: "Session room", memberIds: [alpha.id, bravo.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: alpha.id } },
    });
    expect(created.status).toBe(201);
    const group = created.body.group as { id: string; threadId: string };
    const threadT = group.threadId;
    const other = await h.api("POST", `/api/groups/${group.id}/tasks`, { title: "Other thread" });
    expect(other.status).toBe(201);
    const threadU = other.body.group.threadId as string;
    for (const key of ["peer", threadT, threadU]) h.release(key);
    const runs = (threadId: string) => h.query("SELECT bot_id, selection_source, requested_json, route_decision_id FROM runs WHERE kind = 'room_turn' AND thread_id = ? ORDER BY created_at, id", threadId)
      .map((row) => [row.bot_id, row.selection_source, JSON.parse(row.requested_json).model, row.route_decision_id !== null]);
    const quiet = async () => {
      await expect.poll(async () => {
        const room = ((await h.api("GET", "/api/bots?messages=0")).body.groups as any[]).find((candidate) => candidate.id === group.id);
        return Boolean(room?.working) || Boolean(room?.busyBotId);
      }, { timeout: 20_000 }).toBe(false);
      await expect.poll(() => h.query("SELECT count(*) AS n FROM runs WHERE kind = 'room_turn' AND status = 'running'")[0].n, { timeout: 20_000 }).toBe(0);
    };
    const say = async (threadId: string, text: string) => {
      const seen = runs(threadId).length;
      const sent = await h.api("POST", `/api/groups/${group.id}/messages`, { text, threadId });
      expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
      await expect.poll(() => runs(threadId).length, { timeout: 20_000 }).toBeGreaterThan(seen);
      await quiet();
    };

    await say(threadT, "@Bravo Room what do you think?");
    expect(runs(threadT)[0]).toEqual([bravo.id, "router_top", m1, true]);
    expect(threadRow(bravo.id, threadT)).toMatchObject({ model: m1, source: "router" });
    // The ranking moves: thread U gets the new pick, thread T keeps its own.
    await placeLevels(m0, m2, m1);
    await say(threadU, "@Bravo Room and here?");
    expect(runs(threadU)[0]).toEqual([bravo.id, "router_top", m2, true]);
    await say(threadT, "@Bravo Room again?");
    expect(runs(threadT).filter((run) => run[0] === bravo.id).map((run) => run[2])).toEqual([m1, m1]);
    // Never the bot's default.
    expect(h.query("SELECT count(*) AS n FROM runs WHERE kind = 'room_turn' AND selection_source = 'bot_default' AND bot_id IN (?, ?)", alpha.id, bravo.id)[0].n).toBe(0);
    expect(botsJsonModels()[bravo.id]).toMatchObject({ instanceId: "gated", model: m0 });
  }, 120_000);

  it("a pool with no model at all fails the turn visibly in its own conversation, never on the bot's own model", async () => {
    const [m0, m1, m2] = models as [string, string, string];
    const bot = await h.createBot("Empty Eve", "gated", m0);
    h.release(bot.threadId);
    const removed = await h.api("PATCH", "/api/routing/pool", { entries: everyModel.map((model) => ({ instanceId: "gated", model, status: "removed_by_owner" })) });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    try {
      const refused = await h.api("POST", `/api/bots/${bot.id}/messages`, { text: "NOPE", threadId: bot.threadId });
      // The router's refusal is the owner's setup to finish, not a failing
      // hattera.db: 409, words about the pool with a link to it, and the
      // spine's health untouched.
      expect(refused.status).toBe(409);
      expect(JSON.stringify(refused.body)).toContain("Empty Eve's turn did not run: there is no model yet that can serve the general role");
      const rows = (await h.messages(bot.threadId)).flatMap((message) => (message.tool ? [message.tool] : []));
      const row = rows.find((tool) => String(tool.name).includes("Empty Eve's turn did not run"));
      expect(row?.settingsLink).toBe("/?settings=routing#routing-pool-setup");
      expect(h.dumpOf(bot.threadId)).toBeUndefined();
      expect(threadRow(bot.id, bot.threadId)).toBeUndefined();
      expect((await h.api("GET", "/api/routing/health")).body).toMatchObject({ failingOperations: [] });
      expect((await h.api("GET", "/api/routing/health")).body).not.toMatchObject({ status: "failing" });
    } finally {
      await placeLevels(m0, m1, m2);
    }
    // With the pool back, the next message runs on the router's pick.
    expect((await h.api("POST", `/api/bots/${bot.id}/messages`, { text: "NOW", threadId: bot.threadId })).status).toBe(202);
    await expect.poll(() => threadRow(bot.id, bot.threadId)?.model, { timeout: 20_000 }).toBe(m1);
    await expect.poll(async () => (await h.api("GET", "/api/routing/health")).body.failingOperations, { timeout: 10_000 }).toEqual([]);
    await expect.poll(async () => Boolean((await h.botState(bot.id))?.busy), { timeout: 20_000 }).toBe(false);
  }, 120_000);
});
