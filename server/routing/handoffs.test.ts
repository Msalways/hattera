// F1 unit tests: routed hand-offs. Which routing role a hand-off to a
// teammate serves, the delegate request a hand-off becomes, and, on a real
// routing spine, the run a hand-off outside a room opens: a route decision
// on the role's tier, the worker's thread frozen on the routed model (never
// the teammate's own), the role's assurance frozen for review, and a
// refusal that opens nothing.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { UNKNOWN_AUTH, type EngineCapability, type PoolEntry, type RolePolicy } from "../../shared/routing.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { BotRecord } from "../store.ts";
import { DOING_ASSURANCE } from "./assurance.ts";
import { createDelegateInternal } from "./delegate-internal.ts";
import { HANDOFF_DONE_CHECK, handoffRequest, handoffRoleFor } from "./handoffs.ts";
import { UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";
import { startRoutingSpine, stopRoutingSpine, type RoutingSpine } from "./spine.ts";

afterEach(() => stopRoutingSpine());

const policy = (roleId: string, bots: string[], writerClass: RolePolicy["writerClass"]): RolePolicy => ({
  roleId, defaultTier: "standard", writerClass, version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE,
  allowedTiers: ["economy", "standard", "premium"], highRiskTiers: [], diversity: [], required: {}, bots, botsSource: "owner", source: "seed", updatedAt: 1,
});

describe("the routing role of a hand-off (F1)", () => {
  const roles = [
    policy("lead", ["lead", "both"], "none"), policy("verifier", ["checker", "multi"], "reader"), policy("builder", ["builder", "multi", "both"], "writer"),
    policy("archivist", ["archive"], "none"), policy("designer", ["archive"], "none"),
  ];

  it("is the one role a teammate serves; none, or only the lead role, keeps the plain path", () => {
    expect(handoffRoleFor("builder", roles)?.roleId).toBe("builder");
    expect(handoffRoleFor("checker", roles)?.roleId).toBe("verifier");
    expect(handoffRoleFor("nobody", roles)).toBeNull();
    expect(handoffRoleFor("lead", roles)).toBeNull();
    // The lead role never counts, beside another role either.
    expect(handoffRoleFor("both", roles)?.roleId).toBe("builder");
  });

  it("of several roles, the one that changes code first (builder before verifier), then by role id, whatever the list order", () => {
    expect(handoffRoleFor("multi", roles)?.roleId).toBe("builder");
    expect(handoffRoleFor("multi", [...roles].reverse())?.roleId).toBe("builder");
    expect(handoffRoleFor("archive", roles)?.roleId).toBe("archivist");
    expect(handoffRoleFor("archive", [...roles].reverse())?.roleId).toBe("archivist");
  });

  it("becomes a delegate request: the message as the goal, the role, and the sender's routing fields", () => {
    expect(handoffRequest({ botId: "b", roleId: "builder", title: "  Fix\nthe   export ", message: "Fix the export." })).toEqual({
      toBotId: "b", role: "builder", title: "Fix the export", brief: { goal: "Fix the export.", doneCheck: HANDOFF_DONE_CHECK },
    });
    expect(handoffRequest({ botId: "b", roleId: "builder", title: "x".repeat(120), message: "m",
      routing: { tier: "economy", reason: "small", risk: { risk: "high", reason: "payments" }, selection: { id: "abcde" }, fixesRunId: "run-1" } })).toEqual({
      toBotId: "b", role: "builder", title: "x".repeat(80), brief: { goal: "m", doneCheck: HANDOFF_DONE_CHECK },
      tier: "economy", reason: "small", risk: "high", riskReason: "payments", selection: { id: "abcde" }, relatedRun: "run-1", fixesRelated: true,
    });
  });
});

// ── A hand-off outside a room, on a real routing spine ─────────────────

const entry = (model: string, tier: string): PoolEntry => ({
  instanceId: "acct-a", model, variant: "", vendor: "vendor-a", vendorSource: "engine", tier, tierSource: "owner", tierBasis: "owner", check: false,
  status: "in_pool", place: "host", addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, admittedByRule: null,
  priceChange: null, modelChange: null,
});
const CAPABILITY: EngineCapability = {
  instanceId: "acct-a", driverKind: "acct-a-driver", vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null, effortLevels: null,
  variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true,
  oneShot: null, place: "host", provenance: {},
};
const worldOf = (entries: PoolEntry[]): RouterWorld => ({
  pool: { version: 1, tiers: ["economy", "standard", "premium"], entries }, engines: [CAPABILITY],
  models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }),
  quota: UNKNOWN_HEADROOM, now: 1_800_000_000_000,
});
const SENDER = "lead-bot";
const SENDER_THREAD = "owner-thread";
// The worker's own chat model: an economy entry, which a builder's
// standard-tier hand-off must not run on.
const OWN_MODEL: ModelSelection = { instanceId: "acct-a", model: "a-small" };

function setUp(entries: PoolEntry[]) {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-handoffs-")), appVersion: "9.9.9" });
  spine.roles.patchRoles([{ roleId: "builder", bots: ["worker"] }], { tiers: spine.pool.tiers(), botExists: () => true });
  const opened: Array<{ threadId: string; modelSelection: ModelSelection }> = [];
  let threads = 0;
  const deps = {
    spine: () => spine, world: async () => worldOf(entries), roles: (found: RoutingSpine) => found.roles.list({ chiefBotIds: [SENDER] }), owner: () => ({}), threadSenders: () => [],
    leadSelection: () => undefined, runApprovalMode: () => undefined, roomThreads: { records: () => null, roomOfThread: () => null }, leadBots: () => [SENDER],
    maxDepth: 2, maxThreadsOpened: 50, bot: (id: string) => ({ id, name: id, modelSelection: OWN_MODEL }), handoffRefusal: () => null, freeSlots: () => 9,
    engineFacts: () => ({ effortLevels: null, variants: [] }), live: () => true, canSubmit: () => true, origin: () => null, approvalRequired: () => false,
    openQueuedHandoff: () => ({ ok: false, error: "unused" }), queueChanged: () => undefined,
    openHandoff: (_caller: unknown, _from: unknown, _thread: string, _owner: unknown, target: BotRecord,
      options: { modelSelection: ModelSelection; onThreadCreated(task: { threadId: string }): void; message(task: { threadId: string }): string }) => {
      const task = { threadId: `worker-thread-${++threads}` };
      options.onThreadCreated(task);
      options.message(task);
      opened.push({ threadId: task.threadId, modelSelection: options.modelSelection });
      return { status: 201, body: { delegationId: `d-${threads}`, threadId: task.threadId, botName: target.name } };
    },
  };
  const internal = createDelegateInternal(deps as never);
  const sender = { id: SENDER, name: "Lead" } as BotRecord;
  const handOff = (message: string, routing: Parameters<typeof handoffRequest>[0]["routing"] = null) =>
    internal.handOff({ threadId: SENDER_THREAD, depth: 0, openedThreads: 0 }, sender, handoffRequest({ botId: "worker", roleId: "builder", title: "Hand-off", message, routing }));
  return { spine, opened, handOff };
}

describe("a hand-off outside a room is a routed run (F1)", () => {
  it("opens a delegated run with a route decision on the role's tier, its thread frozen on the routed model, not the teammate's own", async () => {
    const { spine, opened, handOff } = setUp([entry("a-small", "economy"), entry("a-mid", "standard")]);
    const reply = await handOff("Is the export column order stable?");
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    const run = spine.runs.get(String(reply.body.runId))!;
    expect(run).toMatchObject({ kind: "delegation", botId: "worker", roleId: "builder", requested: { instanceId: "acct-a", model: "a-mid" },
      requester: { botId: SENDER, threadId: SENDER_THREAD } });
    expect(run.routeDecisionId).not.toBeNull();
    expect(spine.hdb.db.prepare("SELECT role_id, chosen_model FROM route_decisions WHERE id = ?").get(run.routeDecisionId!))
      .toEqual({ role_id: "builder", chosen_model: "a-mid" });
    // The worker's thread runs on the routed selection.
    expect(opened).toEqual([{ threadId: run.threadId, modelSelection: { instanceId: "acct-a", model: "a-mid" } }]);
    expect(opened[0]!.modelSelection).not.toEqual(OWN_MODEL);
    // Review follows the role's assurance, frozen with the run (0082).
    expect((spine.hdb.db.prepare("SELECT assurance_json FROM runs WHERE id = ?").get(run.id) as { assurance_json: string | null }).assurance_json).not.toBeNull();
    // The brief is the message, with the hand-off's done check.
    expect(run.brief).toEqual({ title: "Hand-off", brief: { goal: "Is the export column order stable?", doneCheck: HANDOFF_DONE_CHECK } });
  });

  it("keeps the sender's tier and risk", async () => {
    const { spine, handOff } = setUp([entry("a-small", "economy"), entry("a-mid", "standard")]);
    const reply = await handOff("Rename the column.", { tier: "economy", risk: { risk: "low", reason: "a rename" } });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    expect(spine.runs.get(String(reply.body.runId))).toMatchObject({ requested: { model: "a-small" }, risk: { level: "low" } });
  });

  it("a routing refusal reaches the sender and opens nothing: never the teammate's own model instead", async () => {
    // Nothing in the pool can serve the builder.
    const { spine, opened, handOff } = setUp([]);
    const reply = await handOff("Build the export.");
    expect(reply.status).toBe(409);
    expect(String(reply.body.error)).not.toBe("");
    expect(opened).toEqual([]);
    expect(spine.runs.list({ kind: "delegation" })).toEqual([]);
  });

  it("needs the routing spine", async () => {
    const internal = createDelegateInternal({ spine: () => null } as never);
    expect(await internal.handOff({ threadId: SENDER_THREAD, depth: 0, openedThreads: 0 }, { id: SENDER } as BotRecord,
      handoffRequest({ botId: "worker", roleId: "builder", title: "t", message: "m" }))).toMatchObject({ status: 409 });
  });
});
