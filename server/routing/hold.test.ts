// Work that only a usage limit keeps from starting, or from going on, is
// kept until the limit ends, and started then without its lead. Through the
// delegate route and the capacity queue on a real hattera.db: no engine,
// server or keychain. Neutral names only (scripts/check-model-literals.mjs).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { UNKNOWN_AUTH, type EngineCapability } from "../../shared/routing.ts";
import { callTool } from "../drivers/agents-call.ts";
import type { BotRecord } from "../store.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { createDelegateInternal, queuedRunCandidates, settleUnservable } from "./delegate-internal.ts";
import { HOLD_MAX_MS } from "./hold.ts";
import type { RouterWorld } from "./router.ts";
import { noteTurnError, settleDelegatedRun, type RoutingSpine } from "./spine.ts";

afterEach(() => stopRoutingSpine());

const HOUR = 60 * 60_000;
const entry = (instanceId: string, tier: string): FixtureEntry => ({
  instanceId, model: "model-x", variant: "", vendor: instanceId, vendorSource: "engine", tier, status: "in_pool", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null,
});
const engine = (instanceId: string): EngineCapability => ({ instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
  effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {} });
const ACCOUNTS = ["acct-a", "acct-b"];

/** Two accounts of two providers, both able to do the work, and two bots
 * that serve the builder role. */
function setUp() {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-hold-")), appVersion: "9.9.9" });
  spine.roles.patchRoles([{ roleId: "builder", bots: ["worker", "other"] }], { botExists: () => true });
  const roles = () => spine.roles.list({ chiefBotIds: [] });
  const world = (): RouterWorld => ({
    pool: poolOf(ACCOUNTS.map((account) => entry(account, "standard"))), engines: ACCOUNTS.map(engine), quota: spine.headroom, now: Date.now(),
    models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }),
  });
  let threads = 0;
  const access = { bot: (id: string) => ({ id, name: id }), refusal: () => () => null };
  const internal = createDelegateInternal({
    spine: () => spine, world: async () => world(), roles, owner: () => ({}), threadSenders: () => [], leadSelection: () => undefined, runApprovalMode: () => undefined,
    roomThreads: { records: () => null, roomOfThread: () => null }, leadBots: () => ["lead"], maxDepth: 2, maxThreadsOpened: 50, bot: access.bot, handoffRefusal: () => null, freeSlots: () => 9,
    engineFacts: () => ({ effortLevels: null, variants: [] }), live: () => true, canSubmit: () => true, origin: () => null, approvalRequired: () => false, queueChanged: () => undefined,
    openHandoff: (_caller: unknown, _from: unknown, _thread: string, _owner: unknown, target: BotRecord, options: { onThreadCreated(task: { threadId: string }): void }) => {
      const task = { threadId: `worker-thread-${++threads}` };
      options.onThreadCreated(task);
      return { status: 201, body: { delegationId: `d-${threads}`, threadId: task.threadId, botName: target.name } };
    },
    openQueuedHandoff: (_lead: unknown, _thread: string, _owner: unknown, _target: unknown, options: { onThreadCreated(task: { threadId: string }): void }) => {
      options.onThreadCreated({ threadId: `worker-thread-${++threads}` });
      return { ok: true, handoffId: `h-${threads}` };
    },
  } as never);
  const delegate = async (body: Record<string, unknown> = {}) => (await internal("POST", "/api/internal/delegate", async () => ({ title: "T", brief: { goal: "g", doneCheck: "d" }, role: "builder", ...body }),
    { threadId: "lead-thread", depth: 0, openedThreads: 0 } as never, { id: "lead", name: "Lead" } as BotRecord))!;
  /** The account's engine says it is at its limit until then. */
  const limit = (instanceId: string, resetsIn: number | null) => spine.quota.recordLimitError(instanceId, { message: "You've hit your usage limit.", resetsAt: resetsIn === null ? null : Date.now() + resetsIn });
  /** So much later, as the ledger sees it: it reads the real time, so every
   * reset it keeps comes that much nearer. */
  const later = (ms: number) => void spine.hdb.db.prepare("UPDATE quota_state SET limited_until = limited_until - ? WHERE limited_until IS NOT NULL").run(ms);
  /** One look at the line with every bot free, as the runtime's drain. */
  const drain = () => {
    const plan = spine.queue.plan({ candidates: (found) => queuedRunCandidates(spine, found, roles(), access), free: () => 5, runsToday: () => 0 });
    settleUnservable(spine, plan.unservable);
    return plan.start.map(({ entry: found, botId }) => internal.dispatchQueued(found, botId)!.id);
  };
  return { spine, delegate, limit, drain, world, roles, later };
}
const wakes = (spine: RoutingSpine) => (spine.hdb.db.prepare("SELECT payload_json FROM outbox WHERE kind = 'wake_requester'").all() as { payload_json: string }[]).map((row) => row.payload_json).join("\n");

describe("a new job while every model that may do it is at its limit", () => {
  it("is held on the one that is free first, and starts by itself at the reset, once", async () => {
    const at = setUp();
    at.limit("acct-a", 3 * HOUR);
    at.limit("acct-b", 1 * HOUR);
    const reply = await at.delegate();
    expect(reply).toMatchObject({ status: 201, body: { state: "waiting", requested: { instanceId: "acct-b" }, waitingOn: { role: "builder" } } });
    expect(Math.abs(Date.parse(String(reply.body.heldUntil)) - Date.now() - HOUR)).toBeLessThan(60_000);
    const runId = String(reply.body.runId);
    expect(at.drain()).toEqual([]);
    at.later(HOUR / 2);
    expect(at.drain()).toEqual([]);
    at.later(HOUR / 2 + 60_000);
    expect(at.drain()).toEqual([runId]);
    expect(at.spine.runs.get(runId)).toMatchObject({ status: "queued", threadId: "worker-thread-1", requested: { instanceId: "acct-b" } });
    expect(at.drain()).toEqual([]);
  });

  it("on a named teammate, and as the only model there is, it is held the same way", async () => {
    const at = setUp();
    for (const account of ACCOUNTS) at.limit(account, HOUR);
    const reply = await at.delegate({ role: "builder", toBotId: "worker" });
    expect(reply).toMatchObject({ status: 201, body: { state: "waiting", botId: "worker", heldUntil: expect.any(String) } });
    at.later(HOUR + 60_000);
    expect(at.drain()).toEqual([String(reply.body.runId)]);
  });

  it("holds up nobody: work that may run now passes it", async () => {
    const at = setUp();
    for (const account of ACCOUNTS) at.limit(account, HOUR);
    const held = String((await at.delegate()).body.runId);
    const heldOn = at.spine.runs.get(held)!.requested.instanceId;
    const other = ACCOUNTS.find((account) => account !== heldOn)!;
    /** The owner added room there: the limit is lifted before its time. */
    const lift = (account: string) => at.spine.hdb.db.prepare("UPDATE quota_state SET limited = 0, limited_until = NULL WHERE account = ?").run(account);
    lift(other);
    const next = await at.delegate();
    expect(next.body).toMatchObject({ requested: { instanceId: other } });
    expect(next.body).not.toHaveProperty("heldUntil");
    expect(next.body.state).not.toBe("waiting");
    expect(at.drain()).toEqual([]);
    // Each look asks the ledger, so a limit lifted early starts it early.
    lift(heldOn);
    expect(at.drain()).toEqual([held]);
  });

  it("is not held while another model may do it, nor for a limit with no known end or one too far off", async () => {
    const free = setUp();
    free.limit("acct-a", HOUR);
    expect((await free.delegate()).body).toMatchObject({ requested: { instanceId: "acct-b" } });
    stopRoutingSpine();
    for (const [first, second] of [[null, null], [HOLD_MAX_MS + HOUR, null], [HOLD_MAX_MS + HOUR, HOLD_MAX_MS + 2 * HOUR]]) {
      const at = setUp();
      at.limit("acct-a", first!);
      at.limit("acct-b", second!);
      expect(await at.delegate(), String(first)).toMatchObject({ status: 409, body: { error: expect.stringContaining("quota-limited") } });
      expect(at.spine.runs.list({ kind: "delegation" })).toEqual([]);
      stopRoutingSpine();
    }
  });

  it("does not wait for ever: past the longest hold it fails, and its lead hears", async () => {
    const at = setUp();
    for (const account of ACCOUNTS) at.limit(account, HOUR);
    const runId = String((await at.delegate()).body.runId);
    for (const account of ACCOUNTS) at.limit(account, null);
    at.spine.hdb.db.prepare("UPDATE run_queue SET enqueued_at = ?").run(Date.now() - HOLD_MAX_MS - HOUR);
    expect(at.drain()).toEqual([]);
    expect(at.spine.runs.get(runId)).toMatchObject({ status: "failed" });
    expect(wakes(at.spine)).toContain("still at its usage limit");
  });

  it("the lead reads once when it starts, and is told not to look, wait or do it itself", async () => {
    const said = await callTool("delegate", { title: "T", role: "builder", brief: { goal: "g", done_check: "d", decisions: [] } }, { client: {
      apiResponse: async () => ({ ok: true, status: 201, body: { runId: "r1", title: "T", modelId: "m1", state: "waiting", waitingOn: { role: "builder" }, position: 1, heldUntil: "2026-01-01T10:00:00.000Z" } }),
    } } as never);
    expect(said.isError).not.toBe(true);
    expect(said.text).toContain("starts it by itself once the limit ends, at 2026-01-01T10:00:00.000Z");
    expect(said.text).toContain("do not check, wait or delegate it again");
    expect(said.text).not.toContain("slot");
  });
});

describe("a running job whose account hits its limit", () => {
  const stopped = { ok: false, reply: "", failure: "Delegated turn did not finish" };
  async function hit(resetsIn: number, others: (at: ReturnType<typeof setUp>) => void) {
    const at = setUp();
    const { body } = await at.delegate();
    const run = at.spine.runs.get(String(body.runId))!;
    at.spine.delegations.starting(run.threadId!);
    others(at);
    noteTurnError({ instanceId: run.requested.instanceId, threadId: run.threadId!, message: "You've hit your usage limit for this session.", resetsAt: Date.now() + resetsIn });
    expect(settleDelegatedRun(run.threadId!, stopped)?.recovery).toEqual({ kind: "reroute", runId: run.id });
    return { at, run, planned: at.spine.delegations.planReroute(run.id, at.world(), at.roles()) };
  }

  it("is parked in its own thread until the reset when nothing else can take it, and nobody is told it failed", async () => {
    const { at, run, planned } = await hit(2 * HOUR, (world) => world.limit("acct-b", 5 * HOUR));
    expect(planned).toMatchObject({ ok: false, wait: { kind: "wait", runId: run.id } });
    expect(at.spine.runs.get(run.id)).toMatchObject({ status: "waiting", waitKind: "quota", threadId: run.threadId });
    const timer = at.spine.hdb.db.prepare("SELECT due_at FROM timers WHERE kind = 'run_resume' AND ref = ?").get(run.id) as { due_at: number };
    expect(Math.abs(timer.due_at - Date.now() - 2 * HOUR)).toBeLessThan(60_000);
    expect(wakes(at.spine)).toBe("");
  });

  it("moves to another model when one can take it, as before", async () => {
    const { planned } = await hit(2 * HOUR, () => {});
    expect(planned).toMatchObject({ ok: true });
  });

  it("fails as before when its reset is too far off", async () => {
    const { at, run, planned } = await hit(HOLD_MAX_MS + HOUR, (world) => world.limit("acct-b", HOUR));
    expect(planned.ok).toBe(false);
    expect((planned as { wait?: unknown }).wait).toBeUndefined();
    expect(at.spine.runs.get(run.id)).toMatchObject({ status: "failed", failureClass: "no-candidate" });
  });
});
