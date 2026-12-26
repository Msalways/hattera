// 1b-04 acceptance, end to end: who speaks in a room task thread, and the
// lead's ask on a routed selection. The real harness with the routing spine
// and features.taskThreads on, and the gated fake Claude.
//
// Each room has a Lead (bound to the lead role), a Builder (bound to the
// builder role) and a Critic, the room's default responder. Launches are
// held until the test writes their gate, keyed <thread>.<bot>, so "the
// lead's turn", "the asked bot's run" and "work in another thread" are
// observed, not raced. Runs, asks and decisions are read from hattera.db.
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { candidateId } from "./lead-routing.ts";
import { ROUTING_OUTSIDE_ASK } from "./room-asks.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const key = (threadId: string, botId: string) => `${threadId}.${botId}`;
const CARD = { brief: "Add the export button", doneCheck: "pnpm test passes" };
type Bot = { id: string; threadId: string; name: string };

/** Helpers bound to one harness. */
function roomKit(h: () => SpineHarness) {
  const fresh = (...keys: string[]) => {
    for (const name of keys) {
      rmSync(join(h().gates, `${name}.gate`), { force: true });
      rmSync(join(h().gates, `${name}.json`), { force: true });
    }
  };
  const groupState = async (groupId: string) => ((await h().api("GET", "/api/bots?messages=0")).body.groups as any[]).find((group) => group.id === groupId);
  const quiet = async (groupId: string) => {
    await expect.poll(async () => {
      const group = await groupState(groupId);
      return Boolean(group?.working) || Boolean(group?.busyBotId) || (group?.tasks ?? []).some((task: any) => task.working);
    }, { timeout: 30_000 }).toBe(false);
  };
  const say = async (groupId: string, threadId: string, text: string) => {
    const sent = await h().api("POST", `/api/groups/${groupId}/messages`, { text, threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
  };
  const launched = (name: string) => expect.poll(() => h().dumpOf(name)?.mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN, { timeout: 20_000 }).toBeTruthy();
  const runsOf = (threadId: string, botId: string) => h().query("SELECT * FROM runs WHERE kind = 'room_turn' AND thread_id = ? AND bot_id = ? ORDER BY created_at, id", threadId, botId)
    .map((row) => ({ ...row, requested: JSON.parse(row.requested_json) }));
  const toolLines = async (threadId: string) => (await h().messages(threadId)).map((message) => String(message.tool?.name ?? ""));
  /** A room of Lead, Builder and Critic (the default responder), the roles
   * bound, and a task thread. */
  const setup = async (tag: string) => {
    const model = ((await h().pool()).entries as any[]).find((entry) => entry.instanceId === "gated").model as string;
    const lead = await h().createBot(`Lead ${tag}`, "gated", model);
    const builder = await h().createBot(`Builder ${tag}`, "gated", model);
    const critic = await h().createBot(`Critic ${tag}`, "gated", model);
    const bound = await h().api("PATCH", "/api/routing/roles", { roles: [{ roleId: "lead", bots: [lead.id] }, { roleId: "builder", bots: [builder.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    const created = await h().api("POST", "/api/groups", {
      name: `Room ${tag}`, memberIds: [lead.id, builder.id, critic.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: critic.id } },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const groupId = created.body.group.id as string;
    const overview = created.body.group.threadId as string;
    const thread = await h().api("POST", `/api/routing/rooms/${groupId}/threads`, { kind: "task", title: `Export ${tag}`, card: CARD });
    expect(thread.status, JSON.stringify(thread.body)).toBe(201);
    return { groupId, overview, task: thread.body.thread.threadId as string, lead, builder, critic };
  };
  /** The owner writes in the task thread naming nobody: only the lead's turn
   * starts, held open. */
  const leadTurn = async (room: { groupId: string; task: string; lead: Bot; critic: Bot }, text = "What is next here?") => {
    fresh(key(room.task, room.lead.id), key(room.task, room.critic.id));
    await say(room.groupId, room.task, text);
    await launched(key(room.task, room.lead.id));
    expect(h().dumpOf(key(room.task, room.critic.id))).toBeUndefined();
  };
  return { fresh, quiet, say, launched, runsOf, toolLines, setup, leadTurn };
}

posixOnly("the lead's ask in a task thread (1b-04)", () => {
  let h: SpineHarness;
  const kit = roomKit(() => h);

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-room-asks-",
      seededInstances: 1,
      threads: { maxConcurrentPerBot: 3 },
      features: { taskThreads: true },
      gateByBot: true,
      instances: () => ({}),
    });
    h.release("peer");
  }, 60_000);

  afterAll(async () => {
    await h?.stop();
  });

  it("the asked bot runs on the router's top candidate, source lead, with the decision recorded; the owner's override still wins", async () => {
    const room = await kit.setup("one");
    const { groupId, task, lead, builder } = room;
    const entries = ((await h.pool()).entries as any[]).filter((entry) => entry.instanceId === "gated" && entry.status === "in_pool");
    await kit.leadTurn(room);

    // The router's top candidate for the builder, and a default that differs from it.
    const preview = await h.proxyCall(key(task, lead.id), "route_preview", { candidates: true, bot_id: builder.id, role: "builder" });
    const topId = /^1 ([0-9a-z]{5}) /m.exec(preview.text)?.[1];
    const top = entries.find((entry) => candidateId(entry) === topId);
    expect(top, preview.text).toBeTruthy();
    const [ownDefault, overrideTo] = entries.filter((entry) => entry.model !== top.model);
    expect((await h.api("PATCH", `/api/bots/${builder.id}`, { modelSelection: { instanceId: "gated", model: ownDefault.model } })).status).toBe(200);

    const asked = await h.proxyCall(key(task, lead.id), "coordinate_bots", { bot_ids: [builder.id], message: "Build the export button." });
    expect(asked.isError, asked.text).toBe(false);
    const [ask] = h.query("SELECT * FROM room_asks WHERE thread_id = ?", task);
    expect(ask).toMatchObject({ bot_id: builder.id, asked_by: lead.id, group_id: groupId, selection_source: "router_top" });
    expect(JSON.parse(ask.selection_json)).toEqual({ instanceId: "gated", model: top.model });
    expect(h.query("SELECT role_id, chosen_model, chosen_by FROM route_decisions WHERE id = ?", ask.route_decision_id))
      .toEqual([{ role_id: "builder", chosen_model: top.model, chosen_by: "router-top" }]);
    // Nothing runs while the lead's own turn is on.
    expect(kit.runsOf(task, builder.id)).toEqual([]);

    kit.fresh(key(task, builder.id));
    h.release(key(task, lead.id));
    await expect.poll(() => kit.runsOf(task, builder.id).map((run) => run.status), { timeout: 20_000 }).toEqual(["running"]);
    const [run] = kit.runsOf(task, builder.id);
    expect(run).toMatchObject({ selection_source: "lead", route_decision_id: ask.route_decision_id, requested: { instanceId: "gated", model: top.model } });
    expect(h.query("SELECT run_id FROM room_ask_runs WHERE node_id = ?", ask.node_id)).toEqual([{ run_id: run.id }]);
    await kit.launched(key(task, builder.id));
    const argv = h.dumpOf(key(task, builder.id))!.argv!;
    expect(argv[argv.indexOf("--model") + 1]).toBe(top.model);
    h.release(key(task, builder.id));
    await kit.quiet(groupId);

    // The owner sets Builder's model in this thread: the next ask runs on it, and its decision is still recorded.
    const override = await h.api("PUT", `/api/routing/rooms/${task}/overrides/${builder.id}`, { selection: { instanceId: "gated", model: overrideTo.model } });
    expect(override.status, JSON.stringify(override.body)).toBe(200);
    await kit.leadTurn(room, "One more pass, please.");
    const again = await h.proxyCall(key(task, lead.id), "coordinate_bots", { bot_ids: [builder.id], message: "Check the export button again." });
    expect(again.isError, again.text).toBe(false);
    kit.fresh(key(task, builder.id));
    h.release(key(task, lead.id));
    await expect.poll(() => kit.runsOf(task, builder.id).map((r) => r.status), { timeout: 20_000 }).toEqual(["succeeded", "running"]);
    const second = kit.runsOf(task, builder.id)[1];
    expect(second).toMatchObject({ selection_source: "owner_override", requested: { instanceId: "gated", model: overrideTo.model } });
    const asks = h.query("SELECT node_id, route_decision_id FROM room_asks WHERE thread_id = ? ORDER BY created_at", task);
    expect(asks).toHaveLength(2);
    expect(h.query("SELECT id FROM route_decisions WHERE id = ?", asks[1].route_decision_id)).toHaveLength(1);
    expect(h.query("SELECT run_id FROM room_ask_runs WHERE node_id = ?", asks[1].node_id)).toEqual([{ run_id: second.id }]);
    h.release(key(task, builder.id));
    await kit.quiet(groupId);
    expect((await h.api("DELETE", `/api/routing/rooms/${task}/overrides/${builder.id}`)).status).toBeLessThan(300);
  }, 180_000);

  it("an ask whose selection left the pool, or whose record cannot be read, fails back to the lead; the bot's default never runs", async () => {
    const room = await kit.setup("two");
    const { groupId, task, lead, builder } = room;

    await kit.leadTurn(room);
    expect((await h.proxyCall(key(task, lead.id), "coordinate_bots", { bot_ids: [builder.id], message: "Build it." })).isError).toBe(false);
    const [ask] = h.query("SELECT * FROM room_asks WHERE thread_id = ?", task);
    const asked = JSON.parse(ask.selection_json);
    const removed = await h.api("PATCH", "/api/routing/pool", { entries: [{ instanceId: "gated", model: asked.model, status: "removed_by_owner" }] });
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    kit.fresh(key(task, builder.id));
    h.release(key(task, lead.id));
    const label = `id ${candidateId({ instanceId: "gated", model: asked.model, variant: "" })}`;
    await expect.poll(async () => (await kit.toolLines(task)).some((line) => line.includes(`${label} cannot answer: the owner removed it from the model pool`)), { timeout: 20_000 }).toBe(true);
    await kit.quiet(groupId);
    expect(kit.runsOf(task, builder.id)).toEqual([]);
    expect(h.dumpOf(key(task, builder.id))).toBeUndefined();
    expect((await h.api("PATCH", "/api/routing/pool", { entries: [{ instanceId: "gated", model: asked.model, status: "in_pool" }] })).status).toBe(200);

    // hattera.db cannot be read for the ask (its table hidden): the ask fails visibly, nothing runs on the default.
    await kit.leadTurn(room, "Try again.");
    expect((await h.proxyCall(key(task, lead.id), "coordinate_bots", { bot_ids: [builder.id], message: "Build it, second try." })).isError).toBe(false);
    const db = new DatabaseSync(join(h.home, ".openmausbot", "hattera.db"), { timeout: 5_000 });
    try {
      db.exec("ALTER TABLE room_asks RENAME TO room_asks_hidden");
      kit.fresh(key(task, builder.id));
      h.release(key(task, lead.id));
      await expect.poll(async () => (await kit.toolLines(task)).some((line) => line.includes("Hattera could not read the ask")), { timeout: 20_000 }).toBe(true);
      await kit.quiet(groupId);
      expect(kit.runsOf(task, builder.id)).toEqual([]);
      expect(h.dumpOf(key(task, builder.id))).toBeUndefined();
    } finally {
      db.exec("ALTER TABLE room_asks_hidden RENAME TO room_asks");
      db.close();
    }
  }, 180_000);

  it("who speaks: the owner's unaddressed message reaches the lead only, an @mention starts that bot; a non-lead bot cannot ask, and a bot's @mention starts no turn", async () => {
    const room = await kit.setup("three");
    const { groupId, task, overview, lead, builder, critic } = room;

    await kit.leadTurn(room, "Where are we?");
    h.release(key(task, lead.id));
    await kit.quiet(groupId);
    expect(kit.runsOf(task, critic.id)).toEqual([]);

    // The owner names the Critic: it runs on its router pick for the thread (A6), never its default. Its reply names the Builder.
    writeFileSync(join(h.gates, `${key(task, critic.id)}.replies.json`), JSON.stringify([`@${builder.name} please check this`]));
    kit.fresh(key(task, critic.id), key(task, builder.id));
    await kit.say(groupId, task, `@${critic.name} what do you think?`);
    await kit.launched(key(task, critic.id));
    expect(kit.runsOf(task, critic.id)).toMatchObject([{ status: "running", selection_source: "router_top" }]);
    const refused = await h.proxyCall(key(task, critic.id), "coordinate_bots", { bot_ids: [builder.id], message: "Check this." });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Only the room's lead asks teammates in a task, decision or question thread");
    expect(h.query("SELECT * FROM room_asks WHERE thread_id = ?", task)).toEqual([]);
    h.release(key(task, critic.id));
    await kit.quiet(groupId);
    expect((await h.messages(task)).some((message) => String(message.text ?? "").includes(`@${builder.name} please check this`))).toBe(true);
    expect(kit.runsOf(task, builder.id)).toEqual([]);
    expect(h.dumpOf(key(task, builder.id))).toBeUndefined();

    // The same reply in the overview thread hands the Builder, who serves a
    // routing role, the work as a room ask (F1): routed, with a decision,
    // and run on the ask's selection after the Critic's turn.
    writeFileSync(join(h.gates, `${key(overview, critic.id)}.replies.json`), JSON.stringify([`@${builder.name} please check this`]));
    kit.fresh(key(overview, critic.id), key(overview, builder.id));
    await kit.say(groupId, overview, `@${critic.name} and here?`);
    await kit.launched(key(overview, critic.id));
    h.release(key(overview, critic.id));
    await expect.poll(() => h.query("SELECT * FROM room_asks WHERE thread_id = ?", overview).length, { timeout: 20_000 }).toBe(1);
    const [ask] = h.query("SELECT * FROM room_asks WHERE thread_id = ?", overview);
    expect(ask).toMatchObject({ bot_id: builder.id, asked_by: critic.id, group_id: groupId });
    expect(h.query("SELECT role_id FROM route_decisions WHERE id = ?", ask.route_decision_id)).toEqual([{ role_id: "builder" }]);
    await expect.poll(() => kit.runsOf(overview, builder.id).map((run) => run.selection_source), { timeout: 20_000 }).toEqual(["lead"]);
    expect(kit.runsOf(overview, builder.id)[0].requested).toMatchObject(JSON.parse(ask.selection_json));
    h.release(key(overview, builder.id));
    await kit.quiet(groupId);
  }, 180_000);

  it("a mention of a member with no routing role keeps its own turn; one with several roles and none named is refused in the room (F1)", async () => {
    const room = await kit.setup("mentions");
    const { groupId, overview, builder, critic } = room;
    // The Builder's reply names the Critic, who serves no routing role: the
    // Critic's chained turn runs as before, and nothing is asked.
    writeFileSync(join(h.gates, `${key(overview, builder.id)}.replies.json`), JSON.stringify([`@${critic.name} have a look`]));
    kit.fresh(key(overview, builder.id), key(overview, critic.id));
    await kit.say(groupId, overview, `@${builder.name} start here`);
    await kit.launched(key(overview, builder.id));
    h.release(key(overview, builder.id));
    await expect.poll(() => kit.runsOf(overview, critic.id).length, { timeout: 20_000 }).toBe(1);
    expect(kit.runsOf(overview, critic.id)[0].selection_source).not.toBe("lead");
    expect(h.query("SELECT * FROM room_asks WHERE thread_id = ?", overview)).toEqual([]);
    h.release(key(overview, critic.id));
    await kit.quiet(groupId);

    // The Builder now also serves verifier: the Critic's mention of it names
    // no role, so it is refused in the room and the Builder does not run.
    const bound = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "verifier", bots: [builder.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    const before = kit.runsOf(overview, builder.id).length;
    writeFileSync(join(h.gates, `${key(overview, critic.id)}.replies.json`), JSON.stringify([`@${builder.name} check it`]));
    kit.fresh(key(overview, critic.id));
    await kit.say(groupId, overview, `@${critic.name} and now?`);
    await kit.launched(key(overview, critic.id));
    h.release(key(overview, critic.id));
    await kit.quiet(groupId);
    const lines = await kit.toolLines(overview);
    expect(lines.some((line) => line.includes(`mention of ${builder.name} was not followed`) && line.includes("serves several routing roles") && line.includes("coordinate_bots"))).toBe(true);
    expect(kit.runsOf(overview, builder.id)).toHaveLength(before);
    expect(h.query("SELECT * FROM room_asks WHERE thread_id = ?", overview)).toEqual([]);
    const unbound = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "verifier", bots: [] }] });
    expect(unbound.status, JSON.stringify(unbound.body)).toBe(200);
  }, 180_000);

  it("an ask in one thread starts without waiting for work in another thread of the room", async () => {
    const room = await kit.setup("four");
    const { groupId, task, overview, lead, builder, critic } = room;
    kit.fresh(key(overview, critic.id));
    await kit.say(groupId, overview, "A long job in the overview.");
    await expect.poll(() => kit.runsOf(overview, critic.id).map((run) => run.status), { timeout: 20_000 }).toEqual(["running"]);

    await kit.leadTurn(room);
    expect((await h.proxyCall(key(task, lead.id), "coordinate_bots", { bot_ids: [builder.id], message: "Build it now." })).isError).toBe(false);
    kit.fresh(key(task, builder.id));
    h.release(key(task, lead.id));
    await expect.poll(() => kit.runsOf(task, builder.id).map((run) => run.status), { timeout: 20_000 }).toEqual(["running"]);
    expect(kit.runsOf(overview, critic.id).map((run) => run.status)).toEqual(["running"]);
    h.release(key(task, builder.id));
    h.release(key(overview, critic.id));
    await kit.quiet(groupId);
  }, 120_000);

  it("a routing refusal sends nothing; routing fields outside a task thread are refused", async () => {
    const room = await kit.setup("five");
    const { groupId, task, overview, lead, builder, critic } = room;
    await kit.leadTurn(room);
    const refused = await h.proxyCall(key(task, lead.id), "coordinate_bots", { bot_ids: [critic.id], message: "Review it." });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(`${critic.name} serves no routing role, so Hattera cannot route the ask`);
    const badPick = await h.proxyCall(key(task, lead.id), "coordinate_bots", { bot_ids: [builder.id], message: "Build it.", selection: { id: "zzzzz" } });
    expect(badPick.isError).toBe(true);
    expect(h.query("SELECT * FROM room_asks WHERE thread_id = ?", task)).toEqual([]);
    h.release(key(task, lead.id));
    await kit.quiet(groupId);
    expect(kit.runsOf(task, critic.id)).toEqual([]);
    expect(kit.runsOf(task, builder.id)).toEqual([]);

    // In the overview thread (F1) a teammate with no routing role keeps the
    // plain path, so a difficulty for it alone is refused; a teammate that serves
    // a routing role is routed there too.
    kit.fresh(key(overview, lead.id), key(overview, builder.id));
    await kit.say(groupId, overview, `@${lead.name} plan`);
    await kit.launched(key(overview, lead.id));
    const outside = await h.proxyCall(key(overview, lead.id), "coordinate_bots", { bot_ids: [critic.id], message: "Review it.", difficulty: "hard" });
    expect(outside).toEqual({ isError: true, text: expect.stringContaining(ROUTING_OUTSIDE_ASK) });
    const routed = await h.proxyCall(key(overview, lead.id), "coordinate_bots", { bot_ids: [builder.id], message: "Build it." });
    expect(routed.isError, routed.text).toBe(false);
    const [ask] = h.query("SELECT * FROM room_asks WHERE thread_id = ?", overview);
    expect(ask).toMatchObject({ bot_id: builder.id, asked_by: lead.id, group_id: groupId });
    expect(h.query("SELECT role_id FROM route_decisions WHERE id = ?", ask.route_decision_id)).toEqual([{ role_id: "builder" }]);
    h.release(key(overview, lead.id));
    await kit.launched(key(overview, builder.id));
    h.release(key(overview, builder.id));
    await kit.quiet(groupId);
    // The builder's turn ran on the ask's frozen selection.
    const [run] = kit.runsOf(overview, builder.id);
    expect(run).toMatchObject({ selection_source: "lead", route_decision_id: ask.route_decision_id });
    expect(run.requested).toMatchObject(JSON.parse(ask.selection_json));
  }, 120_000);
});

posixOnly("an asked bot that stays busy (1b-04, P2-12)", () => {
  let h: SpineHarness;
  const kit = roomKit(() => h);

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-room-asks-cap-",
      seededInstances: 1,
      threads: { maxConcurrentPerBot: 1 },
      features: { taskThreads: true },
      gateByBot: true,
      instances: () => ({}),
      env: { OMB_GOAL_WAIT_MAX_MS: "1500" },
    });
    h.release("peer");
  }, 60_000);

  afterAll(async () => {
    await h?.stop();
  });

  it("waits in the capacity queue past the room's old wait, then runs when the bot frees its slot (P2-12)", async () => {
    const room = await kit.setup("cap");
    const { groupId, task, lead, builder } = room;
    // The Builder's one slot is taken by its own chat, held open.
    kit.fresh(key(builder.threadId, builder.id));
    expect((await h.api("POST", `/api/bots/${builder.id}/messages`, { text: "Hold on.", threadId: builder.threadId })).status).toBe(202);
    await kit.launched(key(builder.threadId, builder.id));

    await kit.leadTurn(room);
    kit.fresh(key(task, builder.id));
    expect((await h.proxyCall(key(task, lead.id), "coordinate_bots", { bot_ids: [builder.id], message: "Build it when free." })).isError).toBe(false);
    h.release(key(task, lead.id));
    // The ask waits in the capacity queue for the Builder.
    await expect.poll(() => h.query("SELECT entry_kind, target_kind, target_id FROM run_queue"), { timeout: 20_000 })
      .toEqual([{ entry_kind: "room_ask", target_kind: "bot", target_id: builder.id }]);
    // Twice the room's old wait (shrunk to 1.5 s here, 30 minutes by
    // default) passes: the ask is still waiting, not given up.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect((await kit.toolLines(task)).some((line) => line.includes("capacity_wait_expired"))).toBe(false);
    expect(kit.runsOf(task, builder.id)).toEqual([]);
    expect(h.query("SELECT entry_kind FROM run_queue")).toEqual([{ entry_kind: "room_ask" }]);

    // The Builder's own chat ends: its freed slot goes to the ask, which runs.
    h.release(key(builder.threadId, builder.id));
    await kit.launched(key(task, builder.id));
    h.release(key(task, builder.id));
    await kit.quiet(groupId);
    expect(kit.runsOf(task, builder.id)).toHaveLength(1);
    expect(h.query("SELECT * FROM room_ask_runs")).toHaveLength(1);
    expect(h.query("SELECT * FROM run_queue")).toEqual([]);
    expect((await kit.toolLines(task)).some((line) => line.includes("capacity_wait_expired"))).toBe(false);
  }, 120_000);
});
