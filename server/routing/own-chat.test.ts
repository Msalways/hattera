// The first fix of work a check found wrong goes back to the bot that did it,
// on its model and in the chat it did it in; every other hand-off opens a new
// one. Through the delegate route and the capacity queue on a real
// hattera.db: no engine, server or keychain.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { UNKNOWN_AUTH, type EngineCapability } from "../../shared/routing.ts";
import type { BotRecord } from "../store.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { OWN_CHAT } from "./delegate.ts";
import { createDelegateInternal, queuedRunCandidates, settleUnservable, type QueuedHandoffOptions } from "./delegate-internal.ts";
import type { RouterWorld } from "./router.ts";

afterEach(() => stopRoutingSpine());

const HOUR = 60 * 60_000;
const entry = (instanceId: string, tier: string): FixtureEntry => ({
  instanceId, model: "model-x", variant: "", vendor: instanceId, vendorSource: "engine", tier, status: "in_pool", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null,
});
const engine = (instanceId: string): EngineCapability => ({ instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
  effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {} });
const FAILED_TESTS = { kind: "failed", sha: "a".repeat(40), command: "test", exitCode: 1 } as never;

interface Opened { bot: string; continueIn: string | undefined; message: string }

/** Three accounts of three providers, two of them for normal work, and two
 * bots that serve the builder role. */
function setUp() {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-own-chat-")), appVersion: "9.9.9" });
  const serve = (bots: string[]) => void spine.roles.patchRoles([{ roleId: "builder", bots }], { botExists: () => true });
  serve(["worker", "other"]);
  const roles = () => spine.roles.list({ chiefBotIds: [] });
  const pool = [entry("acct-a", "standard"), entry("acct-b", "standard"), entry("acct-p", "premium")];
  const world = (): RouterWorld => ({
    pool: poolOf(pool), engines: pool.map((found) => engine(found.instanceId)), quota: spine.headroom, now: Date.now(),
    models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }),
  });
  const opened: Opened[] = [];
  const state = { free: { worker: 9, other: 9 } as Record<string, number>, fits: true, away: new Set<string>(), wrote: [] as string[], spokeAt: [] as number[], full: false };
  let threads = 0;
  const open = (target: BotRecord, options: Pick<QueuedHandoffOptions, "continueIn" | "onThreadCreated" | "message">) => {
    const task = { threadId: options.continueIn ?? `chat-${++threads}` } as never as Parameters<QueuedHandoffOptions["onThreadCreated"]>[0];
    options.onThreadCreated(task);
    opened.push({ bot: target.id, continueIn: options.continueIn, message: options.message(task) });
    return task.threadId;
  };
  const refusal = (id: string) => (state.away.has(id) ? "that bot is away" : null);
  const internal = createDelegateInternal({
    spine: () => spine, world: async () => world(), roles, owner: () => ({}), threadSenders: (id: string) => (id === "lead-thread" ? [] : state.wrote), personSpokeSince: (_thread: string, at: number) => state.spokeAt.some((spoke) => spoke > at), leadSelection: () => undefined, runApprovalMode: () => undefined,
    roomThreads: { records: () => null, roomOfThread: () => null }, leadBots: () => ["lead"], maxDepth: 2, maxThreadsOpened: 50, bot: (id: string) => ({ id, name: id }),
    handoffRefusal: (_from: unknown, target: BotRecord) => refusal(target.id), freeSlots: (id: string) => state.free[id] ?? 0,
    engineFacts: () => ({ effortLevels: null, variants: [] }), live: () => true, canSubmit: () => true, origin: () => null, approvalRequired: () => false, queueChanged: () => undefined,
    canGoOnIn: () => state.fits,
    openHandoff: (_caller: unknown, _from: unknown, _thread: string, _owner: unknown, target: BotRecord, options: QueuedHandoffOptions & { onQueueRefused?: (task: unknown, error: string) => void }) => {
      const threadId = open(target, options);
      if (!state.full) return { status: 201, body: { threadId, delegationId: `d-${threads}-${opened.length}`, botName: target.name } };
      options.onQueueRefused?.(null, "too many");
      return { status: 429, body: { error: "too many" } };
    },
    openQueuedHandoff: (_lead: unknown, _thread: string, _owner: unknown, target: BotRecord, options: QueuedHandoffOptions) => {
      open(target, options);
      return { ok: true, handoffId: `h-${threads}-${opened.length}` };
    },
  } as never);
  const ask = async (body: Record<string, unknown> = {}, lead = "lead", thread = "lead-thread") => (await internal("POST", "/api/internal/delegate", async () => ({ title: "T", brief: { goal: "g", doneCheck: "d" }, role: "builder", ...body }),
      { threadId: thread, depth: 0, openedThreads: 0 } as never, { id: lead, name: "Lead" } as BotRecord))!;
  const delegate = async (body: Record<string, unknown> = {}) => {
    const reply = await ask(body);
    expect(reply, JSON.stringify(reply.body)).toMatchObject({ status: 201 });
    return spine.runs.get(String(reply.body.runId))!;
  };
  /** The run starts, and Hattera's own tests fail on what it delivered. */
  const fails = (runId: string) => {
    spine.runs.transition(runId, "running");
    spine.runs.transition(runId, "failed", { failureClass: "checks_failed", result: { status: "done", summary: "", checkState: FAILED_TESTS } });
  };
  const drain = () => {
    const access = { bot: (id: string) => ({ id, name: id }), refusal: () => refusal };
    const plan = spine.queue.plan({ candidates: (found) => queuedRunCandidates(spine, found, roles(), access), free: (id) => state.free[id] ?? 0, runsToday: () => 0 });
    settleUnservable(spine, plan.unservable);
    return plan.start.map(({ entry: found, botId }) => internal.dispatchQueued(found, botId)!.id);
  };
  /** Work the bot "worker" did on one model, found wrong by a check. */
  const wrong = async () => {
    const run = await delegate({ toBotId: "worker" });
    fails(run.id);
    opened.length = 0;
    return run;
  };
  return { spine, ask, delegate, fails, drain, wrong, opened, state, serve };
}

describe("the first fix of work a check found wrong", () => {
  it("goes to the bot that did it, on its model, in its chat, and the message says so", async () => {
    const at = setUp();
    const run = await at.wrong();
    // The other bot has more room: a new hand-off would go there.
    at.state.free = { worker: 1, other: 9 };
    const fix = await at.delegate({ previousRun: run.id });
    expect(fix).toMatchObject({ botId: "worker", threadId: run.threadId, previousRunId: run.id, requested: { instanceId: run.requested.instanceId, model: run.requested.model } });
    expect(at.opened).toEqual([{ bot: "worker", continueIn: run.threadId, message: expect.stringContaining(OWN_CHAT) }]);
    // The chat's own run is the new one from here on.
    expect(at.spine.runs.list({ threadId: run.threadId!, kind: "delegation" }).at(-1)!.id).toBe(fix.id);
  });

  it("moves up after a second failed check, in a new chat that is told what was asked and done before", async () => {
    const at = setUp();
    const fix = await at.delegate({ previousRun: (await at.wrong()).id });
    at.fails(fix.id);
    at.opened.length = 0;
    const next = await at.delegate({ previousRun: fix.id });
    expect(next).toMatchObject({ requested: { instanceId: "acct-p" } });
    expect(next.threadId).not.toBe(fix.threadId);
    expect(at.opened[0]!.continueIn).toBeUndefined();
    expect(at.opened[0]!.message).not.toContain(OWN_CHAT);
  });

  it("starts a new chat when that chat cannot take it, when the lead names another bot, and when the bot is away", async () => {
    const at = setUp();
    const run = await at.wrong();
    at.state.fits = false;
    expect((await at.delegate({ previousRun: run.id })).threadId).not.toBe(run.threadId);
    at.state.fits = true;
    stopRoutingSpine();

    const named = setUp();
    const did = await named.wrong();
    expect(await named.delegate({ previousRun: did.id, toBotId: "other" })).toMatchObject({ botId: "other", requested: { instanceId: did.requested.instanceId } });
    expect(named.opened[0]!.continueIn).toBeUndefined();
    stopRoutingSpine();

    const away = setUp();
    const before = await away.wrong();
    away.state.away.add("worker");
    expect(await away.delegate({ previousRun: before.id })).toMatchObject({ botId: "other" });
    expect(away.opened[0]!.continueIn).toBeUndefined();
  });

  it("starts a new chat when something else went on in that chat since", async () => {
    const at = setUp();
    const run = await at.wrong();
    const later = at.spine.runs.create({ kind: "delegation", requested: { instanceId: "acct-a", model: "model-x" }, selectionSource: "lead", botId: "worker", threadId: run.threadId!, sessionKey: run.threadId! });
    at.spine.runs.transition(later.id, "cancelled");
    expect((await at.delegate({ previousRun: run.id })).threadId).not.toBe(run.threadId);
  });

  it("goes to another model of the level, in a new chat, while the account that did it is at its limit", async () => {
    const at = setUp();
    const run = await at.wrong();
    at.spine.quota.recordLimitError(run.requested.instanceId, { message: "You've hit your usage limit.", resetsAt: Date.now() + HOUR });
    const fix = await at.delegate({ previousRun: run.id });
    expect(["acct-a", "acct-b"].filter((account) => account !== run.requested.instanceId)).toContain(fix.requested.instanceId);
    expect(at.opened[0]!.continueIn).toBeUndefined();
  });

  it("goes to another bot of the role, in a new chat, while that bot has no room: it waits for nobody in particular", async () => {
    const at = setUp();
    const run = await at.wrong();
    at.state.free = { worker: 0, other: 1 };
    const fix = await at.delegate({ previousRun: run.id });
    expect(fix).toMatchObject({ botId: "other", requested: { instanceId: run.requested.instanceId } });
    expect(at.opened[0]!.continueIn).toBeUndefined();
    expect(at.opened[0]!.message).not.toContain(OWN_CHAT);
  });

  it.each([["both have room", { worker: 1, other: 9 }, "worker"], ["only the other has", { worker: 0, other: 1 }, "other"]] as const)("that waited for room goes to the bot that did the work first: %s", async (_when, room, takes) => {
    const at = setUp();
    const run = await at.wrong();
    at.state.free = { worker: 0, other: 0 };
    const fix = await at.delegate({ previousRun: run.id });
    expect(fix).toMatchObject({ status: "queued", threadId: null, botId: null });
    expect(at.spine.queue.get("run", fix.id)).toMatchObject({ target: { kind: "role", id: "builder" }, payload: { ownChat: true } });
    expect(at.drain()).toEqual([]);
    at.state.free = { ...room };
    expect(at.drain()).toEqual([fix.id]);
    const started = at.spine.runs.get(fix.id)!;
    expect(started.botId).toBe(takes);
    expect(started.threadId === run.threadId).toBe(takes === "worker");
    expect(at.opened).toEqual([{ bot: takes, continueIn: takes === "worker" ? run.threadId : undefined, message: takes === "worker" ? expect.stringContaining(OWN_CHAT) : expect.not.stringContaining(OWN_CHAT) }]);
  });

  it.each(["is away", "no longer serves the role"])("that waited goes to another bot of the role when the one that did it %s, and does not fail", async (why) => {
    const at = setUp();
    const run = await at.wrong();
    at.state.free = { worker: 0, other: 0 };
    const fix = await at.delegate({ previousRun: run.id });
    if (why === "is away") at.state.away.add("worker");
    else at.serve(["other"]);
    at.state.free = { worker: 9, other: 1 };
    expect(at.drain()).toEqual([fix.id]);
    expect(at.spine.runs.get(fix.id)).toMatchObject({ status: "queued", botId: "other" });
    expect(at.opened[0]!.continueIn).toBeUndefined();
  });

  it("starts a new chat when somebody else than the people of the work wrote in that chat", async () => {
    const at = setUp();
    const run = await at.wrong();
    at.state.wrote = ["guest-1"];
    expect((await at.delegate({ previousRun: run.id })).threadId).not.toBe(run.threadId);
  });
});

describe("easy work that its lead reads and has done again", () => {
  /** Delivered work that the lead is to read itself. */
  const toRead = async (at: ReturnType<typeof setUp>) => {
    const run = await at.delegate({ toBotId: "worker" });
    at.spine.runs.transition(run.id, "running");
    at.spine.runs.transition(run.id, "succeeded", { result: { status: "done", summary: "" } as never });
    at.spine.runs.setLeadRead(run.id, "due");
    return run;
  };
  const stateOf = (at: ReturnType<typeof setUp>, id: string) => at.spine.runs.get(id)!.leadRead;

  it("is kept as sent back, started at once or waiting for room", async () => {
    const at = setUp();
    const first = await toRead(at);
    await at.delegate({ previousRun: first.id });
    expect(stateOf(at, first.id)).toBe("sent_back");
    const second = await toRead(at);
    at.state.free = { worker: 0, other: 0 };
    await at.delegate({ previousRun: second.id });
    expect(stateOf(at, second.id)).toBe("sent_back");
  });

  it("is no verdict when a person wrote since it was handed out, when another bot or another conversation asks, when the lead took it, or when the redo never came to be", async () => {
    const at = setUp();
    const wish = await toRead(at);
    at.state.spokeAt = [wish.createdAt + 1];
    await at.delegate({ previousRun: wish.id });
    expect(stateOf(at, wish.id)).toBe("due");
    at.state.spokeAt = [];
    for (const [lead, thread] of [["second-lead", "lead-thread"], ["lead", "another-thread"]] as const) {
      const run = await toRead(at);
      await at.ask({ previousRun: run.id }, lead, thread);
      expect(stateOf(at, run.id)).toBe("due");
    }
    const taken = await toRead(at);
    at.spine.runs.noteMerged(taken.id, taken.id);
    await at.delegate({ previousRun: taken.id });
    expect(stateOf(at, taken.id)).toBe("due");
    const refused = await toRead(at);
    at.state.full = true;
    expect(await at.ask({ previousRun: refused.id })).toMatchObject({ status: 429 });
    expect(stateOf(at, refused.id)).toBe("due");
  });
});
