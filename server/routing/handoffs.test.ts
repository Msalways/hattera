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

import { UNKNOWN_AUTH, type EngineCapability, type RolePolicy } from "../../shared/routing.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { BotRecord } from "../store.ts";
import { DOING_ASSURANCE } from "./assurance.ts";
import type { Decision } from "./decisions.ts";
import { createDelegateInternal, HANDOFF_NOT_ROUTABLE } from "./delegate-internal.ts";
import { continuedRun, externalRoutedRefusal, HANDOFF_DONE_CHECK, handoffRequest, handoffRoleFor, liveDuplicateText, mentionNotFollowedText, splitMentionHandoffs, reworkNothingText, reworkTarget, routingRolesOf } from "./handoffs.ts";
import { UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";
import type { RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

afterEach(() => stopRoutingSpine());

const policy = (roleId: string, bots: string[], writerClass: RolePolicy["writerClass"]): RolePolicy => ({
  roleId, writerClass, version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE,
  diversity: [], required: {}, bots, botsSource: "owner", source: "seed", updatedAt: 1,
});

describe("the routing role of a hand-off (F1)", () => {
  const roles = [
    policy("lead", ["lead", "both"], "none"), policy("verifier", ["checker", "multi"], "reader"), policy("builder", ["builder", "multi", "both"], "writer"),
    policy("archivist", ["archive"], "none"), policy("designer", ["archive"], "none"),
  ];

  const bot = (id: string) => ({ id, name: id[0]!.toUpperCase() + id.slice(1) });
  const roleOf = (choice: ReturnType<typeof handoffRoleFor>) => (choice.kind === "routed" ? choice.role.roleId : choice.kind);

  it("is the one role a teammate serves; none, or only the lead role, keeps the plain path", () => {
    expect(roleOf(handoffRoleFor(bot("builder"), roles))).toBe("builder");
    expect(roleOf(handoffRoleFor(bot("checker"), roles))).toBe("verifier");
    expect(handoffRoleFor(bot("nobody"), roles)).toEqual({ kind: "plain" });
    expect(handoffRoleFor(bot("lead"), roles)).toEqual({ kind: "plain" });
    // The lead role never counts, beside another role either.
    expect(roleOf(handoffRoleFor(bot("both"), roles))).toBe("builder");
    expect(routingRolesOf("both", roles).map((role) => role.roleId)).toEqual(["builder"]);
    // A role named for a teammate with no routing role changes nothing.
    expect(handoffRoleFor(bot("nobody"), roles, "builder")).toEqual({ kind: "plain" });
  });

  it("of several roles, refuses unless the sender names one, and never guesses", () => {
    expect(handoffRoleFor(bot("multi"), roles)).toEqual({ kind: "refused",
      error: "Multi serves several routing roles (builder, verifier): give role, the one this hand-off serves. Nothing was sent." });
    expect(roleOf(handoffRoleFor(bot("multi"), roles, "verifier"))).toBe("verifier");
    expect(roleOf(handoffRoleFor(bot("multi"), roles, "builder"))).toBe("builder");
    expect(handoffRoleFor(bot("archive"), roles)).toMatchObject({ kind: "refused", error: expect.stringContaining("(archivist, designer)") });
  });

  it("refuses a role the teammate does not serve, naming the ones it does", () => {
    expect(handoffRoleFor(bot("builder"), roles, "verifier")).toEqual({ kind: "refused", error: "Builder does not serve role verifier; it serves builder. Give one of those as role." });
  });

  it("rework redoes the latest top-level run this sender handed this teammate from this conversation", () => {
    const run = (id: string, createdAt: number, over: Partial<{ botId: string; parentRunId: string | null; requester: { botId: string; threadId: string | null } }> = {}) =>
      ({ id, createdAt, botId: "b", parentRunId: null, requester: { botId: "s", threadId: "t" }, ...over });
    const runs = [run("old", 1), run("new", 3), run("child", 4, { parentRunId: "new" }), run("other-thread", 5, { requester: { botId: "s", threadId: "u" } }),
      run("other-bot", 6, { botId: "c" }), run("other-sender", 7, { requester: { botId: "x", threadId: "t" } })];
    expect(reworkTarget(runs, "s", "t", "b")?.id).toBe("new");
    expect(reworkTarget(runs, "s", "t", "z")).toBeNull();
    expect(reworkNothingText("Builder")).toMatch(/^rework=true redoes the last routed run you handed Builder/);
  });

  it("a repeat of a live hand-off is refused; an ended one is not", () => {
    const run = (id: string, status: string, goal: string) => ({ id, status, brief: { brief: { goal } } });
    expect(liveDuplicateText("Builder", [run("r1", "running", "Build it.")], "Build it.")).toMatch(/^already sent: Builder's run r1/);
    expect(liveDuplicateText("Builder", [run("r1", "succeeded", "Build it.")], "Build it.")).toBeNull();
    expect(liveDuplicateText("Builder", [run("r1", "queued", "Other.")], "Build it.")).toBeNull();
  });

  it("a room reply's mentions: members with a routing role are handed off, the others keep their own turn, in order", () => {
    const mentioned = [bot("nobody"), bot("multi"), bot("lead"), bot("builder")];
    expect(splitMentionHandoffs(mentioned, roles)).toEqual({ routed: [bot("multi"), bot("builder")], plain: [bot("nobody"), bot("lead")] });
    expect(splitMentionHandoffs([bot("nobody")], roles)).toEqual({ routed: [], plain: [bot("nobody")] });
  });

  it("a refused mention says why in the room and points to coordinate_bots with role", () => {
    const refused = handoffRoleFor(bot("multi"), roles);
    expect(refused.kind).toBe("refused");
    expect(mentionNotFollowedText("Lead", ["Multi"], refused.kind === "refused" ? `Asking Multi: ${refused.error}` : "")).toBe(
      "Lead's mention of Multi was not followed: Asking Multi: Multi serves several routing roles (builder, verifier): give role, the one this hand-off serves. Hand it off with coordinate_bots (with role when a teammate serves several).");
  });

  it("goes on from the run whose thread it names, only for the bot that handed that run over", () => {
    const run = { id: "r", botId: "b", parentRunId: null, requester: { botId: "s", threadId: "other-chat" } };
    expect(continuedRun(run, "s", "b")).toBe(run);
    expect(continuedRun(run, "someone", "b")).toBeNull();
    expect(continuedRun(run, "s", "c")).toBeNull();
    // A step of a review chain is Hattera's, not the sender's.
    expect(continuedRun({ ...run, parentRunId: "root" }, "s", "b")).toBeNull();
    expect(continuedRun(null, "s", "b")).toBeNull();
  });

  it("an external runtime's routed hand-off is refused with why and what to do instead", () => {
    expect(externalRoutedRefusal("Builder")).toBe("Nothing was sent. Builder serves a routing role, so Hattera hands it work only as a routed run, and a routed run cannot report back to an external runtime: ask the owner to hand it on from a Hattera conversation, or hand it to a teammate with no routing role.");
  });

  it("becomes a delegate request: the message as the goal, the role, and the sender's routing fields", () => {
    expect(handoffRequest({ botId: "b", roleId: "builder", title: "  Fix\nthe   export ", message: "Fix the export." })).toEqual({
      toBotId: "b", role: "builder", title: "Fix the export", brief: { goal: "Fix the export.", doneCheck: HANDOFF_DONE_CHECK },
    });
    expect(handoffRequest({ botId: "b", roleId: "builder", title: "t", message: "m", previousRun: "run-0" })).toMatchObject({ previousRun: "run-0" });
    expect(handoffRequest({ botId: "b", roleId: "builder", title: "x".repeat(120), message: "m",
      routing: { difficulty: "easy", difficultyReason: "one rename", reason: "small", risk: { risk: "high", reason: "payments" }, selection: { id: "abcde" }, fixesRunId: "run-1" } })).toEqual({
      toBotId: "b", role: "builder", title: "x".repeat(80), brief: { goal: "m", doneCheck: HANDOFF_DONE_CHECK },
      difficulty: "easy", difficultyReason: "one rename", reason: "small", risk: "high", riskReason: "payments", selection: { id: "abcde" }, relatedRun: "run-1", fixesRelated: true,
    });
  });
});

// ── A hand-off outside a room, on a real routing spine ─────────────────

const entry = (model: string, tier: string): FixtureEntry => ({
  instanceId: "acct-a", model, variant: "", vendor: "vendor-a", vendorSource: "engine", tier, 
  status: "in_pool", place: "host", addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, 
  priceChange: null, modelChange: null,
});
const CAPABILITY: EngineCapability = {
  instanceId: "acct-a", driverKind: "acct-a-driver", vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null, effortLevels: null,
  variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true,
  oneShot: null, place: "host", provenance: {},
};
const worldOf = (entries: FixtureEntry[]): RouterWorld => ({
  pool: poolOf(entries), engines: [CAPABILITY],
  models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }),
  quota: UNKNOWN_HEADROOM, now: 1_800_000_000_000,
});
const SENDER = "lead-bot";
const SENDER_THREAD = "owner-thread";
// The worker's own chat model: an economy entry, which a builder's
// standard-tier hand-off must not run on.
const OWN_MODEL: ModelSelection = { instanceId: "acct-a", model: "a-small" };

function setUp(entries: FixtureEntry[], world: () => Promise<RouterWorld> = async () => worldOf(entries)) {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-handoffs-")), appVersion: "9.9.9" });
  spine.roles.patchRoles([{ roleId: "builder", bots: ["worker"] }], { botExists: () => true });
  const opened: Array<{ threadId: string; modelSelection: ModelSelection }> = [];
  const briefs: string[] = [];
  let threads = 0;
  const deps = {
    spine: () => spine, world, roles: (found: RoutingSpine) => found.roles.list({ chiefBotIds: [SENDER] }), owner: () => ({}), threadSenders: () => [],
    leadSelection: () => undefined, runApprovalMode: () => undefined, roomThreads: { records: () => null, roomOfThread: () => null }, leadBots: () => [SENDER],
    maxDepth: 2, maxThreadsOpened: 50, bot: (id: string) => ({ id, name: id, modelSelection: OWN_MODEL }), handoffRefusal: () => null, freeSlots: () => 9,
    engineFacts: () => ({ effortLevels: null, variants: [] }), live: () => true, canSubmit: () => true, origin: () => null, approvalRequired: () => false,
    openQueuedHandoff: () => ({ ok: false, error: "unused" }), queueChanged: () => undefined,
    openHandoff: (_caller: unknown, _from: unknown, _thread: string, _owner: unknown, target: BotRecord,
      options: { modelSelection: ModelSelection; onThreadCreated(task: { threadId: string }): void; message(task: { threadId: string }): string }) => {
      const task = { threadId: `worker-thread-${++threads}` };
      options.onThreadCreated(task);
      briefs.push(options.message(task));
      opened.push({ threadId: task.threadId, modelSelection: options.modelSelection });
      return { status: 201, body: { delegationId: `d-${threads}`, threadId: task.threadId, botName: target.name } };
    },
  };
  const internal = createDelegateInternal(deps as never);
  const sender = { id: SENDER, name: "Lead" } as BotRecord;
  const handOff = (message: string, routing: Parameters<typeof handoffRequest>[0]["routing"] = null, previousRun?: string, decisions?: Decision[]) =>
    internal.handOff({ threadId: SENDER_THREAD, depth: 0, openedThreads: 0 }, sender, handoffRequest({ botId: "worker", roleId: "builder", title: "Hand-off", message, routing, ...(decisions ? { decisions } : {}), ...(previousRun ? { previousRun } : {}) }));
  return { spine, opened, briefs, handOff, internal };
}

describe("a hand-off outside a room is a routed run (F1)", () => {
  it("opens a delegated run with a route decision at the work's level, its thread frozen on the routed model, not the teammate's own", async () => {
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

  it("carries what was settled in the run's brief, and keeps it for a redo unless it is settled anew", async () => {
    const { spine, briefs, handOff } = setUp([entry("a-mid", "standard")]);
    const ties = { open: "What happens when two rows tie", decided: "The older one goes first", example: "Two rows of 3 May: the one added at 9:00" };
    const first = await handOff("Sort the export.", null, undefined, [ties, { open: "Which dates", decided: "The day it was paid" }]);
    const runId = String(first.body.runId);
    expect(spine.runs.get(runId)!.brief!.brief).toEqual({ goal: "Sort the export.", doneCheck: HANDOFF_DONE_CHECK, decisions: [ties, { open: "Which dates", decided: "The day it was paid" }] });
    expect(briefs.at(-1)).toContain("- What happens when two rows tie. Decided: The older one goes first. Example: Two rows of 3 May: the one added at 9:00.");
    spine.runs.transition(runId, "running");
    spine.runs.transition(runId, "failed");
    const again = await handOff("Sort it again.", null, runId, [{ open: "which  dates", decided: "The day it was ordered" }]);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(spine.runs.get(String(again.body.runId))!.brief!.brief.decisions).toEqual([ties, { open: "which  dates", decided: "The day it was ordered" }]);
  });

  it("tells a run sent again what the run before it was asked and what came of it", async () => {
    const { spine, briefs, handOff } = setUp([entry("a-mid", "standard")]);
    const first = await handOff("Draft the travel policy.");
    const runId = String(first.body.runId);
    expect(briefs[0]).not.toContain("Handover");
    spine.delegations.starting(spine.runs.get(runId)!.threadId!);
    spine.delegations.submit(spine.runs.get(runId)!.threadId!, "worker", { status: "done", summary: "Two pages, trains missing.", artifacts: [], openQuestions: [] } as never);
    spine.runs.transition(runId, "succeeded", { reason: "test" });
    const again = await handOff("Add trains.", null, runId);
    expect(again.status, JSON.stringify(again.body)).toBe(201);
    expect(briefs[1]).toContain("Goal: Add trains.");
    expect(briefs[1]).toContain("[Handover from the job's earlier thread \"Hand-off\"");
    expect(briefs[1]).toContain("First asked: Draft the travel policy.");
    expect(briefs[1]).toContain("What came of it (done): Two pages, trains missing.");
  });

  it("keeps how hard the sender said it is, and the risk", async () => {
    const { spine, handOff } = setUp([entry("a-big", "premium"), entry("a-mid", "standard")]);
    const reply = await handOff("Rename the column.", { difficulty: "hard", difficultyReason: "three callers", risk: { risk: "low", reason: "a rename" } });
    expect(reply.status, JSON.stringify(reply.body)).toBe(201);
    expect(spine.runs.get(String(reply.body.runId))).toMatchObject({ requested: { model: "a-big" }, risk: { level: "low" } });
    expect(spine.routeDecisions.get(spine.runs.get(String(reply.body.runId))!.routeDecisionId!)).toMatchObject({ level: "hard", profile: { level: "hard", levelReason: "three callers" } });
  });

  it("two hand-offs sent at once take one account each; a start that fails gives its account back", async () => {
    const two = [entry("a-mid", "standard"), { ...entry("b-mid", "standard"), instanceId: "acct-b" }];
    let refused = 0;
    const { spine, handOff, internal } = setUp(two, async () => {
      // Both calls wait for the engines at the same time.
      await new Promise((done) => setTimeout(done, 5));
      return { ...worldOf(two), engines: [CAPABILITY, { ...CAPABILITY, instanceId: "acct-b" }] };
    });
    const sender = { id: SENDER, name: "Lead" } as BotRecord;
    // A work copy that cannot be made: the call chose, then failed.
    const failing = await internal.handOff({ threadId: SENDER_THREAD, depth: 0, openedThreads: 0 }, sender,
      { ...handoffRequest({ botId: "worker", roleId: "builder", title: "t", message: "one" }), workspace: { workspaceId: "gone" } }).catch(() => ({ status: 500 }));
    if (failing.status !== 201) refused += 1;
    expect(refused).toBe(1);
    expect(spine.inUse.taken({ botId: SENDER, threadId: SENDER_THREAD })).toEqual([]);
    const sent = await Promise.all([handOff("Build the export."), handOff("Build the import.")]);
    expect(sent.map((reply) => reply.status)).toEqual([201, 201]);
    expect(sent.map((reply) => spine.runs.get(String(reply.body.runId))!.requested.instanceId).sort()).toEqual(["acct-a", "acct-b"]);
    expect(spine.inUse.taken({ botId: SENDER, threadId: SENDER_THREAD })).toEqual([]);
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

  it("a sender whose roles may not delegate is refused with why and what to do instead (F1)", async () => {
    const { spine, opened, internal } = setUp([entry("a-mid", "standard")]);
    spine.roles.patchRoles([{ roleId: "verifier", bots: ["asker"] }], { botExists: () => true });
    expect(spine.roles.list({ chiefBotIds: [SENDER] }).find((role) => role.roleId === "verifier")?.mayDelegate).toBe(false);
    const reply = await internal.handOff({ threadId: "asker-thread", depth: 0, openedThreads: 0 }, { id: "asker", name: "Asker" } as BotRecord,
      handoffRequest({ botId: "worker", roleId: "builder", title: "Q", message: "Is this right?" }));
    expect(reply.status).toBe(403);
    expect(String(reply.body.error).startsWith(`${HANDOFF_NOT_ROUTABLE} Here this bot serves verifier`)).toBe(true);
    expect(opened).toEqual([]);
  });

  it("needs the routing spine", async () => {
    const internal = createDelegateInternal({ spine: () => null } as never);
    expect(await internal.handOff({ threadId: SENDER_THREAD, depth: 0, openedThreads: 0 }, { id: SENDER } as BotRecord,
      handoffRequest({ botId: "worker", roleId: "builder", title: "t", message: "m" }))).toMatchObject({ status: 409 });
  });
});
