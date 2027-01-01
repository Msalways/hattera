// What Hattera changes by itself about how hard work counts: open points make
// it normal at least, and results start it higher and let it come back. The
// rules over plain records, then the same through the delegate route on a real
// hattera.db. No engine, server or keychain.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { UNKNOWN_AUTH, type EngineCapability, type KnownModel, type Level, type PoolKey } from "../../shared/routing.ts";
import type { BotRecord } from "../store.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { createDelegateInternal, type QueuedHandoffOptions } from "./delegate-internal.ts";
import { createLearnedStore, learnedFrom, learnedFromRuns, learnedNow, type Undone } from "./learned-levels.ts";
import { LEVEL_TEXT, levelInstruction, raisedText } from "./levels.ts";
import { matchRecord, noMatchFacts, readMatchFacts, type MatchFacts } from "./match-record.ts";
import { notKnown } from "./model-identity.ts";
import { decide, type RouteProfile, type RouterWorld } from "./router.ts";
import type { Run } from "./runs.ts";

const model = (id: string): KnownModel => ({ known: true, maker: "maker", id, name: id, base: id, released: null, source: "engine-reported" });
const KEY: PoolKey = { instanceId: "acct", model: "m", variant: "" };
const SHA = "a".repeat(40);

type Kind = "good" | "wrong" | "raised good" | "raised wrong";
interface Made { runs: Run[]; facts: MatchFacts }
/** Results in order. A raised one was kept from KEY and ran one level higher. */
function made(kinds: readonly Kind[], more: { run?: (index: number) => Partial<Run>; facts?: Partial<MatchFacts>; level?: Level } = {}): Made {
  const level = more.level ?? "normal";
  const runs = kinds.map((kind, index): Run => ({
    id: `r${index}`, kind: "delegation", roleId: "builder", status: "succeeded", failureClass: null, reviewState: "none", markedWrong: null, previousRunId: null, brief: null,
    actualModel: kind.startsWith("raised") ? "strong" : "m-1", actualSource: "engine_reported", modelIdentity: model(kind.startsWith("raised") ? "strong" : "m-1"), createdAt: index + 1,
    requested: { instanceId: "acct", model: kind.startsWith("raised") ? "strong" : "m", frozen: true },
    result: { status: "done", summary: "", checkState: { kind: kind.endsWith("good") ? "passed" : "failed", sha: SHA, commands: [{ kind: "test", command: "t", outcome: kind.endsWith("good") ? "passed" : "failed" }], onlyChecks: false },
      workspace: { workspaceId: "w", purpose: "slice", branch: "b", headSha: SHA, diff: { files: 1, added: 1, removed: 0 } } },
    ...more.run?.(index),
  }) as unknown as Run);
  return { runs, facts: { ...noMatchFacts(), levels: new Map(runs.map((run, index) => [run.id, kinds[index]!.startsWith("raised") ? "hard" : level])),
    learnedRaises: new Map(runs.flatMap((run, index) => (kinds[index]!.startsWith("raised") ? [[run.id, { from: level, to: "hard", because: "results", key: KEY, misses: 3, of: 3 }] as const] : []))), ...more.facts } };
}
const held = ({ runs, facts }: Made, undone: Undone[] = [], key = KEY, level: Level = "normal") => learnedFrom(runs, matchRecord(runs, facts), facts, undone)("builder", level, key);
const times = (count: number, kind: Kind): Kind[] => Array.from({ length: count }, () => kind);

describe("what results teach", () => {
  it("one or two wrong results change nothing, and three of the last five do", () => {
    expect(held(made([]))).toBeNull();
    expect(held(made(["wrong"]))).toBeNull();
    expect(held(made(["wrong", "good", "wrong"]))).toBeNull();
    expect(held(made(["wrong", "good", "wrong", "wrong"]))).toEqual({ misses: 3, of: 4, since: 4 });
    // Two of them are out of view by then.
    expect(held(made(["wrong", "wrong", "good", "good", "good", "good", "wrong"]))).toBeNull();
  });

  it("good results at the level above bring it down, one more miss takes it up again, and then twice as many are needed", () => {
    const up = times(3, "wrong");
    expect(held(made([...up, ...times(2, "raised good")]))).not.toBeNull();
    expect(held(made([...up, "raised good", "raised good", "raised wrong", "raised good"]))).not.toBeNull();
    const down: Kind[] = [...up, ...times(3, "raised good")];
    expect(held(made(down))).toBeNull();
    expect(held(made([...down, "wrong"]))).toMatchObject({ misses: 3, of: 3 });
    expect(held(made([...down, "wrong", ...times(5, "raised good")]))).not.toBeNull();
    expect(held(made([...down, "wrong", ...times(6, "raised good")]))).toBeNull();
    // It went well at its own level since: one miss is one miss again.
    expect(held(made([...down, ...times(4, "good"), "wrong"]))).toBeNull();
  });

  it("holds for this role, this level and this exact model alone", () => {
    const bad = made(times(3, "wrong"));
    expect(held(bad, [], KEY, "easy")).toBeNull();
    expect(learnedFrom(bad.runs, matchRecord(bad.runs, bad.facts), bad.facts)("writer", "normal", KEY)).toBeNull();
    expect(held(bad, [], { ...KEY, model: "other" })).toBeNull();
    // The same name runs a newer version since: it starts with nothing held against it.
    const moved = made([...times(3, "wrong"), "good"], { run: (index) => (index === 3 ? { actualModel: "m-2", modelIdentity: model("m-2") } : {}) });
    expect(held(moved)).toBeNull();
    // The same model on another account is the same model.
    const elsewhere = made([...times(3, "wrong"), "good"], { run: (index) => (index === 3 ? { requested: { instanceId: "second", model: "m", frozen: true } } as Partial<Run> : {}) });
    expect(held(elsewhere, [], { ...KEY, instanceId: "second" })).not.toBeNull();
  });

  it.each<[string, Parameters<typeof made>[1]]>([
    ["runs that could not start or hit a limit", { run: () => ({ status: "failed", failureClass: "quota" }) }],
    ["runs that were stopped, whatever their tests said then", { run: () => ({ status: "cancelled" }) }],
    ["the worker's own word", { run: () => ({ status: "failed", failureClass: "worker_reported", result: null }) }],
    ["work nobody checked", { run: () => ({ result: { status: "done", summary: "" } }) as never }],
    ["another try at work that was wrong", { run: (index) => (index ? { previousRunId: `r${index - 1}` } : {}) }],
    ["a group sent back, whoever's part it was", { run: () => ({ reviewState: "blocked", result: null }) }],
  ])("does not count %s", (_name, more) => {
    expect(held(made(times(4, "wrong"), more))).toBeNull();
  });

  it("counts work its review sent back only while a finding about the work held", () => {
    const sentBack = (faultHeld: string[]) => {
      const ids = times(3, "wrong").map((_, index) => `r${index}`);
      return made(times(3, "wrong"), { run: () => ({ result: null, reviewState: "passed" }), facts: { faultHeld: new Set(faultHeld),
        chains: new Map(ids.map((id) => [id, { state: "passed", sentBack: true, acceptedOverFinding: false, approved: true, reviewer: "independent" }])) } });
    };
    expect(held(sentBack(["r0", "r1", "r2"]))).not.toBeNull();
    // The worker disputed one and the reviewer took it back, or somebody accepted it.
    expect(held(sentBack(["r0", "r1"]))).toBeNull();
  });

  it("does not hold against easy work what was given as easy with points left open", () => {
    const brief = (decisions: unknown[]) => () => ({ brief: { title: "T", brief: { goal: "g", doneCheck: "d", decisions } } }) as never;
    expect(held(made(times(3, "wrong"), { level: "easy", run: brief([{ open: "o", decided: "d" }]) }), [], KEY, "easy")).toBeNull();
    expect(held(made(times(3, "wrong"), { level: "easy", run: brief([]) }), [], KEY, "easy")).not.toBeNull();
  });

  it("an undo ends it, and only results from after it count again", () => {
    const undone = (at: number): Undone[] => [{ roleId: "builder", level: "normal", key: KEY, at }];
    expect(held(made(times(3, "wrong")), undone(3))).toBeNull();
    expect(held(made(times(5, "wrong")), undone(3))).toBeNull();
    expect(held(made(times(6, "wrong")), undone(3))).not.toBeNull();
    expect(held(made(times(3, "wrong")), [{ ...undone(3)[0]!, level: "easy" }])).not.toBeNull();
  });
});

// ── Through the delegate route ──────────────────────────────────────────

afterEach(() => stopRoutingSpine());

const entry = (instanceId: string, tier: string): FixtureEntry => ({
  instanceId, model: `${instanceId}-model`, variant: "", vendor: instanceId, vendorSource: "engine", tier, status: "in_pool", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null, identity: model(`${instanceId}-model`),
}) as FixtureEntry;
const engine = (instanceId: string): EngineCapability => ({ instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
  effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {} });
const OPEN = [{ open: "What is an empty query?", decided: "It finds nothing." }, { open: "Are accents kept?", decided: "No." }];

function setUp(groupsBy: "owner" | "hattera" = "owner", more: FixtureEntry[] = []) {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-learned-")), appVersion: "9.9.9" });
  spine.roles.patchRoles([{ roleId: "builder", bots: ["worker"] }, { roleId: "verifier", bots: ["checker"] }], { botExists: () => true });
  // Another bot reviews all of the builder's work, so easy work may run below normal.
  const always = { review: "always", rounds: 1, diversity: "preferred" } as const;
  const roles = () => spine.roles.list({ chiefBotIds: [] }).map((role) => (role.roleId === "builder" ? { ...role, assurance: { ...role.assurance, normal: always } } : role));
  const entries = [entry("small", "easy"), entry("middle", "normal"), entry("large", "hard"), ...more];
  const pool = poolOf(entries, { groupsBy });
  const learned = () => learnedFromRuns(spine.hdb.db, spine.runs.list({ kind: "delegation" }), readMatchFacts(spine.hdb.db));
  const world = (): RouterWorld => ({
    pool, engines: entries.map((found) => engine(found.instanceId)), quota: spine.headroom, now: Date.now(), learned: (...of) => learned()(...of),
    models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }),
  });
  let threads = 0;
  const messages: string[] = [];
  const internal = createDelegateInternal({
    spine: () => spine, world: async () => world(), roles, owner: () => ({}), threadSenders: () => [], leadSelection: () => undefined, runApprovalMode: () => undefined,
    roomThreads: { records: () => null, roomOfThread: () => null }, leadBots: () => ["lead"], maxDepth: 2, maxThreadsOpened: 50, bot: (id: string) => ({ id, name: id }),
    handoffRefusal: () => null, freeSlots: () => 9, engineFacts: () => ({ effortLevels: null, variants: [] }), live: () => true, canSubmit: () => true, origin: () => null,
    approvalRequired: () => false, queueChanged: () => undefined, canGoOnIn: () => true,
    openHandoff: (_caller: unknown, _from: unknown, _thread: string, _owner: unknown, target: BotRecord, options: QueuedHandoffOptions) => {
      const task = { threadId: options.continueIn ?? `chat-${++threads}` } as never;
      options.onThreadCreated(task);
      messages.push(options.message(task));
      return { status: 201, body: { threadId: (task as { threadId: string }).threadId, delegationId: `d-${messages.length}`, botName: target.name } };
    },
  } as never);
  const send = async (body: Record<string, unknown> = {}, decisions: unknown[] = []) => {
    const reply = (await internal("POST", "/api/internal/delegate", async () => ({ title: "T", brief: { goal: "g", doneCheck: "d", decisions }, role: "builder", ...body }),
      { threadId: "lead-thread", depth: 0, openedThreads: 0 } as never, { id: "lead", name: "Lead" } as BotRecord))!;
    expect(reply, JSON.stringify(reply.body)).toMatchObject({ status: 201 });
    const run = spine.runs.get(String(reply.body.runId))!;
    return { run, note: reply.body.levelNote as string | undefined, body: reply.body, decision: spine.routeDecisions.get(run.routeDecisionId!)! };
  };
  const ends = (run: Run, good: boolean) => {
    spine.runs.transition(run.id, "running");
    const checkState = { kind: good ? "passed" : "failed", sha: SHA, commands: [{ kind: "test", command: "t", outcome: good ? "passed" : "failed" }], onlyChecks: false };
    const workspace = { workspaceId: "w", purpose: "slice", branch: "b", headSha: SHA, diff: { files: 1, added: 1, removed: 0 } };
    spine.runs.transition(run.id, good ? "succeeded" : "failed", { ...(good ? {} : { failureClass: "checks_failed" }), result: { status: "done", summary: "", checkState, workspace } } as never);
  };
  const several = async (count: number, good: boolean, body: Record<string, unknown> = {}) => {
    for (let index = 0; index < count; index += 1) ends((await send(body)).run, good);
  };
  return { spine, send, ends, several, messages, learned, pool, roles, world };
}

describe("open points at the hand-off", () => {
  it("make easy work normal, and the answer says so in one line", async () => {
    const at = setUp();
    const { run, note, decision } = await at.send({ difficulty: "easy" }, OPEN);
    expect(run.requested.instanceId).toBe("middle");
    expect(decision).toMatchObject({ level: "normal", profile: { level: "easy", openPoints: 2 }, raised: [{ from: "easy", to: "normal", because: "open-points", points: 2 }] });
    expect(note).toBe("It counts as normal, not easy: its brief settles 2 open points.");
    expect(decision.why).toContain("Its brief settles 2 open points, so it counts as normal.");
  });

  it("change nothing for work that is normal or harder, and none open changes nothing", async () => {
    const at = setUp();
    for (const [body, decisions, where] of [[{ difficulty: "easy" }, [], "small"], [{ difficulty: "normal" }, OPEN, "middle"], [{ difficulty: "hard" }, OPEN, "large"], [{}, OPEN, "middle"]] as const) {
      const { run, body: reply, decision } = await at.send(body, [...decisions]);
      expect(run.requested.instanceId).toBe(where);
      expect(decision.raised).toBeUndefined();
      expect(Object.keys(reply)).not.toContain("levelNote");
    }
  });

  it("never refuse a pick that was right for the easier level: the first choice takes it, and a reason keeps it", async () => {
    const at = setUp();
    const selection = { instanceId: "small", model: "small-model" };
    const { run, decision } = await at.send({ difficulty: "easy", selection }, OPEN);
    expect(run.requested.instanceId).toBe("middle");
    expect(decision).toMatchObject({ chosenBy: "router-top", why: expect.stringContaining("came with no reason") });
    expect((await at.send({ difficulty: "easy", selection, reason: "it knows this code" }, OPEN)).run.requested.instanceId).toBe("small");
  });

  it("the first fix stays with the model and the chat that did the work, also when a point is settled for it", async () => {
    const at = setUp();
    const { run } = await at.send({ difficulty: "easy" });
    expect(run.requested.instanceId).toBe("small");
    at.ends(run, false);
    const fix = await at.send({ previousRun: run.id, difficulty: "easy" }, OPEN);
    expect(fix.run).toMatchObject({ threadId: run.threadId, requested: { instanceId: "small" } });
    expect(fix.note).toBeUndefined();
  });

  it("stay with the same work sent again, and only new ones count for a new piece of it", async () => {
    const at = setUp();
    const first = await at.send({ difficulty: "easy" }, OPEN);
    at.spine.runs.transition(first.run.id, "cancelled");
    const again = await at.send({ previousRun: first.run.id });
    expect(again.run.requested.instanceId).toBe("middle");
    at.ends(again.run, true);
    expect((await at.send({ previousRun: again.run.id, difficulty: "easy" })).run.requested.instanceId).toBe("small");
    const more = await at.send({ previousRun: again.run.id, difficulty: "easy" }, [{ open: "Which order?", decided: "Newest first." }]);
    expect(more.run.requested.instanceId).toBe("middle");
  });
});

describe("results at the hand-off", () => {
  it("start work higher after enough wrong results, say so, and bring it back after good ones", async () => {
    const at = setUp();
    await at.several(2, false);
    const third = await at.send();
    expect(third.run.requested.instanceId).toBe("middle");
    at.ends(third.run, false);

    const up = await at.send();
    expect(up.run.requested.instanceId).toBe("large");
    expect(up.decision).toMatchObject({ level: "hard", raised: [{ from: "normal", to: "hard", because: "results", misses: 3, of: 3, key: { instanceId: "middle" } }] });
    expect(up.note).toBe("It counts as hard, not normal: 3 of the last 3 checked results of such work were wrong.");
    // What the lead reads names no model.
    expect(up.note).not.toContain("middle");
    expect(learnedNow(at.pool, ["builder"], at.learned())).toMatchObject([{ roleId: "builder", level: "normal", to: "hard", misses: 3, of: 3 }]);

    at.ends(up.run, true);
    await at.several(2, true);
    const back = await at.send();
    expect(back.run.requested.instanceId).toBe("middle");
    expect(back.note).toBeUndefined();
    expect(learnedNow(at.pool, ["builder"], at.learned())).toEqual([]);
  });

  it("leave the first fix of the very work that taught it where it was done", async () => {
    const at = setUp();
    await at.several(2, false);
    const third = await at.send();
    at.ends(third.run, false);
    const fix = await at.send({ previousRun: third.run.id });
    expect(fix.run).toMatchObject({ threadId: third.run.threadId, requested: { instanceId: "middle" } });
    expect(fix.note).toBeUndefined();
  });

  it("are gone after the owner's undo, until as many new ones say the same", async () => {
    const at = setUp();
    await at.several(3, false);
    createLearnedStore(at.spine.hdb.db).undo({ roleId: "builder", level: "normal", key: { instanceId: "middle", model: "middle-model", variant: "" } }, Date.now());
    await new Promise((resolve) => setTimeout(resolve, 5));
    const first = await at.send();
    expect(first.run.requested.instanceId).toBe("middle");
    expect(first.note).toBeUndefined();
    at.ends(first.run, false);
    await at.several(2, false);
    expect((await at.send()).run.requested.instanceId).toBe("large");
  });

  it("are the picked model's own when one is picked: a neighbour that does well keeps the work", async () => {
    const at = setUp("owner", [entry("beside", "normal")]);
    await at.several(3, false);
    const beside = await at.send({ selection: { instanceId: "beside", model: "beside-model" }, reason: "it knows this code" });
    expect(beside.run.requested.instanceId).toBe("beside");
    expect(beside.note).toBeUndefined();
    expect((await at.send()).run.requested.instanceId).toBe("large");
  });

  it("and open points leave alone what the owner chose the level of, and Hattera's own small calls", async () => {
    const at = setUp();
    await at.several(3, false);
    const role = at.roles().find((found) => found.roleId === "builder")!;
    const levelOf = (profile: RouteProfile) => {
      const decided = decide(at.world(), { role, profile: { judged: true, openPoints: 2, ...profile }, requestedBy: { kind: "lead", botId: "lead" }, requesterVendor: null });
      return decided.ok ? [decided.decision.level, decided.decision.raised?.length ?? 0] : decided.error;
    };
    expect(levelOf({ level: "easy" })).toEqual(["hard", 2]);
    for (const level of ["easy", "normal"] as const) for (const how of [{ levelBy: "owner" }, { only: true }, { ownWork: true }] as const) expect(levelOf({ level, ...how } as RouteProfile)).toEqual([level, 0]);
    // High-risk work starts at hard for its risk, and says that alone.
    expect(levelOf({ level: "easy", highRisk: true })).toEqual(["hard", 0]);
  });

  it("read from the database which findings held: not one taken back, accepted as it is, minor, or about the brief", async () => {
    const at = setUp();
    const { db } = at.spine.hdb;
    const cases = [["blocking", "fixed", null, true], ["blocking", "open", null, true], ["blocking", "disputed", null, false], ["blocking", "accepted-open", null, false], ["minor", "fixed", null, false], ["blocking", "fixed", "unclear", false]] as const;
    const held: string[] = [];
    for (const [severity, fate, forLead, holds] of cases) {
      const { run } = await at.send();
      db.prepare(`INSERT INTO review_chains (id, root_run_id, risk, rounds, diversity, lasting, state, round, work_run_id, created_at, updated_at, ended_at) VALUES (?, ?, 'normal', 1, 'preferred', 1, 'passed', 1, ?, 1, 1, 2)`).run(run.id, run.id, run.id);
      db.prepare(`INSERT INTO review_findings (id, chain_id, review_run_id, reviewed_run_id, round, severity, text, evidence, fate, for_lead, created_at, updated_at) VALUES (?, ?, 'rev', ?, 1, ?, 'x', 'x', ?, ?, 1, 1)`)
        .run(`f-${run.id}`, run.id, run.id, severity, fate, forLead);
      if (holds) held.push(run.id);
    }
    expect([...readMatchFacts(db).faultHeld].sort()).toEqual(held.sort());
  });

  it("move nothing while the levels are Hattera's own, nor above the highest level", async () => {
    const draft = setUp("hattera");
    await draft.several(4, false);
    expect((await draft.send()).run.requested.instanceId).toBe("middle");
    stopRoutingSpine();
    const top = setUp();
    await top.several(4, false, { difficulty: "hard" });
    const { run, note } = await top.send({ difficulty: "hard" });
    expect(run.requested.instanceId).toBe("large");
    expect(note).toBeUndefined();
  });
});

describe("what it costs in tokens", () => {
  it("a hand-off where nothing applies answers and briefs as before", async () => {
    const at = setUp();
    const { body } = await at.send({ difficulty: "normal" });
    expect(Object.keys(body).sort()).toEqual(["botName", "delegationId", "modelId", "project", "requested", "risk", "runId", "threadId"]);
    expect(JSON.stringify(body)).not.toMatch(/counts as|levelNote/);
    expect(at.messages[0]).not.toMatch(/counts as|level/i);
    expect(raisedText(undefined)).toBe("");
    expect(raisedText([])).toBe("");
  });

  it("the fixed text about the levels is no longer than it was before this, 479 characters", () => {
    expect(levelInstruction(LEVEL_TEXT).length).toBeLessThanOrEqual(479);
  });
});

it("an entry whose model is not known has nothing held against it", () => {
  const { runs, facts } = made(times(3, "wrong"));
  expect(notKnown("not-recorded").known).toBe(false);
  expect(learnedFrom(runs, matchRecord(runs, facts), facts)("builder", "normal", { instanceId: "new", model: "x", variant: "" })).toBeNull();
});
