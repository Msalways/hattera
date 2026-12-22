// F1 acceptance, end to end: with the routing spine on, a hand-off to a
// teammate that serves a routing role is routed, whichever tool sends it,
// from the owner's one-to-one thread with the lead. (A room's hand-offs are
// covered in room-asks.e2e.test.ts.) The real harness with the gated fake
// Claude: turns are held until the test writes their gate, keyed by thread.
//
// The Lead is bound to the lead role and the Builder to the builder role;
// the Helper serves no role. Runs and decisions are read from hattera.db.
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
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
    const entries = ((await h.pool()).entries as any[]).filter((entry) => entry.instanceId === "gated" && entry.status === "in_pool");
    lead = await h.createBot("Lead", "gated", entries[0].model);
    builder = await h.createBot("Builder", "gated", entries[0].model);
    helper = await h.createBot("Helper", "gated", entries[0].model);
    const bound = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "lead", bots: [lead.id] }, { roleId: "builder", bots: [builder.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    // The router's top candidate for the builder, and a chat default for
    // the Builder that differs from it.
    await h.holdLead(lead, "Who builds what?");
    const preview = await h.proxyCall(lead.threadId, "route_preview", { bot_id: builder.id, role: "builder" });
    const topId = /^1 ([0-9a-z]{5}) /m.exec(preview.text)?.[1];
    top = entries.find((entry) => candidateId(entry) === topId);
    expect(top, preview.text).toBeTruthy();
    ownDefault = entries.find((entry) => entry.model !== top.model);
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

  it("a routing refusal reaches the sender and sends nothing", async () => {
    const before = runsOf(builder.id).length;
    await h.holdLead(lead, "Try a tier.");
    const refused = await h.proxyCall(lead.threadId, "coordinate_bots", { bot_ids: [builder.id], message: "Build it.", tier: "no-such-tier" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Builder:");
    expect(refused.text).toContain("nothing was sent");
    expect(runsOf(builder.id)).toHaveLength(before);
    h.release(lead.threadId);
  }, 90_000);

  it("a teammate with no routing role keeps the plain path: no run, no decision", async () => {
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
