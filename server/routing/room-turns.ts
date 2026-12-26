// Group turns on a per-run selection (P1-21, plan 1d). Each bot turn in a
// group thread is a run of kind `room_turn` whose selection is frozen when
// the turn starts, chosen in this order:
//   1. the owner's override for this thread and bot (room_thread_overrides),
//      source `owner_override`;
//   2. the lead's selection when the lead asked this bot in a task thread
//      (1b-04, room-asks.ts), source `lead`;
//   3. with the routing spine on, this bot's frozen selection in this
//      thread (A6, session-models.ts): the router's pick at its first turn
//      here, source `router_top`. The lead is never routed: its turn runs
//      on the owner's lead selection or a backup (P1-17, lead.ts), source
//      `lead`, as its direct chats do. The bot's default, copied into the
//      run (source `bot_default`), only for a lead the owner set no
//      selection for, and while the spine is off (spine.ts planRoomTurn).
//
// The turn runs on the run's selection. An override is read once, when the
// turn starts, so changing it mid-turn applies from the next run. Nothing
// here writes the bot record: a room turn never changes a bot's default.
//
// Setting or clearing an override is the owner's, and is recorded as one
// `person` ModelChange of scope `thread` (scope id `botId/threadId`) in the
// same transaction as the row, through the ModelChange ledger.
import type { DatabaseSync } from "node:sqlite";

import type { EffortLevel, ModelSelection } from "../../shared/wire.ts";
import type { MoneyQuestion, LeadSelection, PoolResponse, RoomOverrideView } from "../../shared/routing.ts";
import type { EngineFacts } from "./delegate.ts";
import { LeadWaitError, type LeadTurn } from "./lead.ts";
import { threadScopeId, type ModelChangeLedger } from "./model-changes.ts";
import type { RunRisk } from "./risk.ts";
import type { RequestedSelection, Run, RunStore, SelectionSource } from "./runs.ts";
import type { ThreadSelection } from "./session-models.ts";
import { inTransaction } from "./transaction.ts";
import { entryOf, moneyQuestion, whyNotUsable } from "./usable.ts";

export type RoomTurnSource = Extract<SelectionSource, "owner_override" | "lead" | "router_top" | "bot_default">;

/** The third source: this bot's frozen selection in the thread, read (and
 * picked by the router at its first turn) only when neither an override nor
 * an ask decides; for the lead, the lead's turn (lead.ts), chosen only then
 * too, since choosing it records a switch to or from a backup. */
export type RoomFallback =
  | { kind: "session"; freeze: () => ThreadSelection }
  | { kind: "lead"; choose: () => LeadTurn | null; freeze: () => ThreadSelection; botDefault: ModelSelection }
  | { kind: "bot_default"; selection: ModelSelection };

/** Phase 1b (plan 1d, 1b-04): the lead asked this bot to speak, with a
 * selection it chose through the router (room-asks.ts). */
export interface LeadAsk {
  selection: RequestedSelection;
  routeDecisionId?: string;
  reason?: string;
  /** The ask's room handoff node: the run it starts is noted against it,
   * whichever selection the turn runs on. */
  askNodeId?: string;
  /** The lead's task risk for the ask (room-asks.ts askRisk). */
  risk?: RunRisk;
  /** The delivered run the ask fixes (0084). */
  fixesRunId?: string;
}

/** What one room turn runs on, and why. */
export interface RoomTurnPlan {
  selection: ModelSelection;
  source: RoomTurnSource;
  routeDecisionId?: string;
  reason?: string;
  /** The lead's ask this turn answers (1b-04), even when the owner's
   * override wins. */
  askNodeId?: string;
  /** The ask's task risk, kept on the run even when the owner's override
   * picks the selection: the risk is about the work, not the model. */
  risk?: RunRisk;
  /** The delivered run the ask fixes (0084), kept on the run like risk. */
  fixesRunId?: string;
  /** The one line the owner reads in the thread when the lead's turn moved
   * to or from a backup (lead.ts). */
  notice?: string;
}

export interface StoredOverride {
  selection: LeadSelection;
  setBy: string;
  setAt: number;
}

export class RoomOverrideError extends Error {
  readonly status: number;
  readonly needsYes?: MoneyQuestion["needsYes"];
  constructor(status: number, message: string, needsYes?: MoneyQuestion["needsYes"]) {
    super(message);
    this.status = status;
    if (needsYes) this.needsYes = needsYes;
  }
}

const selectionText = (selection: LeadSelection) => `${selection.instanceId} · ${selection.model}${selection.variant ? ` (${selection.variant})` : ""}`;
/** Only the fields a selection has, in a fixed order. */
function clean(selection: { instanceId: string; model: string; variant?: string; effort?: string }): LeadSelection {
  return {
    instanceId: selection.instanceId,
    model: selection.model,
    ...(selection.variant ? { variant: selection.variant } : {}),
    ...(selection.effort ? { effort: selection.effort as EffortLevel } : {}),
  };
}

/** The order above. Pure but for the fallback's freeze, which runs only
 * when it decides. */
export function resolveRoomTurn(input: { override: LeadSelection | null; leadAsk?: LeadAsk | null; fallback: RoomFallback }): RoomTurnPlan {
  const asked = { ...(input.leadAsk?.askNodeId ? { askNodeId: input.leadAsk.askNodeId } : {}), ...(input.leadAsk?.risk ? { risk: input.leadAsk.risk } : {}),
    ...(input.leadAsk?.fixesRunId ? { fixesRunId: input.leadAsk.fixesRunId } : {}) };
  if (input.override) return { selection: clean(input.override), source: "owner_override", ...asked };
  if (input.leadAsk) {
    return {
      selection: clean(input.leadAsk.selection),
      source: "lead",
      ...(input.leadAsk.routeDecisionId ? { routeDecisionId: input.leadAsk.routeDecisionId } : {}),
      ...(input.leadAsk.reason ? { reason: input.leadAsk.reason } : {}),
      ...asked,
    };
  }
  if (input.fallback.kind === "bot_default") return { selection: { ...input.fallback.selection }, source: "bot_default" };
  if (input.fallback.kind === "lead") {
    const turn = input.fallback.choose();
    if (!turn) return { selection: { ...input.fallback.botDefault }, source: "bot_default" };
    if (turn.kind === "wait") throw new LeadWaitError(turn.error, turn.notice);
    if (turn.kind === "choose") return { ...frozen(input.fallback.freeze()), ...(turn.notice ? { notice: turn.notice } : {}) };
    return { selection: clean(turn.selection), source: "lead", ...(turn.notice ? { notice: turn.notice } : {}) };
  }
  return frozen(input.fallback.freeze());
}

const frozen = (thread: ThreadSelection): Pick<RoomTurnPlan, "selection" | "source" | "routeDecisionId"> => ({
  selection: clean(thread.selection),
  source: thread.source === "router" ? "router_top" : "owner_override",
  ...(thread.routeDecisionId ? { routeDecisionId: thread.routeDecisionId } : {}),
});

/** An override must be an entry the owner did not remove, on an account they
 * let spend money where it can, with a variant and effort its
 * engine offers. Returns the cleaned selection. */
export function checkOverride(selection: LeadSelection, pool: PoolResponse, facts: (instanceId: string, model: string) => EngineFacts | null): LeadSelection {
  const entry = entryOf(pool, selection);
  const why = whyNotUsable(entry, { cannotRunNow: false });
  if (why !== null) throw new RoomOverrideError(409, `${selectionText(selection)} cannot be used: ${why}.`, moneyQuestion(entry));
  const found = facts(selection.instanceId, selection.model);
  if (selection.variant && !found?.variants.includes(selection.variant)) {
    throw new RoomOverrideError(400, `${selection.model} has no variant ${selection.variant}${found?.variants.length ? `; it offers ${found.variants.join(", ")}` : ""}`);
  }
  if (selection.effort && !found?.effortLevels?.includes(selection.effort)) {
    throw new RoomOverrideError(400, `${selection.instanceId} does not take effort ${selection.effort}${found?.effortLevels?.length ? `; it takes ${found.effortLevels.join(", ")}` : ""}`);
  }
  return clean(selection);
}

/** A room turn's outcome as the run's end: settled succeeds, a stop
 * cancels, anything else fails with the outcome as its class. */
export function roomRunEnd(outcome: string): { status: "succeeded" | "cancelled" | "failed"; failureClass?: string } {
  if (outcome === "settled") return { status: "succeeded" };
  if (outcome === "cancelled") return { status: "cancelled" };
  return { status: "failed", failureClass: outcome };
}

/** How a timed-out room run's stop is confirmed (P1-22). */
export interface StopWatch {
  /** The engine still has a turn running in the run's session. */
  stillRunning(): boolean;
  /** Calls `stopped` once the engine reports the turn ended; returns the
   * unsubscribe. */
  onStopped(stopped: () => void): () => void;
  /** Ends the run: `confirmed` when the engine's turn is gone. */
  end(confirmed: boolean): void;
}

export const TIMED_OUT_STOPPED = "timed out; the engine confirmed its stop";
export const TIMED_OUT_STILL_STOPPING = "timed out; still stopping: the engine had not confirmed its stop when the room released the thread";

/** A timed-out room turn was told to stop. Its run ends only once the engine
 * confirms the stop (its turn is gone, now or when it reports the end), so
 * the bot's slot is held while its process may still run. `giveUp` is the
 * room's grace deadline: a stop confirmed by then ends the run as stopped,
 * one still pending ends it with a reason that says so. Ends exactly once. */
export function endWhenStopped(watch: StopWatch): { giveUp(): void } {
  let ended = false;
  let unsubscribe = () => {};
  const end = (confirmed: boolean) => {
    if (ended) return;
    ended = true;
    unsubscribe();
    watch.end(confirmed);
  };
  if (!watch.stillRunning()) end(true);
  else unsubscribe = watch.onStopped(() => end(true));
  return { giveUp: () => end(!watch.stillRunning()) };
}

/** The outcome a room run ends with. A chat round reads a turn the engine
 * ended early as settled (the room moves on), but the run records what
 * happened: an interrupted turn was stopped, another early end failed with
 * the engine's reason. */
export function roomRunOutcome(outcome: string, engineEnd: { ok: boolean; stopReason?: string | null } | null): { outcome: string; reason?: string } {
  if (outcome !== "settled" || !engineEnd || engineEnd.ok) return { outcome };
  if (engineEnd.stopReason === "interrupted") return { outcome: "cancelled", reason: "stopped" };
  return { outcome: "provider_failed", reason: engineEnd.stopReason || "the engine ended the turn early" };
}

export interface RoomTurns {
  /** The owner's override for this bot in this thread, or null. */
  override(threadId: string, botId: string): StoredOverride | null;
  /** Every override in the thread, as the owner's view shows them. */
  overrides(threadId: string, pool: PoolResponse): RoomOverrideView[];
  /** Sets (or, with null, clears) the override; one `person` ModelChange
   * of scope `thread` when it changed. `selection` is already checked. */
  setOverride(threadId: string, botId: string, selection: LeadSelection | null, actor: string): void;
  /** What this bot's next turn in the thread runs on. */
  plan(threadId: string, botId: string, fallback: RoomFallback, leadAsk?: LeadAsk | null): RoomTurnPlan;
  /** The turn is dispatched: its run, created on the plan's selection and
   * moved to running. Null when the plan has no model to freeze (a bot in
   * the choose-a-model state never dispatches). With `ownSession` the run is
   * its own engine session, keyed by its id (P1-22), so two bots in one
   * thread never share a process; without it (the fallback flag) the turn
   * runs in the thread's session as before. */
  start(threadId: string, botId: string, plan: RoomTurnPlan, options?: { ownSession?: boolean }): Run | null;
  /** The turn ended with this outcome. A run no longer running (ended,
   * or interrupted by a restart) stays as it is. `reason` replaces the
   * outcome as the transition's reason. */
  end(runId: string, outcome: string, reason?: string): Run | null;
  /** The frozen selection of this bot's live room turn in the thread. */
  liveSelection(threadId: string, botId: string): ModelSelection | null;
}

interface OverrideRow {
  selection_json: string;
  set_by: string;
  set_at: number;
}

export function createRoomTurns(deps: { db: DatabaseSync; runs: RunStore; ledger: ModelChangeLedger; now?: () => number;
  /** A lead's ask reached its run (1b-04), in the run's transaction. */
  askStarted?: (askNodeId: string, runId: string) => void; }): RoomTurns {
  const { db, runs, ledger } = deps;
  const now = deps.now ?? Date.now;

  function override(threadId: string, botId: string): StoredOverride | null {
    const row = db.prepare("SELECT selection_json, set_by, set_at FROM room_thread_overrides WHERE thread_id = ? AND bot_id = ?").get(threadId, botId) as OverrideRow | undefined;
    return row ? { selection: JSON.parse(row.selection_json) as LeadSelection, setBy: row.set_by, setAt: Number(row.set_at) } : null;
  }

  return {
    override,
    overrides(threadId, pool) {
      const rows = db.prepare("SELECT bot_id, selection_json, set_at FROM room_thread_overrides WHERE thread_id = ? ORDER BY set_at, bot_id").all(threadId) as unknown as (OverrideRow & { bot_id: string })[];
      return rows.map((row) => {
        const selection = JSON.parse(row.selection_json) as LeadSelection;
        const entry = entryOf(pool, selection);
        return {
          botId: row.bot_id,
          selection,
          poolStatus: entry?.status ?? "not_in_pool",
          available: whyNotUsable(entry) === null,
          setAt: Number(row.set_at),
        };
      });
    },
    setOverride(threadId, botId, selection, actor) {
      const next = selection ? clean(selection) : null;
      inTransaction(db, () => {
        const before = override(threadId, botId)?.selection ?? null;
        if (JSON.stringify(before) === JSON.stringify(next)) return;
        if (next) {
          db.prepare(`INSERT INTO room_thread_overrides (thread_id, bot_id, selection_json, set_by, set_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (thread_id, bot_id) DO UPDATE SET selection_json = excluded.selection_json, set_by = excluded.set_by, set_at = excluded.set_at`)
            .run(threadId, botId, JSON.stringify(next), actor, now());
        } else {
          db.prepare("DELETE FROM room_thread_overrides WHERE thread_id = ? AND bot_id = ?").run(threadId, botId);
        }
        ledger.append([{ scope: "thread", scopeId: threadScopeId(botId, threadId), from: before, to: next, source: "person", actor, reason: null, runId: null }]);
      });
    },
    plan(threadId, botId, fallback, leadAsk) {
      return resolveRoomTurn({ override: override(threadId, botId)?.selection ?? null, leadAsk: leadAsk ?? null, fallback });
    },
    start(threadId, botId, plan, options) {
      if (!plan.selection.instanceId || !plan.selection.model) return null;
      return inTransaction(db, () => {
        const run = runs.create({
          kind: "room_turn",
          requested: plan.selection,
          selectionSource: plan.source,
          botId,
          threadId,
          ...(options?.ownSession ? { ownSession: true } : {}),
          ...(plan.routeDecisionId ? { routeDecisionId: plan.routeDecisionId } : {}),
          ...(plan.reason ? { reason: plan.reason } : {}),
          ...(plan.risk ? { risk: plan.risk } : {}),
          ...(plan.fixesRunId ? { fixesRunId: plan.fixesRunId } : {}),
        });
        if (plan.askNodeId) {
          if (!deps.askStarted) throw new Error(`room run for ask ${plan.askNodeId}: nothing records the ask's run`);
          deps.askStarted(plan.askNodeId, run.id);
        }
        return runs.transition(run.id, "running");
      });
    },
    end(runId, outcome, reason) {
      const run = runs.get(runId);
      if (!run || run.status !== "running") return run;
      const { status, failureClass } = roomRunEnd(outcome);
      return runs.transition(runId, status, { reason: reason ?? outcome, ...(failureClass ? { failureClass } : {}) });
    },
    liveSelection(threadId, botId) {
      const run = runs.liveRunFor(threadId, botId);
      if (!run || run.kind !== "room_turn") return null;
      const { frozen: _frozen, ...requested } = run.requested;
      return clean(requested);
    },
  };
}
