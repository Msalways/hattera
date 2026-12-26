// P1-21 unit tests: the room turn's selection order, the owner's override
// store with its ModelChange rows, and room runs frozen at dispatch. Each
// test opens hattera.db in its own temporary data folder.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { createModelChangeLedger, type ModelChangeLedger } from "./model-changes.ts";
import { checkOverride, createRoomTurns, endWhenStopped, resolveRoomTurn, RoomOverrideError, roomRunEnd, roomRunOutcome, TIMED_OUT_STILL_STOPPING, TIMED_OUT_STOPPED, type RoomTurns } from "./room-turns.ts";
import { LeadWaitError, type LeadTurn } from "./lead.ts";
import { createRunStore, type RunStore } from "./runs.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function open(): { hdb: Hdb; runs: RunStore; ledger: ModelChangeLedger; rooms: RoomTurns } {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-room-turns-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const runs = createRunStore(hdb);
  const ledger = createModelChangeLedger(hdb);
  return { hdb, runs, ledger, rooms: createRoomTurns({ db: hdb.db, runs, ledger }) };
}

// Neutral placeholders: routing code and its tests name no real engine.
const botDefault = { instanceId: "instance-a", model: "model-default", effort: "low" } as const;
const byDefault = { kind: "bot_default", selection: botDefault } as const;
const picked = { instanceId: "instance-b", model: "model-m" };
const asked = { instanceId: "instance-c", model: "model-lead", effort: "high" } as const;

const entry = (key: { instanceId: string; model: string; variant?: string }, overrides: Partial<FixtureEntry> = {}): FixtureEntry => ({
  instanceId: key.instanceId, model: key.model, variant: key.variant ?? "", vendor: null, vendorSource: "engine", tier: "mid", 
  status: "in_pool", place: "host", addedAt: 0, addedReason: "seed", updatedAt: 0, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null, ...overrides,
});
const pool = (entries: FixtureEntry[]) => poolOf(entries);
const facts = () => ({ effortLevels: ["low", "high"], variants: ["fast"] });

describe("the room turn's selection order (P1-21)", () => {
  it("takes the owner's override first, then the lead's ask, then the bot's default", () => {
    expect(resolveRoomTurn({ override: picked, leadAsk: { selection: asked }, fallback: byDefault })).toEqual({ selection: picked, source: "owner_override" });
    expect(resolveRoomTurn({ override: null, leadAsk: { selection: asked, routeDecisionId: "decision-1", reason: "cheap discussion" }, fallback: byDefault }))
      .toEqual({ selection: asked, source: "lead", routeDecisionId: "decision-1", reason: "cheap discussion" });
    const fallback = resolveRoomTurn({ override: null, fallback: byDefault });
    expect(fallback).toEqual({ selection: botDefault, source: "bot_default" });
    // A copy: the plan never holds the bot record's own object.
    expect(fallback.selection).not.toBe(botDefault);
  });

  it("for the lead, the third source is the lead's turn (P1-17), chosen only when no override decides", () => {
    let chosen = 0;
    const lead = (turn: LeadTurn | null) => ({ kind: "lead", botDefault, choose: () => {
      chosen += 1;
      return turn;
    }, freeze: () => ({ selection: picked, source: "router" as const, routeDecisionId: "decision-1", setBy: "router", setAt: 1 }) }) as const;
    // An override wins, and choosing (which records a switch) never runs.
    expect(resolveRoomTurn({ override: picked, fallback: lead({ kind: "run", selection: asked, notice: null }) })).toEqual({ selection: picked, source: "owner_override" });
    expect(chosen).toBe(0);
    expect(resolveRoomTurn({ override: null, fallback: lead({ kind: "run", selection: asked, notice: null }) })).toEqual({ selection: asked, source: "lead" });
    expect(resolveRoomTurn({ override: null, fallback: lead({ kind: "run", selection: picked, notice: "on backup 1" }) })).toEqual({ selection: picked, source: "lead", notice: "on backup 1" });
    // No lead selection set: the lead's own default.
    expect(resolveRoomTurn({ override: null, fallback: lead(null) })).toEqual({ selection: botDefault, source: "bot_default" });
    // Nothing can run: no plan, and the wait's words and notice travel with the error.
    const waiting = lead({ kind: "wait", until: 5, error: "The lead waits until 5", notice: "no backup can run" });
    expect(() => resolveRoomTurn({ override: null, fallback: waiting })).toThrow(LeadWaitError);
    expect(() => resolveRoomTurn({ override: null, fallback: waiting })).toThrow(expect.objectContaining({ message: "The lead waits until 5", notice: "no backup can run" }));
    // Nothing of the owner's is worth waiting for: the router's choice for
    // this conversation, with the reason.
    expect(resolveRoomTurn({ override: null, fallback: lead({ kind: "choose", notice: "the yes was taken back" }) })).toEqual({ selection: picked, source: "router_top", routeDecisionId: "decision-1", notice: "the yes was taken back" });
    expect(chosen).toBe(6);
  });

  it("with the spine on, the third source is the bot's frozen selection in the thread, read only when nothing else decides (A6)", () => {
    let freezes = 0;
    const session = { kind: "session", freeze: () => {
      freezes += 1;
      return { selection: picked, source: "router" as const, routeDecisionId: "decision-9", setBy: "session-model", setAt: 1 };
    } } as const;
    expect(resolveRoomTurn({ override: null, leadAsk: { selection: asked }, fallback: session }).source).toBe("lead");
    expect(resolveRoomTurn({ override: asked, fallback: session }).source).toBe("owner_override");
    expect(freezes).toBe(0);
    expect(resolveRoomTurn({ override: null, fallback: session })).toEqual({ selection: picked, source: "router_top", routeDecisionId: "decision-9" });
    expect(freezes).toBe(1);
  });

  it("maps a room turn's outcome to its run's end", () => {
    expect(roomRunEnd("settled")).toEqual({ status: "succeeded" });
    expect(roomRunEnd("cancelled")).toEqual({ status: "cancelled" });
    expect(roomRunEnd("timed_out")).toEqual({ status: "failed", failureClass: "timed_out" });
  });
});

describe("the owner's override check", () => {
  it("accepts an in-pool entry with a variant and effort its engine offers", () => {
    expect(checkOverride({ ...picked, variant: "fast", effort: "high" }, pool([entry({ ...picked, variant: "fast" })]), facts))
      .toEqual({ ...picked, variant: "fast", effort: "high" });
  });

  it("refuses a model outside the pool, one the owner removed, and an effort or variant the engine lacks", () => {
    const refusal = (run: () => unknown) => {
      try {
        run();
      } catch (error) {
        return error instanceof RoomOverrideError ? [error.status, error.message] : error;
      }
      return null;
    };
    expect(refusal(() => checkOverride(picked, pool([]), facts))).toEqual([409, expect.stringContaining("is not in the model pool")]);
    expect(refusal(() => checkOverride(picked, pool([entry(picked, { status: "removed_by_owner" })]), facts))).toEqual([409, expect.stringContaining("the owner removed it")]);
    expect(refusal(() => checkOverride({ ...picked, effort: "max" }, pool([entry(picked)]), facts))).toEqual([400, expect.stringContaining("does not take effort max")]);
    expect(refusal(() => checkOverride({ ...picked, variant: "slow" }, pool([entry({ ...picked, variant: "slow" })]), facts))).toEqual([400, expect.stringContaining("has no variant slow")]);
  });
});

describe("overrides and room runs", () => {
  it("keeps one override per thread and bot, and records each set and clear as a person change of scope thread", () => {
    const { rooms, ledger } = open();
    rooms.setOverride("thread-t", "bot-b", picked, "person");
    rooms.setOverride("thread-t", "bot-b", picked, "person");
    expect(rooms.override("thread-t", "bot-b")).toMatchObject({ selection: picked, setBy: "person" });
    expect(rooms.override("thread-u", "bot-b")).toBeNull();
    expect(rooms.override("thread-t", "bot-a")).toBeNull();
    rooms.setOverride("thread-t", "bot-b", null, "person");
    expect(rooms.override("thread-t", "bot-b")).toBeNull();
    // The repeated set changed nothing, so it wrote no row.
    expect(ledger.list({ scope: "thread", scopeId: "bot-b/thread-t" }).map((change) => [change.source, change.actor, change.from, change.to])).toEqual([
      ["person", "person", null, picked],
      ["person", "person", picked, null],
    ]);
  });

  it("lists a thread's overrides with where each stands in the pool now", () => {
    const { rooms } = open();
    rooms.setOverride("thread-t", "bot-b", picked, "person");
    rooms.setOverride("thread-t", "bot-a", asked, "person");
    rooms.setOverride("thread-u", "bot-a", picked, "person");
    const views = rooms.overrides("thread-t", pool([entry(picked, { available: false })]));
    expect(views.map((view) => [view.botId, view.selection.model, view.poolStatus, view.available]).sort()).toEqual([
      ["bot-a", asked.model, "not_in_pool", false],
      ["bot-b", picked.model, "in_pool", false],
    ]);
  });

  it("plans from the override read at plan time; a later change applies to the next plan only", () => {
    const { rooms, runs } = open();
    expect(rooms.plan("thread-t", "bot-b", byDefault)).toEqual({ selection: botDefault, source: "bot_default" });
    rooms.setOverride("thread-t", "bot-b", picked, "person");
    const first = rooms.plan("thread-t", "bot-b", byDefault);
    const run = rooms.start("thread-t", "bot-b", first)!;
    rooms.setOverride("thread-t", "bot-b", asked, "person");
    // The running run keeps the selection frozen when it started.
    expect(runs.get(run.id)).toMatchObject({ kind: "room_turn", status: "running", selectionSource: "owner_override", requested: { ...picked, frozen: true }, threadId: "thread-t", botId: "bot-b" });
    expect(rooms.liveSelection("thread-t", "bot-b")).toEqual(picked);
    expect(rooms.plan("thread-t", "bot-b", byDefault).selection).toEqual(asked);
    // Another thread and another bot run on their defaults.
    expect(rooms.plan("thread-u", "bot-b", byDefault).source).toBe("bot_default");
    expect(rooms.plan("thread-t", "bot-a", byDefault).source).toBe("bot_default");
  });

  it("copies the bot's default into a run sourced bot_default, and ends runs by outcome once", () => {
    const { rooms, runs } = open();
    const run = rooms.start("thread-t", "bot-a", rooms.plan("thread-t", "bot-a", byDefault))!;
    expect(run).toMatchObject({ selectionSource: "bot_default", requested: { ...botDefault, frozen: true }, sessionKey: null });
    expect(rooms.end(run.id, "settled")?.status).toBe("succeeded");
    expect(rooms.end(run.id, "abandoned")?.status).toBe("succeeded");
    expect(rooms.liveSelection("thread-t", "bot-a")).toBeNull();
    const failed = rooms.start("thread-t", "bot-a", rooms.plan("thread-t", "bot-a", byDefault))!;
    expect(rooms.end(failed.id, "provider_failed")).toMatchObject({ status: "failed", failureClass: "provider_failed" });
    expect(runs.transitions(failed.id).map((transition) => [transition.toStatus, transition.reason])).toEqual([["queued", null], ["running", null], ["failed", "provider_failed"]]);
  });

  it("starts no run for a bot with no model chosen", () => {
    const { rooms, runs } = open();
    expect(rooms.start("thread-t", "bot-a", { selection: { instanceId: "", model: "" }, source: "bot_default" })).toBeNull();
    expect(runs.list({})).toEqual([]);
  });
});

describe("room runs on their own sessions, and a timed-out run's stop (P1-22)", () => {
  it("keys each room run's session by its id with ownSession: two bots in one thread, two sessions", () => {
    const { rooms } = open();
    const alpha = rooms.start("thread-t", "bot-a", rooms.plan("thread-t", "bot-a", byDefault), { ownSession: true })!;
    const bravo = rooms.start("thread-t", "bot-b", rooms.plan("thread-t", "bot-b", byDefault), { ownSession: true })!;
    expect(alpha.sessionKey).toBe(alpha.id);
    expect(bravo.sessionKey).toBe(bravo.id);
    expect(alpha.sessionKey).not.toBe(bravo.sessionKey);
    expect(rooms.end(alpha.id, "timed_out", TIMED_OUT_STOPPED)).toMatchObject({ status: "failed", failureClass: "timed_out" });
  });

  it("ends a timed-out run at once when the engine's turn is already gone", () => {
    const ends: boolean[] = [];
    const settle = endWhenStopped({ stillRunning: () => false, onStopped: () => () => {}, end: (confirmed) => ends.push(confirmed) });
    settle.giveUp();
    expect(ends).toEqual([true]);
  });

  it("waits for the engine to report the stop, then ends once", () => {
    const ends: boolean[] = [];
    let stopped: (() => void) | undefined;
    let unsubscribed = 0;
    let running = true;
    const settle = endWhenStopped({
      stillRunning: () => running,
      onStopped: (listener) => { stopped = listener; return () => { unsubscribed += 1; }; },
      end: (confirmed) => ends.push(confirmed),
    });
    expect(ends).toEqual([]);
    running = false;
    stopped!();
    settle.giveUp();
    stopped!();
    expect(ends).toEqual([true]);
    expect(unsubscribed).toBe(1);
  });

  it("at the grace deadline: confirmed when the turn is gone by then, else still stopping", () => {
    const ends: boolean[] = [];
    // Never reported, still live at the deadline: still stopping.
    endWhenStopped({ stillRunning: () => true, onStopped: () => () => {}, end: (confirmed) => ends.push(confirmed) }).giveUp();
    // Never reported, but gone by the deadline: stopped.
    let running = true;
    const late = endWhenStopped({ stillRunning: () => running, onStopped: () => () => {}, end: (confirmed) => ends.push(confirmed) });
    running = false;
    late.giveUp();
    expect(ends).toEqual([false, true]);
    const { rooms, runs } = open();
    const run = rooms.start("thread-t", "bot-a", rooms.plan("thread-t", "bot-a", byDefault), { ownSession: true })!;
    rooms.end(run.id, "timed_out", TIMED_OUT_STILL_STOPPING);
    expect(runs.transitions(run.id).at(-1)).toMatchObject({ toStatus: "failed", reason: TIMED_OUT_STILL_STOPPING });
  });
});

describe("a room run's end records how the engine ended the turn (P1-22)", () => {
  it("a stopped turn is cancelled and an early engine end fails, even when the round reads them as settled", () => {
    expect(roomRunOutcome("settled", { ok: true })).toEqual({ outcome: "settled" });
    expect(roomRunOutcome("settled", null)).toEqual({ outcome: "settled" });
    expect(roomRunOutcome("settled", { ok: false, stopReason: "interrupted" })).toEqual({ outcome: "cancelled", reason: "stopped" });
    expect(roomRunOutcome("settled", { ok: false, stopReason: "error" })).toEqual({ outcome: "provider_failed", reason: "error" });
    expect(roomRunOutcome("timed_out", { ok: false, stopReason: "interrupted" })).toEqual({ outcome: "timed_out" });
  });
});

