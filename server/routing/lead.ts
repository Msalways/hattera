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
// - with no backup that can run, while a limit of one of them ends by itself,
//   no turn starts: the owner gets one notice with the reset time, once per
//   wait;
// - with nothing worth waiting for (the yes to an account taken back, a
//   sign-in gone, a model removed), the conversation's model is chosen by the
//   router, as any other bot's is (session-models.ts), until one of the
//   owner's can run again. The owner reads why once.
//
// The switch back does not wait for the lead's next turn: while the lead runs
// on a backup, a durable timer (P2-10) is set to the constant's reset, so the
// move back is recorded at the reset, after a restart too. Its notice is
// posted with the lead's next turn.
//
// The backup list is the owner's: nothing here edits it. The bot's own
// fallback chain and automatic recovery are never consulted for the lead
// (the runtime skips them for a turn the spine selects). The selection
// applies to the turn only; the bot's and the thread's stored models stay.
import type { LeadSelection, PoolResponse } from "../../shared/routing.ts";
import type { ModelSelection } from "../../shared/wire.ts";
import type { ModelChangeLedger, RecordedSelection } from "./model-changes.ts";
import type { QuotaLedger } from "./quota.ts";
import { entryOf, whyNotUsable } from "./usable.ts";
import { LEAD_ROLE, type RoleReadContext, type RoleStore } from "./roles.ts";

/** The ModelChange scope id for the selection the lead's turns run on. */
export const LEAD_TURN_SCOPE_ID = "turn";
const ACTOR = "lead-backup";

/** Why a selection cannot run a lead turn now; `until` when a limit says
 * when it lifts. */
export interface Blocked {
  why: string;
  until: number | null;
  /** A usage limit, which ends by itself; nothing else is waited for. */
  limit: boolean;
}

/** What a lead turn runs on, or why it waits. `notice` is the one line the
 * owner reads in the lead's thread, only when something changed. */
export type LeadTurn =
  | { kind: "run"; selection: ModelSelection; notice: string | null }
  | { kind: "choose"; notice: string | null }
  | { kind: "wait"; until: number | null; error: string; notice: string | null };

/** No lead turn can start: the lead's model and every backup are blocked.
 * Not a store failure: the turn does not run, and its conversation reads
 * `message` (and `notice`, once per wait). */
export class LeadWaitError extends Error {
  readonly notice: string | null;
  constructor(message: string, notice: string | null) {
    super(message);
    this.name = "LeadWaitError";
    this.notice = notice;
  }
}

export interface LeadPlanInput {
  constant: LeadSelection;
  backups: readonly LeadSelection[];
  /** The selection the last lead turn ran on; null for the constant. */
  inUse: LeadSelection | null;
  blocked(selection: LeadSelection): Blocked | null;
}

export type LeadPlan =
  | { kind: "run"; selection: LeadSelection; backup: number | null; switched: boolean; constantBlocked: Blocked | null }
  | { kind: "choose"; constantBlocked: Blocked }
  | { kind: "wait"; until: number | null; constantBlocked: Blocked };

const same = (a: LeadSelection | null, b: LeadSelection | null): boolean =>
  a !== null && b !== null && a.instanceId === b.instanceId && a.model === b.model && (a.variant ?? "") === (b.variant ?? "") && a.effort === b.effort;

/** The constant when it can run, else the first backup that can; else a wait
 * when a limit of one of them ends by itself, and the router's choice when
 * none does. Pure. */
export function planLeadTurn(input: LeadPlanInput): LeadPlan {
  const inUse = input.inUse ?? input.constant;
  const constantBlocked = input.blocked(input.constant);
  if (!constantBlocked) return { kind: "run", selection: input.constant, backup: null, switched: !same(inUse, input.constant), constantBlocked: null };
  const index = input.backups.findIndex((backup) => input.blocked(backup) === null);
  if (index < 0) {
    const all = [constantBlocked, ...input.backups.flatMap((backup) => input.blocked(backup) ?? [])];
    if (!all.some((blocked) => blocked.limit)) return { kind: "choose", constantBlocked };
    const resets = all.map((blocked) => blocked.until).filter((until): until is number => until !== null);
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
  /** The switch-back timer fired: when the lead runs on a backup and its
   * own model can run now, it moves back (one ModelChange row). Returns
   * whether it moved. */
  switchBack(pool: PoolResponse): boolean;
}

/** The durable timer for the lead's switch back (P2-10). */
export interface SwitchBackTimer {
  at(until: number): void;
  cancel(): void;
}

export function createLeadTurns(deps: {
  roles: Pick<RoleStore, "get" | "lead" | "leadAccounts">;
  quota: Pick<QuotaLedger, "headroom">;
  modelChanges: Pick<ModelChangeLedger, "append" | "list">;
  switchBack?: SwitchBackTimer;
}): LeadTurns {
  // The wait, or the reason for choosing, that the owner was last told about,
  // so each says so once.
  let noticedWait: string | null = null;
  // A move back the timer recorded, said with the lead's next turn.
  let backNotice: string | null = null;

  const lastInUse = () => deps.modelChanges.list({ scope: "lead", scopeId: LEAD_TURN_SCOPE_ID }).at(-1)?.to ?? null;
  const backText = (constant: LeadSelection) => `The lead's model (${named(constant)}) can run again; the lead is back on it.`;
  const strip = (lead: ReturnType<RoleStore["lead"]>) => {
    const { poolStatus: _status, available: _available, ...constant } = lead.selection!;
    return { constant, backups: lead.backups.map(({ poolStatus: _s, available: _a, ...backup }) => backup) };
  };

  const constantOf = (pool: PoolResponse) => deps.roles.lead(pool);
  const isLead = (botId: string, context: RoleReadContext) => deps.roles.get(LEAD_ROLE, context)?.bots.includes(botId) === true;

  function blockedIn(pool: PoolResponse): (selection: LeadSelection) => Blocked | null {
    return (selection) => {
      const why = whyNotUsable(entryOf(pool, selection));
      if (why !== null) return { why, until: null, limit: false };
      const headroom = deps.quota.headroom(selection.instanceId, { purpose: "lead" });
      if (headroom.status === "limited") return { why: `its account is out of quota until ${at(headroom.until)}`, until: headroom.until, limit: true };
      return null;
    };
  }

  return {
    routes(botId, context) {
      return isLead(botId, context) && deps.roles.leadAccounts().length > 0;
    },
    forTurn(botId, pool, context) {
      if (!isLead(botId, context)) return null;
      const lead = constantOf(pool);
      if (!lead.selection) return null;
      const { constant, backups } = strip(lead);
      const last = lastInUse();
      const plan = planLeadTurn({ constant, backups, inUse: last, blocked: blockedIn(pool) });
      if (plan.kind === "choose") {
        const key = `choose: ${plan.constantBlocked.why}`;
        const notice = noticedWait === key ? null
          : `The lead's model (${named(constant)}) cannot run: ${plan.constantBlocked.why}. No backup can run${backups.length ? "" : " (the backup list is empty)"}, so Hattera chooses the model of this conversation until one of them can.`;
        noticedWait = key;
        return { kind: "choose", notice };
      }
      if (plan.kind === "wait") {
        const key = `${plan.until}`;
        const notice = noticedWait === key ? null
          : `The lead's model (${named(constant)}) cannot run: ${plan.constantBlocked.why}. No backup can run${backups.length ? "" : " (the backup list is empty)"}, so the lead waits until ${at(plan.until)}.`;
        noticedWait = key;
        return { kind: "wait", until: plan.until, notice, error: `The lead waits until ${at(plan.until)}: its model and every backup are out of quota or not ready.` };
      }
      noticedWait = null;
      // On a backup until the constant's reset: the timer moves it back then.
      if (plan.backup !== null && plan.constantBlocked?.until != null) deps.switchBack?.at(plan.constantBlocked.until);
      if (plan.backup === null) deps.switchBack?.cancel();
      let notice: string | null = backNotice;
      backNotice = null;
      if (plan.switched) {
        const from = last ?? recorded(constant);
        const reason = plan.backup === null
          ? `the lead's model can run again`
          : `the lead's model cannot run: ${plan.constantBlocked!.why}`;
        deps.modelChanges.append([{ scope: "lead", scopeId: LEAD_TURN_SCOPE_ID, from, to: recorded(plan.selection), source: "recovery", actor: ACTOR, reason, runId: null }]);
        notice = plan.backup === null
          ? backText(constant)
          : `The lead's model (${named(constant)}) cannot run: ${plan.constantBlocked!.why}. The lead runs on backup ${plan.backup + 1} (${named(plan.selection)}) until it can.`;
      }
      return { kind: "run", selection: turnSelection(plan.selection), notice };
    },
    switchBack(pool) {
      const lead = constantOf(pool);
      if (!lead.selection) return false;
      const { constant } = strip(lead);
      const last = lastInUse();
      if (last === null || same(last, constant)) return false;
      const blocked = blockedIn(pool)(constant);
      if (blocked) {
        // Still blocked at the reset (a later one, or no longer known): wait
        // for the new reset, or for the lead's next turn to see it.
        if (blocked.until !== null) deps.switchBack?.at(blocked.until);
        return false;
      }
      deps.modelChanges.append([{ scope: "lead", scopeId: LEAD_TURN_SCOPE_ID, from: last, to: recorded(constant), source: "recovery", actor: ACTOR, reason: "the lead's model can run again", runId: null }]);
      backNotice = backText(constant);
      return true;
    },
  };
}
