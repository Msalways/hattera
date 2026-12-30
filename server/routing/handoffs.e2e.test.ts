// F1 acceptance, end to end: with the routing spine on, a hand-off to a
// teammate that serves a routing role is routed, whichever tool sends it,
// from the owner's one-to-one thread with the lead. (A room's hand-offs are
// covered in room-asks.e2e.test.ts.) The real harness with the gated fake
// Claude: turns are held until the test writes their gate, keyed by thread.
//
// The Lead is bound to the lead role and the Builder to the builder role;
// the Helper serves no role. Runs and decisions are read from hattera.db.
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { externalRoutedRefusal } from "./handoffs.ts";
import { candidateId } from "./lead-routing.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("routed hand-offs from a one-to-one thread (F1)", () => {
  let h: SpineHarness;
  let lead: { id: string; threadId: string; name: string };
  let builder: { id: string; threadId: string; name: string };
  let helper: { id: string; threadId: string; name: string };
  let top: { model: string };
  let ownDefault: { model: string };

  const fresh = (key: string) => {
    rmSync(join(h.gates, `${key}.gate`), { force: true });
    rmSync(join(h.gates, `${key}.json`), { force: true });
  };
  const runsOf = (botId: string) => h.query("SELECT * FROM runs WHERE kind = 'delegation' AND bot_id = ? ORDER BY created_at, id", botId)
    .map((row) => ({ ...row, requested: JSON.parse(row.requested_json) }));
  /** The run's turn ended and the lead, woken with its result, is idle again. */
  const settled = async (runId: string) => {
    await expect.poll(() => h.query("SELECT status FROM runs WHERE id = ?", runId)[0]?.status, { timeout: 30_000 })
      .not.toMatch(/^(queued|running)$/);
    await expect.poll(async () => Boolean((await h.botState(lead.id))?.busy), { timeout: 30_000 }).toBe(false);
  };
  const modelOf = (key: string) => {
    const argv = h.dumpOf(key)?.argv;
    return argv ? argv[argv.indexOf("--model") + 1] : undefined;
  };

  beforeAll(async () => {
    h = await startSpineHarness({ prefix: "omb-handoffs-", seededInstances: 1, threads: { maxConcurrentPerBot: 3 }, instances: () => ({}) });
    h.release("peer");
    const entries = await h.usableModels();
    lead = await h.createBot("Lead", "gated", entries[0].model);
    builder = await h.createBot("Builder", "gated", entries[0].model);
    helper = await h.createBot("Helper", "gated", entries[0].model);
    const bound = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "lead", bots: [lead.id] }, { roleId: "builder", bots: [builder.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    // The router's top candidate for the builder, and a chat default for
    // the Builder that differs from it.
    await h.holdLead(lead, "Who builds what?");
    const preview = await h.proxyCall(lead.threadId, "route_preview", { candidates: true, bot_id: builder.id, role: "builder" });
    const topId = /^1 ([0-9a-z]{5}) /m.exec(preview.text)?.[1];
    top = entries.find((entry) => candidateId(entry) === topId)!;
    expect(top, preview.text).toBeTruthy();
    ownDefault = entries.find((entry) => entry.model !== top.model)!;
    expect(ownDefault).toBeTruthy();
    expect((await h.api("PATCH", `/api/bots/${builder.id}`, { modelSelection: { instanceId: "gated", model: ownDefault.model } })).status).toBe(200);
    h.release(lead.threadId);
  }, 90_000);

  afterAll(async () => {
    await h?.stop();
  });

  it("coordinate_bots to a role-bound teammate opens a routed run; the worker runs on the routed model, not its own", async () => {
    await h.holdLead(lead, "Build the export.");
    const sent = await h.proxyCall(lead.threadId, "coordinate_bots", { bot_ids: [builder.id], message: "Build the CSV export." });
    expect(sent.isError, sent.text).toBe(false);
    expect(sent.text).toContain("routed as builder run");
    const [run] = runsOf(builder.id);
    expect(run).toMatchObject({ role_id: "builder", requester_bot_id: lead.id, requester_thread_id: lead.threadId, requested: { instanceId: "gated", model: top.model } });
    expect(h.query("SELECT role_id, chosen_model FROM route_decisions WHERE id = ?", run.route_decision_id)).toEqual([{ role_id: "builder", chosen_model: top.model }]);
    expect(run.assurance_json).not.toBeNull();
    // Nothing went down the plain path for it.
    expect(h.query("SELECT * FROM room_asks")).toEqual([]);
    fresh(run.thread_id);
    h.release(lead.threadId);
    await expect.poll(() => modelOf(run.thread_id), { timeout: 20_000 }).toBe(top.model);
    expect(modelOf(run.thread_id)).not.toBe(ownDefault.model);
    h.release(run.thread_id);
    await settled(run.id);
  }, 90_000);

  it("coordinate_bots with rework=true redoes the last routed run, linked as its previous run", async () => {
    const [first] = runsOf(builder.id);
    await h.holdLead(lead, "Fix the export.");
    const sent = await h.proxyCall(lead.threadId, "coordinate_bots", { bot_ids: [builder.id], message: "Build the CSV export, with quoting fixed.", rework: true });
    expect(sent.isError, sent.text).toBe(false);
    expect(sent.text).toContain("a redo of its last run");
    const redo = runsOf(builder.id).at(-1)!;
    expect(redo.previous_run_id).toBe(first.id);
    fresh(redo.thread_id);
    h.release(lead.threadId);
    await expect.poll(() => modelOf(redo.thread_id), { timeout: 20_000 }).toBeTruthy();
    h.release(redo.thread_id);
    await settled(redo.id);
  }, 90_000);

  it("send_to_bot to a role-bound teammate is routed too", async () => {
    const before = runsOf(builder.id).length;
    await h.holdLead(lead, "Hand the docs on.");
    const sent = await h.proxyCall(lead.threadId, "send_to_bot", { bot_id: builder.id, title: "Docs", message: "Document the CSV export." });
    expect(sent.isError, sent.text).toBe(false);
    expect(sent.text).toContain("as builder run");
    const runs = runsOf(builder.id);
    expect(runs).toHaveLength(before + 1);
    const run = runs.at(-1)!;
    expect(run.route_decision_id).not.toBeNull();
    expect(run.requested).toMatchObject({ instanceId: "gated", model: top.model });
    fresh(run.thread_id);
    h.release(lead.threadId);
    await expect.poll(() => modelOf(run.thread_id), { timeout: 20_000 }).toBe(top.model);
    h.release(run.thread_id);
    await settled(run.id);
  }, 90_000);

  it("delegate_bot and ask_bot from a routine's turn (the direct tool profile) are routed, never sent unrouted", async () => {
    const { routine } = (await h.api("POST", "/api/routines", { name: "Nightly export", prompt: "Hand the export on.", botId: lead.id,
      enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } })).body;
    const { run: routineRun } = (await h.api("POST", `/api/routines/${routine.id}/run`)).body;
    await expect.poll(async () => ((await h.api("GET", "/api/routines")).body.runs as any[]).find((run) => run.id === routineRun.id)?.threadId, { timeout: 15_000 }).toBeTruthy();
    const routineThread = ((await h.api("GET", "/api/routines")).body.runs as any[]).find((run) => run.id === routineRun.id).threadId as string;
    const before = runsOf(builder.id).length;
    const delegated = await h.proxyCall(routineThread, "delegate_bot", { bot_id: builder.id, message: "Export last night's rows." });
    expect(delegated.isError, delegated.text).toBe(false);
    expect(delegated.text).toContain(`Routed to @${builder.name} as builder run`);
    const asked = await h.proxyCall(routineThread, "ask_bot", { bot_id: builder.id, message: "Which rows failed last night?" });
    expect(asked.isError, asked.text).toBe(false);
    expect(asked.text).toContain(`Routed to @${builder.name} as builder run`);
    const runs = runsOf(builder.id).slice(before);
    expect(runs).toHaveLength(2);
    for (const run of runs) expect(run.route_decision_id).not.toBeNull();
    // Nothing reached the Builder's own conversation.
    expect(h.dumpOf(builder.threadId)).toBeUndefined();
    h.release(routineThread);
    for (const run of runs) {
      await expect.poll(() => modelOf(run.thread_id), { timeout: 20_000 }).toBe(top.model);
      h.release(run.thread_id);
    }
    for (const run of runs) await settled(run.id);
  }, 120_000);

  it("an external runtime's delegate_bot or ask_bot to a role-bound teammate is refused, never stranded or sent unrouted", async () => {
    const token = "external-runtime-handoff-token-0123456789abcdef";
    writeFileSync(join(h.home, ".openmausbot", "external-runtimes.json"), JSON.stringify({ [helper.id]: { token, threadId: helper.threadId } }), { mode: 0o600 });
    const before = runsOf(builder.id).length;
    for (const path of ["/api/internal/delegate-bot", "/api/internal/ask-bot"]) {
      const refused = await h.api("POST", path, { fromBotId: helper.id, toBotId: builder.id, message: "Export the rows." }, { authorization: `Bearer ${token}` });
      expect(refused.status, JSON.stringify(refused.body)).toBe(409);
      expect(refused.body.error).toBe(externalRoutedRefusal(builder.name));
    }
    expect(runsOf(builder.id)).toHaveLength(before);
    expect(h.dumpOf(builder.threadId)).toBeUndefined();
    rmSync(join(h.home, ".openmausbot", "external-runtimes.json"), { force: true });
  }, 60_000);

  it("a routing refusal reaches the sender and sends nothing", async () => {
    const before = runsOf(builder.id).length;
    await h.holdLead(lead, "Try a pick.");
    const refused = await h.proxyCall(lead.threadId, "coordinate_bots", { bot_ids: [builder.id], message: "Build it.", selection: { id: "zzzzz" } });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Builder:");
    expect(refused.text).toContain("nothing was sent");
    expect(runsOf(builder.id)).toHaveLength(before);
    h.release(lead.threadId);
  }, 90_000);

  it("goes on with a routed job by its thread: the run that did it is sent again, told what came of it", async () => {
    const last = runsOf(builder.id).at(-1)!;
    await h.holdLead(lead, "One more change to the export.");
    const sent = await h.proxyCall(lead.threadId, "coordinate_bots", { bot_ids: [builder.id], message: "Add a date column.", thread_id: last.thread_id });
    expect(sent.isError, sent.text).toBe(false);
    expect(sent.text).toContain("going on with that job");
    const next = runsOf(builder.id).at(-1)!;
    expect(next.previous_run_id).toBe(last.id);
    fresh(next.thread_id);
    h.release(lead.threadId);
    await expect.poll(() => modelOf(next.thread_id), { timeout: 20_000 }).toBeTruthy();
    // The request is written to the run's thread as the run starts.
    const brief = (await h.messages(next.thread_id)).map((message) => message.text ?? "").join("\n");
    expect(brief).toContain("Handover from the job's earlier thread");
    h.release(next.thread_id);
    await settled(next.id);
  }, 90_000);

  it("a teammate with no routing role runs a job on a model as hard as it was said to be, and in a new thread when that changes", async () => {
    const decisionOf = (threadId: string) => h.query("SELECT d.work_level AS level, d.chosen_model FROM thread_selections s JOIN route_decisions d ON d.id = s.route_decision_id WHERE s.bot_id = ? AND s.thread_id = ?", helper.id, threadId)[0];
    const send = async (args: Record<string, unknown>) => {
      const sent = await h.proxyCall(lead.threadId, "coordinate_bots", { bot_ids: [helper.id], ...args });
      expect(sent.isError, sent.text).toBe(false);
      return JSON.parse(sent.text).receipts[0] as { threadId: string; detail: string };
    };
    await h.holdLead(lead, "Two jobs for the helper.");
    const hard = await send({ message: "Plan the data migration.", difficulty: "hard", difficulty_reason: "no way back" });
    expect(decisionOf(hard.threadId)).toMatchObject({ level: "hard" });
    const normal = await send({ message: "List the open questions." });
    expect(normal.threadId).not.toBe(hard.threadId);
    expect(decisionOf(normal.threadId)).toMatchObject({ level: "normal" });
    // The same job at another level moves; at its own level it stays.
    const same = await send({ message: "Name the owner of each step.", thread_id: hard.threadId, difficulty: "hard" });
    expect(same.threadId).toBe(hard.threadId);
    const moved = await send({ message: "Fix the title.", thread_id: hard.threadId, difficulty: "easy" });
    expect(moved.threadId).not.toBe(hard.threadId);
    expect(moved.detail).toContain("the work is now of another difficulty");
    expect(decisionOf(moved.threadId)).toMatchObject({ level: "easy" });
    const refused = await h.proxyCall(lead.threadId, "coordinate_bots", { bot_ids: [helper.id], message: "Go.", risk: "high", risk_reason: "money" });
    expect(refused.text).toContain("Only difficulty and difficulty_reason apply to this job");
    for (const { threadId } of [hard, normal, moved]) h.release(threadId);
    h.release(lead.threadId);
    await expect.poll(async () => Boolean((await h.botState(lead.id))?.busy) || Boolean((await h.botState(helper.id))?.busy), { timeout: 40_000, interval: 500 }).toBe(false);
  }, 120_000);

  it("a teammate with no routing role is not handed a run", async () => {
    await h.holdLead(lead, "Ask the helper.");
    const sent = await h.proxyCall(lead.threadId, "coordinate_bots", { bot_ids: [helper.id], message: "What time zone is the export in?" });
    expect(sent.isError, sent.text).toBe(false);
    expect(sent.text).not.toContain("routed as");
    expect(runsOf(helper.id)).toEqual([]);
    const [receipt] = JSON.parse(sent.text).receipts;
    expect(receipt).toMatchObject({ botId: helper.id, outcome: "queued" });
    h.release(lead.threadId);
    h.release(receipt.threadId);
  }, 90_000);
});
