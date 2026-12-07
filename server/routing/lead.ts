// The lead's backup list in action (P1-17, invariant 3, owner question 15).
//
// Before each turn of a bot that serves the lead role, once the owner has set
// the lead's constant selection:
// - the constant runs when its engine is ready, the pool offers it and its
//   account is not limited;
// - otherwise the first backup, in the owner's order, that is ready and not
//   limited runs instead: one `recovery` ModelChange of scope `lead` (scope
//   id `turn`) and one notice line in the lead's thread;
// - when the constant can run again (its reset passed, or its engine is
//   back), the turn runs on it again, with one more row and one more line;
// - with no backup that can run, no turn starts: the owner gets one notice
//   with the reset time, once per wait.
//
// The backup list is the owner's: nothing here edits it. The bot's own
// fallback chain and automatic recovery are never consulted for the lead
// (the runtime skips them for a turn the spine selects). The selection
// applies to the turn only; the bot's and the thread's stored models stay.
import type { LeadSelection, PoolResponse } from "../../shared/routing.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { ModelChangeLedger, RecordedSelection } from "./model-changes.ts";
import type { QuotaLedger } from "./quota.ts";
import { LEAD_ROLE, type RoleReadContext, type RoleStore } from "./roles.ts";

/** The ModelChange scope id for the selection the lead's turns run on. */
export const LEAD_TURN_SCOPE_ID = "turn";
const ACTOR = "lead-backup";

/** Why a selection cannot run a lead turn now; `until` when a limit says
 * when it lifts. */
export interface Blocked {
  why: string;
  until: number | null;
}

/** What a lead turn runs on, or why it waits. `notice` is the one line the
 * owner reads in the lead's thread, only when something changed. */
export type LeadTurn =
  | { kind: "run"; selection: ModelSelection; notice: string | null }
  | { kind: "wait"; until: number | null; error: string; notice: string | null };

export interface LeadPlanInput {
  constant: LeadSelection;
  backups: readonly LeadSelection[];
  /** The selection the last lead turn ran on; null for the constant. */
  inUse: LeadSelection | null;
  blocked(selection: LeadSelection): Blocked | null;
}

export type LeadPlan =
  | { kind: "run"; selection: LeadSelection; backup: number | null; switched: boolean; constantBlocked: Blocked | null }
  | { kind: "wait"; until: number | null; constantBlocked: Blocked };

const same = (a: LeadSelection | null, b: LeadSelection | null): boolean =>
  a !== null && b !== null && a.instanceId === b.instanceId && a.model === b.model && (a.variant ?? "") === (b.variant ?? "") && a.effort === b.effort;

/** The constant when it can run, else the first backup that can. Pure. */
export function planLeadTurn(input: LeadPlanInput): LeadPlan {
  const inUse = input.inUse ?? input.constant;
  const constantBlocked = input.blocked(input.constant);
  if (!constantBlocked) return { kind: "run", selection: input.constant, backup: null, switched: !same(inUse, input.constant), constantBlocked: null };
  const index = input.backups.findIndex((backup) => input.blocked(backup) === null);
  if (index < 0) {
    const resets = [constantBlocked, ...input.backups.map((backup) => input.blocked(backup))].map((blocked) => blocked?.until ?? null).filter((until): until is number => until !== null);
    return { kind: "wait", until: constantBlocked.until ?? (resets.length ? Math.min(...resets) : null), constantBlocked };
  }
  const backup = input.backups[index]!;
  return { kind: "run", selection: backup, backup: index, switched: !same(inUse, backup), constantBlocked };
}

const recorded = (selection: LeadSelection): RecordedSelection => ({
  instanceId: selection.instanceId,
  model: selection.model,
  ...(selection.variant ? { variant: selection.variant } : {}),
  ...(selection.effort ? { effort: selection.effort } : {}),
});
const turnSelection = (selection: LeadSelection): ModelSelection => ({
  instanceId: selection.instanceId,
  model: selection.model,
  ...(selection.variant ? { variant: selection.variant } : {}),
  ...(selection.effort ? { effort: selection.effort } : {}),
});
const named = (selection: LeadSelection) => `${selection.instanceId} · ${selection.model}`;
const at = (until: number | null) => (until === null ? "an unknown time (a new allowance read or a run that succeeds there lifts it)" : new Date(until).toISOString());

export interface LeadTurns {
  /** Whether this bot's turns run on the lead's selection: it serves the
   * lead role and the owner set the selection. */
  routes(botId: string, context: RoleReadContext): boolean;
  /** The selection for this bot's next turn, or null when the bot is not
   * the lead or the owner set no lead selection. Records a switch. */
  forTurn(botId: string, pool: PoolResponse, context: RoleReadContext): LeadTurn | null;
}

export function createLeadTurns(deps: {
  roles: Pick<RoleStore, "get" | "lead">;
  quota: Pick<QuotaLedger, "headroom">;
  modelChanges: Pick<ModelChangeLedger, "append" | "list">;
}): LeadTurns {
  // The wait the owner was last told about, so a wait says so once.
  let noticedWait: string | null = null;

  const constantOf = (pool: PoolResponse) => deps.roles.lead(pool);
  const isLead = (botId: string, context: RoleReadContext) => deps.roles.get(LEAD_ROLE, context)?.bots.includes(botId) === true;

  function blockedIn(pool: PoolResponse): (selection: LeadSelection) => Blocked | null {
    return (selection) => {
      const entry = pool.entries.find((candidate) => candidate.instanceId === selection.instanceId && candidate.model === selection.model && candidate.variant === (selection.variant ?? ""));
      if (!entry || entry.status !== "in_pool") return { why: "it is not in the model pool", until: null };
      if (!entry.available) return { why: entry.unavailableReason ?? "it cannot run now", until: null };
      const headroom = deps.quota.headroom(selection.instanceId, { purpose: "lead" });
      if (headroom.status === "limited") return { why: `its account is out of quota until ${at(headroom.until)}`, until: headroom.until };
      return null;
    };
  }

  return {
    routes(botId, context) {
      return isLead(botId, context) && constantOf({ version: 0, tiers: [], entries: [] }).selection !== null;
    },
    forTurn(botId, pool, context) {
      if (!isLead(botId, context)) return null;
      const lead = constantOf(pool);
      if (!lead.selection) return null;
      const { poolStatus: _status, available: _available, ...constant } = lead.selection;
      const backups = lead.backups.map(({ poolStatus: _s, available: _a, ...backup }) => backup);
      const last = deps.modelChanges.list({ scope: "lead", scopeId: LEAD_TURN_SCOPE_ID }).at(-1)?.to ?? null;
      const plan = planLeadTurn({ constant, backups, inUse: last, blocked: blockedIn(pool) });
      if (plan.kind === "wait") {
        const key = `${plan.until}`;
        const notice = noticedWait === key ? null
          : `The lead's model (${named(constant)}) cannot run: ${plan.constantBlocked.why}. No backup can run${backups.length ? "" : " (the backup list is empty)"}, so the lead waits until ${at(plan.until)}.`;
        noticedWait = key;
        return { kind: "wait", until: plan.until, notice, error: `The lead waits until ${at(plan.until)}: its model and every backup are out of quota or not ready.` };
      }
      noticedWait = null;
      let notice: string | null = null;
      if (plan.switched) {
        const from = last ?? recorded(constant);
        const reason = plan.backup === null
          ? `the lead's model can run again`
          : `the lead's model cannot run: ${plan.constantBlocked!.why}`;
        deps.modelChanges.append([{ scope: "lead", scopeId: LEAD_TURN_SCOPE_ID, from, to: recorded(plan.selection), source: "recovery", actor: ACTOR, reason, runId: null }]);
        notice = plan.backup === null
          ? `The lead's model (${named(constant)}) can run again; the lead is back on it.`
          : `The lead's model (${named(constant)}) cannot run: ${plan.constantBlocked!.why}. The lead runs on backup ${plan.backup + 1} (${named(plan.selection)}) until it can.`;
      }
      return { kind: "run", selection: turnSelection(plan.selection), notice };
    },
  };
}
