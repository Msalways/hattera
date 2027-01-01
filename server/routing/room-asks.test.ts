// 1b-04 unit tests: the lead's ask in a room task thread. Routing each asked
// bot (top candidate, vendor neutrality, a bot with no role), the append-only
// ask rows with their decision, the run an ask reaches, the round count a
// discussion budget reads, and the dispatch check of a frozen selection.
// Each store test opens hattera.db in its own temporary data folder.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import type { EngineCapability, RolePolicy } from "../../shared/routing.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { candidateId } from "./lead-routing.ts";
import { createModelChangeLedger } from "./model-changes.ts";
import {
  admitLeadAsk, askFailedText, askSelectionProblem, createRoomAsks, leadAskOf, leadAskRefusal, parseAskRouting, routeAsk, type RoomAsks,
} from "./room-asks.ts";
import { createRoomTurns, resolveRoomTurn, type RoomTurns } from "./room-turns.ts";
import { roomAskRulesRun } from "./run-rules.ts";
import { buildRunRules, OWNER_RULES_HEADER } from "../knowledge/envelope.ts";
import { STANDING_RULE } from "../knowledge/predicates.ts";
import { standingRulesShown } from "../knowledge/retrieve.ts";
import { createKnowledgeStore } from "../knowledge/store.ts";
import { createRouteDecisionStore } from "./route-decisions.ts";
import { UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";
import { createRunStore, type RunStore } from "./runs.ts";
import { DOING_ASSURANCE } from "./assurance.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

// Neutral placeholders: routing code and its tests name no real engine.
const entry = (instanceId: string, model: string, overrides: Partial<FixtureEntry> = {}): FixtureEntry => ({
  instanceId, model, variant: "", vendor: null, vendorSource: "engine", tier: "standard",
  status: "in_pool", place: "host", addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null, ...overrides,
});
const pool = (entries: FixtureEntry[]) => poolOf(entries);
const facts = () => ({ effortLevels: ["low", "high"], variants: [] });
const capability = (instanceId: string): EngineCapability => ({
  instanceId, driverKind: "d", vendors: null, needsLogin: "none", state: "ready", reason: null, sessionModelSwitch: null, effortLevels: null, variants: null,
  toolScopeSupport: "native-and-mcp", approvalModes: null, perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {},
});
const entries = [
  entry("engine-a", "mid-a", { vendor: "vendor-a" }), entry("engine-b", "mid-b", { vendor: "vendor-b" }),
  entry("engine-c", "free-c", { vendor: "vendor-c", tier: "economy" }), entry("engine-a", "top-a", { vendor: "vendor-a", tier: "premium" }),
];
const world: RouterWorld = {
  pool: pool(entries), engines: ["engine-a", "engine-b", "engine-c"].map(capability),
  models: (key) => ({ price: key.instanceId === "engine-c" ? { basis: "free", source: "provider-listed" } : { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false }),
  quota: UNKNOWN_HEADROOM, now: 1,
};
const policy = (roleId: string, bots: string[] = []): RolePolicy => ({
  roleId, writerClass: "none", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE, diversity: [], required: {}, bots,
  botsSource: bots.length ? "owner" : "none", source: "seed", updatedAt: 1,
});
const roles = [policy("lead", ["lead"]), policy("builder", ["builder", "second"]), policy("reviewer", ["second"])];
// The lead runs on vendor-a.
const lead = { botId: "lead", selection: { instanceId: "engine-a", model: "top-a" } };
const builder = { id: "builder", name: "Builder" };

describe("routing a lead's ask (1b-04)", () => {
  it("no selection: each asked bot on the router's top candidate for its role, with the decision to record", () => {
    const routed = routeAsk([builder], null, world, roles, lead, facts);
    expect(routed).toMatchObject({ ok: true, value: [{ botId: "builder", source: "router_top", selection: { instanceId: "engine-a", model: "mid-a" } }] });
    expect(routed.ok && routed.value[0]!.decision).toMatchObject({ roleId: "builder", chosenBy: "router-top", requestedBy: { kind: "lead", botId: "lead" } });
  });

  it("asked at the level the lead says; a pick other than the first candidate needs a reason", () => {
    expect(routeAsk([builder], { difficulty: "hard", difficultyReason: "it spans three parts" }, world, roles, lead, facts))
      .toMatchObject({ ok: true, value: [{ selection: { model: "top-a" }, decision: { level: "hard", profile: { levelReason: "it spans three parts" } } }] });
    const other = { id: candidateId({ instanceId: "engine-b", model: "mid-b", variant: "" }) };
    // Nothing judges a room's turn, so it is normal at least anyway; the open
    // points it settles are kept with the decision.
    const open = [{ open: "Which one?", decided: "The first." }];
    expect(routeAsk([builder], { difficulty: "easy", difficultyReason: "small" }, world, roles, lead, facts, open))
      .toMatchObject({ ok: true, value: [{ decision: { level: "normal", profile: { level: "easy", openPoints: 1 } } }] });
    const refused = routeAsk([builder], { selection: other }, world, roles, lead, facts);
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("needs a reason") });
    expect(!refused.ok && refused.error).toMatch(/^Asking Builder: /);
    expect(!refused.ok && refused.error).not.toContain("vendor-");
    expect(routeAsk([builder], { selection: other, reason: "it knows this code" }, world, roles, lead, facts))
      .toMatchObject({ ok: true, value: [{ source: "lead", selection: { instanceId: "engine-b", model: "mid-b" } }] });
  });

  it("bots asked together are shared over the accounts of the level", () => {
    const routed = routeAsk([builder, { id: "builder", name: "Builder again" }], null, world, roles, lead, facts);
    expect(routed.ok && routed.value.map((ask) => ask.selection.instanceId)).toEqual(["engine-a", "engine-b"]);
  });

  it("a pick above the work's level is refused, reason or not: an ask is never the redo of work that failed a check", () => {
    const top = { id: candidateId({ instanceId: "engine-a", model: "top-a", variant: "" }) };
    const refused = routeAsk([builder], { selection: top, reason: "a hard question" }, world, roles, lead, facts);
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("above this work's level") });
    expect(!refused.ok && refused.error).toMatch(/^Asking Builder: /);
  });

  it("refuses the whole ask at the first bot that cannot be routed: no routing role, without a selection", () => {
    const loner = { id: "loner", name: "Loner" };
    expect(routeAsk([builder, loner], null, world, roles, lead, facts))
      .toEqual({ ok: false, error: "Loner serves no routing role, so Hattera cannot route the ask: pass a selection, or ask the owner to bind Loner to a role." });
    // The lead role is not a routing role (F1).
    expect(routeAsk([{ id: "lead", name: "Lead" }], null, world, roles, lead, facts)).toMatchObject({ ok: false, error: expect.stringContaining("Lead serves no routing role") });
    // An explicit in-pool pick routes a bot with no role. Slice 2: each
    // routed ask carries its risk, normal when the lead set none.
    expect(routeAsk([loner], { selection: { instanceId: "engine-c", model: "free-c" } }, world, [...roles, policy("general")], lead, facts))
      .toMatchObject({ ok: false, error: expect.stringContaining("nothing will judge this") });
    expect(routeAsk([loner], { selection: { instanceId: "engine-b", model: "mid-b" } }, world, [...roles, policy("general")], lead, facts))
      .toMatchObject({ ok: true, value: [{ botId: "loner", source: "lead", selection: { instanceId: "engine-b", model: "mid-b" }, decision: { roleId: "general", level: "normal" }, risk: { risk: "normal" } }] });
  });

  it("a bot that serves several routing roles is refused, naming them, unless the ask names its role (F1)", () => {
    const second = { id: "second", name: "Second" };
    expect(routeAsk([second], null, world, roles, lead, facts))
      .toEqual({ ok: false, error: "Asking Second: Second serves several routing roles (builder, reviewer): give role, the one this hand-off serves. Nothing was sent." });
    const routed = routeAsk([second], { role: "reviewer" }, world, roles, lead, facts);
    expect(routed).toMatchObject({ ok: true, value: [{ botId: "second", source: "router_top" }] });
    expect(routed.ok && routed.value[0]!.decision).toMatchObject({ roleId: "reviewer" });
    expect(routeAsk([builder], { role: "reviewer" }, world, roles, lead, facts)).toMatchObject({ ok: false, error: expect.stringContaining("Builder does not serve role reviewer") });
    expect(parseAskRouting({ role: " reviewer " })).toEqual({ ok: true, value: { role: "reviewer" } });
  });

  it("outside a task thread (F1): anyone asks, only the bots with a routing role are routed, and no discussion is opened or checked", async () => {
    let worldReads = 0;
    const input = { threadId: "overview", leadBots: null, routing: null, roles, requester: lead, facts, senderId: "builder",
      world: async () => { worldReads += 1; return world; },
      discussion: { refusal: () => { throw new Error("no budget outside a task thread"); }, accepted: () => { throw new Error("no discussion outside a task thread"); } } };
    const loner = { id: "loner", name: "Loner" };
    expect(await admitLeadAsk({ ...input, bots: [loner, builder] })).toMatchObject({ ok: true, value: [{ botId: "builder", source: "router_top" }] });
    expect(worldReads).toBe(1);
    // Nobody with a routing role: nothing to route, and the world is not read.
    expect(await admitLeadAsk({ ...input, bots: [loner, { id: "lead", name: "Lead" }] })).toEqual({ ok: true, value: [] });
    expect(worldReads).toBe(1);
    // A routing refusal still refuses the whole call.
    expect(await admitLeadAsk({ ...input, bots: [builder], routing: { selection: { id: "zzzzz" } } })).toMatchObject({ ok: false, status: 409 });
  });

  it("only the lead asks in a thread that is not an overview", () => {
    expect(leadAskRefusal("lead", ["lead"])).toBeNull();
    expect(leadAskRefusal("builder", ["lead"])).toMatch(/^Only the room's lead asks teammates/);
    expect(leadAskRefusal("builder", [])).toMatch(/^Only the room's lead asks teammates/);
  });

  it("admits an ask from the lead with every bot routed; refuses anyone else before reading the router's world", async () => {
    let worldReads = 0;
    let accepted = 0;
    const input = { threadId: "thread-t", leadBots: ["lead"], bots: [builder], routing: null, roles, requester: lead, facts,
      world: async () => { worldReads += 1; return world; }, discussion: { refusal: () => null, accepted: () => { accepted += 1; } } };
    expect(await admitLeadAsk({ ...input, senderId: "builder" })).toEqual({ ok: false, status: 403, error: expect.stringMatching(/^Only the room's lead asks teammates/) });
    expect(worldReads).toBe(0);
    expect(await admitLeadAsk({ ...input, senderId: "lead" })).toMatchObject({ ok: true, value: [{ botId: "builder", source: "router_top" }] });
    expect(accepted).toBe(1);
    expect(await admitLeadAsk({ ...input, senderId: "lead", routing: { selection: { id: "zzzzz" } } })).toMatchObject({ ok: false, status: 409 });
    // A routing refusal opens no discussion.
    expect(accepted).toBe(1);
  });

  it("refuses an ask past the discussion budget before routing it (1b-05)", async () => {
    let worldReads = 0;
    const input = { threadId: "thread-t", leadBots: ["lead"], bots: [builder], routing: null, roles, requester: lead, facts, senderId: "lead",
      world: async () => { worldReads += 1; return world; },
      discussion: { refusal: () => "Discussion budget spent: decide with close_discussion, or ask the owner.", accepted: () => { throw new Error("not accepted"); } } };
    expect(await admitLeadAsk(input)).toEqual({ ok: false, status: 409, error: "Discussion budget spent: decide with close_discussion, or ask the owner." });
    expect(worldReads).toBe(0);
  });

  it("reads the routing fields of the internal body", () => {
    expect(parseAskRouting({})).toEqual({ ok: true, value: null });
    expect(parseAskRouting({ difficulty: "easy", difficultyReason: "one rename", tier: "economy", reason: "small", selection: { id: "k3f9a" } })).toEqual({ ok: true, value: { difficulty: "easy", difficultyReason: "one rename", reason: "small", selection: { id: "k3f9a" } } });
    expect(parseAskRouting({ selection: { instanceId: "i", model: "m", variant: "v" } })).toEqual({ ok: true, value: { selection: { instanceId: "i", model: "m", variant: "v" } } });
    expect(parseAskRouting({ selection: { model: "m" } })).toMatchObject({ ok: false });
    expect(parseAskRouting({ selection: "k3f9a" })).toMatchObject({ ok: false });
    expect(parseAskRouting({ reason: "x".repeat(501) })).toMatchObject({ ok: false });
  });

  it("reads a fix mark (0084): related_run with fixes_related, and refuses either one alone", () => {
    expect(parseAskRouting({ relatedRun: " run-7 ", fixesRelated: true })).toEqual({ ok: true, value: { fixesRunId: "run-7" } });
    expect(parseAskRouting({ fixesRelated: true })).toMatchObject({ ok: false, error: expect.stringContaining("name that run in related_run") });
    expect(parseAskRouting({ relatedRun: "run-7" })).toMatchObject({ ok: false, error: expect.stringContaining("add fixes_related: true") });
    expect(parseAskRouting({ relatedRun: "run-7", fixesRelated: "yes" })).toMatchObject({ ok: false, error: "fixes_related is true or false" });
    expect(parseAskRouting({ fixesRelated: false })).toEqual({ ok: true, value: null });
  });
});

describe("the frozen selection at dispatch (1b-04)", () => {
  const selection = { instanceId: "engine-b", model: "mid-b" };
  const label = `id ${candidateId({ ...selection, variant: "" })}`;

  it("is usable while in the pool and available; otherwise names why, by candidate id", () => {
    expect(askSelectionProblem(selection, pool(entries))).toBeNull();
    expect(askSelectionProblem(selection, pool(entries.map((e) => e.model === "mid-b" ? { ...e, status: "removed_by_owner" } : e))))
      .toBe(`${label} cannot answer: the owner removed it from the model pool`);
    expect(askSelectionProblem(selection, pool(entries.map((e) => e.model === "mid-b" ? { ...e, available: false, unavailableReason: "signed out" } : e))))
      .toBe(`${label} cannot answer: it cannot run now`);
    expect(askSelectionProblem(selection, pool(entries.filter((e) => e.model !== "mid-b")))).toBe(`${label} cannot answer: it is not in the model pool`);
  });

  it("says the bot's own model was not used", () => {
    expect(askFailedText("Builder", `${label} was removed from the pool by the owner`))
      .toBe(`The lead's ask for Builder failed: ${label} was removed from the pool by the owner. Builder's own model was not used instead; ask again.`);
  });
});

describe("the ask store (1b-04)", () => {
  function open(): { hdb: Hdb; asks: RoomAsks; turns: RoomTurns; runs: RunStore; now: { at: number } } {
    const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-room-asks-")), appVersion: "9.9.9" });
    opened.push(hdb);
    const now = { at: 1_000 };
    const runs = createRunStore(hdb);
    const asks = createRoomAsks(hdb.db, createRouteDecisionStore(hdb), () => now.at);
    const turns = createRoomTurns({ db: hdb.db, runs, ledger: createModelChangeLedger(hdb), askStarted: (nodeId, runId) => asks.noteStarted(nodeId, runId) });
    return { hdb, asks, turns, runs, now };
  }
  const routed = () => {
    const result = routeAsk([builder], null, world, roles, lead, facts);
    if (!result.ok) throw new Error(result.error);
    return result.value[0]!;
  };
  const ask = (nodeId: string, askId: string, threadId = "thread-t") => ({
    nodeId, askId, groupId: "room", threadId, botId: "builder", askedBy: "lead", selection: routed().selection, selectionSource: routed().source, reason: null,
  });

  it("records the decision and one row per asked bot; the rows are append-only", () => {
    const { hdb, asks } = open();
    const row = asks.record(ask("node-1", "ask-1"), routed().decision);
    expect(row).toMatchObject({ nodeId: "node-1", askId: "ask-1", threadId: "thread-t", botId: "builder", askedBy: "lead", selectionSource: "router_top",
      selection: { instanceId: "engine-a", model: "mid-a" }, createdAt: 1_000 });
    expect(row.routeDecisionId).toBeTruthy();
    expect(hdb.db.prepare("SELECT chosen_model, role_id FROM route_decisions WHERE id = ?").get(row.routeDecisionId)).toEqual({ chosen_model: "mid-a", role_id: "builder" });
    expect(asks.get("node-1")).toEqual(row);
    expect(asks.get("node-none")).toBeNull();
    expect(() => hdb.db.prepare("UPDATE room_asks SET reason = 'later' WHERE node_id = 'node-1'").run()).toThrow(/room_asks is append-only/);
    expect(() => hdb.db.prepare("DELETE FROM room_asks").run()).toThrow(/room_asks is append-only/);
    // A pick outside any role records no decision.
    expect(asks.record({ ...ask("node-2", "ask-2"), selectionSource: "lead" }, null).routeDecisionId).toBeNull();
  });

  it("keeps an ask's fix mark (0084) on its row and on the run its turn starts, even on the owner's override", () => {
    const { asks, turns, runs } = open();
    const row = asks.record({ ...ask("node-fix", "ask-fix"), fixesRunId: "run-delivered" }, null);
    expect(row.fixesRunId).toBe("run-delivered");
    expect(asks.record(ask("node-plain", "ask-plain"), null).fixesRunId).toBeNull();
    const plan = resolveRoomTurn({ override: { instanceId: "engine-a", model: "mid-a" }, leadAsk: leadAskOf(row), fallback: { kind: "bot_default", selection: { instanceId: "engine-a", model: "mid-a" } } });
    expect(plan).toMatchObject({ source: "owner_override", fixesRunId: "run-delivered" });
    const run = turns.start("thread-t", "builder", plan)!;
    expect(runs.get(run.id)!.fixesRunId).toBe("run-delivered");
  });

  it("a failed row write records no decision either", () => {
    const { hdb, asks } = open();
    asks.record(ask("node-1", "ask-1"), routed().decision);
    expect(() => asks.record(ask("node-1", "ask-again"), routed().decision)).toThrow();
    expect(hdb.db.prepare("SELECT COUNT(*) AS n FROM route_decisions").get()).toEqual({ n: 1 });
  });

  it("an asked turn's run notes the ask, even on the owner's override; rounds count asks that reached a run, once each", () => {
    const { asks, turns, runs, now } = open();
    asks.record(ask("node-1", "ask-1"), null);
    asks.record({ ...ask("node-2", "ask-1"), botId: "second" }, null);
    asks.record(ask("node-3", "ask-2"), null);
    asks.record(ask("node-4", "ask-3", "thread-other"), null);
    expect(asks.roundsRun("thread-t", 0)).toBe(0);

    // Both bots of ask-1 run: one round. The second runs on the owner's override.
    const first = turns.start("thread-t", "builder", turns.plan("thread-t", "builder", { kind: "bot_default", selection: { instanceId: "engine-a", model: "mid-a" } }, leadAskOf(asks.get("node-1")!)));
    expect(first).toMatchObject({ selectionSource: "lead", requested: { instanceId: "engine-a", model: "mid-a" } });
    turns.setOverride("thread-t", "second", { instanceId: "engine-c", model: "free-c" }, "owner");
    const second = turns.start("thread-t", "second", turns.plan("thread-t", "second", { kind: "bot_default", selection: { instanceId: "engine-a", model: "mid-a" } }, leadAskOf(asks.get("node-2")!)));
    expect(second).toMatchObject({ selectionSource: "owner_override", requested: { instanceId: "engine-c", model: "free-c" } });
    expect(asks.roundsRun("thread-t", 0)).toBe(1);
    // ask-2 never reached a run; the other thread's ask is its own.
    turns.start("thread-other", "builder", turns.plan("thread-other", "builder", { kind: "bot_default", selection: { instanceId: "engine-a", model: "mid-a" } }, leadAskOf(asks.get("node-4")!)));
    expect(asks.roundsRun("thread-t", 0)).toBe(1);
    expect(asks.roundsRun("thread-other", 0)).toBe(1);
    // Asks made before `since` are another discussion's.
    expect(asks.roundsRun("thread-t", 1_001)).toBe(0);
    now.at = 2_000;
    asks.record(ask("node-5", "ask-4"), null);
    turns.start("thread-t", "builder", turns.plan("thread-t", "builder", { kind: "bot_default", selection: { instanceId: "engine-a", model: "mid-a" } }, leadAskOf(asks.get("node-5")!)));
    expect(asks.roundsRun("thread-t", 1_001)).toBe(1);
    expect(asks.roundsRun("thread-t", 0)).toBe(2);
    expect(runs.list({ kind: "room_turn" })).toHaveLength(4);
  });

  it("a routed ask's run reads the owner's standing rules for all work as itself, in the ask's routed role, with a receipt (F2c)", () => {
    const { hdb, asks, turns, runs } = open();
    const store = createKnowledgeStore(hdb.db);
    const owner = store.addEntity({ kind: "principal", name: "owner", scope: "personal:owner" }, "system:test");
    const project = store.addEntity({ kind: "project", name: "Harbor", scope: "project:harbor" }, "system:test");
    const add = (subject: number, text: string, scope: string) => store.addFact({ subjectEntityId: subject, predicate: STANDING_RULE, object: { literal: text }, statement: text, scope,
      audience: ["owner"], status: "active", confidence: 0.95, trust: "owner" }, [], "owner");
    const rule = add(owner, "From now on, never force push to a shared branch.", "work_prefs:owner");
    add(project, "Harbor commit subjects start with the ticket key.", "project:harbor");
    const row = asks.record(ask("node-1", "ask-1"), routed().decision);
    const run = turns.start("thread-t", "builder", turns.plan("thread-t", "builder", { kind: "bot_default", selection: { instanceId: "engine-a", model: "mid-a" } }, leadAskOf(row)))!;
    const stores = { runs, roomAsks: asks, routeDecisions: createRouteDecisionStore(hdb) };
    const reader = roomAskRulesRun(stores, { runId: run.id, askNodeId: "node-1", botId: "builder", audience: ["owner"], asOf: Date.now() + 1_000 });
    // A room run has no project: the owner's rules for all work only, read in the role the ask was routed for.
    expect(reader).toMatchObject({ kind: "run", id: run.id, role: "builder", botId: "builder" });
    expect(reader.project).toBeUndefined();
    const rules = buildRunRules(hdb.db, reader, false);
    expect(rules.text).toBe(`${OWNER_RULES_HEADER}\n- From now on, never force push to a shared branch.`);
    expect(rules.rules).toEqual([`f:${rule}`]);
    expect(standingRulesShown(hdb.db, reader).map((shown) => shown.factId)).toEqual([rule]);
    // A peer in the room: nothing.
    expect(buildRunRules(hdb.db, { ...reader, audience: ["owner", "peer:pat"] }, false).text).toBe("");
    // An ask the router did not decide (a pick outside any role) reads as a worker.
    const plain = asks.record({ ...ask("node-2", "ask-2"), selectionSource: "lead" }, null);
    const other = turns.start("thread-t", "builder", turns.plan("thread-t", "builder", { kind: "bot_default", selection: { instanceId: "engine-a", model: "mid-a" } }, leadAskOf(plain)))!;
    expect(roomAskRulesRun(stores, { runId: other.id, askNodeId: "node-2", botId: "builder", audience: ["owner"], asOf: 1 }).role).toBe("worker");
  });

  it("a run whose ask cannot be noted is not created", () => {
    const { asks, turns, runs } = open();
    // No row for node-x: the note's foreign key fails, and so does the run.
    expect(() => turns.start("thread-t", "builder", resolveRoomTurn({ override: null, leadAsk: { selection: { instanceId: "engine-b", model: "mid-b" }, askNodeId: "node-x" },
      fallback: { kind: "bot_default", selection: { instanceId: "engine-a", model: "mid-a" } } }))).toThrow();
    expect(runs.list({ kind: "room_turn" })).toEqual([]);
    expect(asks.roundsRun("thread-t", 0)).toBe(0);
  });
});

describe("the room turn's order with an ask (1b-04)", () => {
  it("keeps the ask's node on every plan, the owner's override still first", () => {
    const leadAsk = { selection: { instanceId: "engine-b", model: "mid-b" }, routeDecisionId: "d-1", askNodeId: "node-1" };
    expect(resolveRoomTurn({ override: { instanceId: "engine-c", model: "free-c" }, leadAsk, fallback: { kind: "bot_default", selection: { instanceId: "engine-a", model: "mid-a" } } }))
      .toEqual({ selection: { instanceId: "engine-c", model: "free-c" }, source: "owner_override", askNodeId: "node-1" });
    expect(resolveRoomTurn({ override: null, leadAsk, fallback: { kind: "bot_default", selection: { instanceId: "engine-a", model: "mid-a" } } }))
      .toEqual({ selection: { instanceId: "engine-b", model: "mid-b" }, source: "lead", routeDecisionId: "d-1", askNodeId: "node-1" });
  });
});
