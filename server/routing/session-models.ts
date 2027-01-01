// Every session gets its own model (A6, owner-questions A5, 2026-12-08).
//
// With the routing spine on, no bot has a fixed model. A run (a delegation,
// a lead's ask) carries its own frozen selection already. The sessions no
// run holds get theirs here, one per bot and thread:
// - a person's direct chat with a bot: the router picks at the thread's
//   first turn, as normal work of the bot's role;
// - a bot's group turn with no owner override and no lead ask: the same
//   pick, for that bot in that thread;
// - a job another bot handed over, or one a bot took over itself out of a
//   group (server/job-threads.ts): the pick for how hard the work was said
//   to be, made as it is sent. Whatever the bot's role, with or without one.
//
// Rules:
// - The pick is frozen: written once (source `router`, with its route
//   decision), then read by every later turn, a resume included, however the
//   pool's ranking moves. Only the owner's switch replaces it (`person`).
// - Each write is one ModelChange of scope `thread` (scope id
//   `botId/threadId`), in the same transaction.
// - A bot with no role routes as the general role (GENERAL_ROLE, data in
//   hattera.db). A bot with several roles routes as the one whose default
//   tier is cheapest. The role says what the work needs, not how strong a
//   model takes it: a chat is normal work (router.ts).
// - The bot's own model (bots.json) is never read or written here. When the
//   router cannot pick, the caller's turn fails and says why.
// - The lead is not routed here: it keeps its constant selection (lead.ts).
import type { DatabaseSync } from "node:sqlite";

import type { ApprovalMode } from "../../shared/approval-mode.ts";
import type { LeadSelection, Level, RolePolicy } from "../../shared/routing.ts";
import { threadScopeId, type ModelChangeLedger } from "./model-changes.ts";
import { GENERAL_ROLE } from "./roles.ts";
import type { RouteDecisionStore } from "./route-decisions.ts";
import { decide, type Decided, type RouteProfile, type RouteRefusalCode, type RouterWorld } from "./router.ts";
import { inTransaction } from "./transaction.ts";

export type ThreadSelectionSource = "router" | "person";

/** One bot's frozen selection in one thread. */
export interface ThreadSelection {
  selection: LeadSelection;
  source: ThreadSelectionSource;
  /** The router's decision, for a `router` pick. */
  routeDecisionId: string | null;
  setBy: string;
  setAt: number;
}

/** The ModelChange actor of a router pick. */
export const SESSION_MODEL_ACTOR = "session-model";

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/** What a refused session route says: the router's code and words, the role
 * it routed as, and how many pool entries it could not use now (signed
 * out, limited...; none when the pool holds nothing for the role, the
 * entries the owner removed left out). */
export type SessionRefusal = { ok: false; error: string; code: RouteRefusalCode | "no-role" | "needs-yes" | "owner-level"; roleId: string | null; excluded: number };

/** The router could not pick a model for a session: the pool has nothing
 * that can serve the bot's role now (or there is no role to route it as).
 * hattera.db answered every read, so this is the router's answer, not a
 * store failure (SpineStoreError): the caller says what is missing and where
 * the owner fixes it, and the spine's health is left alone. */
export class RouteRefusedError extends Error {
  readonly code: SessionRefusal["code"];
  readonly roleId: string | null;
  /** The router's own words. */
  readonly reason: string;
  /** Pool entries the router excluded for the role (signed out, limited...). */
  readonly excluded: number;
  constructor(refusal: SessionRefusal) {
    super(`could not pick a model for this conversation: ${refusal.error}`);
    this.name = "RouteRefusedError";
    this.code = refusal.code;
    this.roleId = refusal.roleId;
    this.reason = refusal.error;
    this.excluded = refusal.excluded;
  }
}

/** The role a bot's own sessions route by: the one it serves (of several,
 * the first by name); none, the general role. It says what the bot's work
 * needs, not how hard a chat is. Pure. */
export function sessionRoleFor(botId: string, roles: readonly RolePolicy[]): Parsed<RolePolicy> {
  const served = roles.filter((role) => role.bots.includes(botId)).sort((a, b) => (a.roleId < b.roleId ? -1 : 1))[0];
  if (served) return { ok: true, value: served };
  const general = roles.find((role) => role.roleId === GENERAL_ROLE);
  return general ? { ok: true, value: general } : { ok: false, error: `the bot serves no role and there is no ${GENERAL_ROLE} role to route it as` };
}

/** What was said of a job's work when it was handed over. `judged`: another
 * bot gets the result, reads it and can send it back harder, so easy work may
 * go to an easy model. */
export type JobProfile = Pick<RouteProfile, "level" | "levelReason" | "judged" | "openPoints">;

/** The router's top candidate for a bot's own session; `job`, for a job's.
 * Pure. */
export function routeSession(world: RouterWorld, roles: readonly RolePolicy[], botId: string, job?: JobProfile): Extract<Decided, { ok: true }> | SessionRefusal {
  const role = sessionRoleFor(botId, roles);
  if (!role.ok) return { ok: false, error: role.error, code: "no-role", roleId: null, excluded: 0 };
  // A chat is normal work, whatever the level of the bot's role, and how work
  // that was handed out turned out says nothing of it.
  const decided = decide(job ? world : { ...world, learned: undefined }, { role: { ...role.value, level: null }, ...(job ? { profile: job } : {}), requestedBy: { kind: "system", component: SESSION_MODEL_ACTOR }, requesterVendor: null });
  // An entry the owner removed is not in the pool: only the others count as
  // models the router had and could not use now.
  return decided.ok ? decided : { ok: false, error: decided.error, code: decided.code, roleId: role.value.roleId,
    excluded: decided.excluded.filter((excluded) => excluded.code !== "removed").length };
}

/** The router's choice for a routine's work at the level its owner chose: a
 * model of that level that can run this bot now, or the reason there is none.
 * Pure. */
export function routeAtLevel(world: RouterWorld, roles: readonly RolePolicy[], botId: string, level: Level, approvalMode: ApprovalMode): Extract<Decided, { ok: true }> | SessionRefusal {
  const role = sessionRoleFor(botId, roles);
  if (!role.ok) return { ok: false, error: role.error, code: "no-role", roleId: null, excluded: 0 };
  const decided = decide(world, { role: { ...role.value, level: null }, profile: { level, levelBy: "owner", only: true }, constraints: { approvalMode },
    requestedBy: { kind: "system", component: "routine-level" }, requesterVendor: null });
  if (decided.ok) return decided;
  return { ok: false, error: decided.error, code: decided.excluded.some((excluded) => excluded.code === "needs-yes") ? "needs-yes" : decided.code, roleId: role.value.roleId,
    excluded: decided.excluded.filter((excluded) => excluded.code !== "removed").length };
}

/** The selection fields a pick keeps, in a fixed order. */
function clean(selection: LeadSelection): LeadSelection {
  return {
    instanceId: selection.instanceId,
    model: selection.model,
    ...(selection.variant ? { variant: selection.variant } : {}),
    ...(selection.effort ? { effort: selection.effort } : {}),
  };
}

export interface SessionModels {
  get(threadId: string, botId: string): ThreadSelection | null;
  /** Every thread of `botId` with a frozen selection, by thread id. */
  forBot(botId: string): Map<string, ThreadSelection>;
  /** The frozen selection of `botId` in `threadId`. The first call asks
   * `route` and freezes its top candidate (`picked`); a refusal throws a
   * RouteRefusedError with the router's words and freezes nothing. */
  freeze(threadId: string, botId: string, route: () => Extract<Decided, { ok: true }> | SessionRefusal): { thread: ThreadSelection; picked: boolean };
  /** The frozen selection may not be used any more (`why`): the router
   * chooses again, and that is frozen in its place. A refusal throws a
   * RouteRefusedError and changes nothing. */
  chooseAgain(threadId: string, botId: string, route: () => Extract<Decided, { ok: true }> | SessionRefusal, why: string): ThreadSelection;
  /** The owner's switch for this thread: replaces the frozen selection, with
   * one `person` ModelChange when it changed. `selection` is already
   * checked against the pool. */
  setByPerson(threadId: string, botId: string, selection: LeadSelection, actor: string): ThreadSelection;
  /** "Let routing choose" (UI-17): drop the owner's pin, so the router picks
   * this thread's model again at its next turn, with one `person`
   * ModelChange to nothing. Only a pin is dropped: a router pick stays (it
   * is routing's choice already), and false says nothing changed. */
  releaseToRouter(threadId: string, botId: string, actor: string): boolean;
}

interface Row {
  thread_id: string;
  selection_json: string;
  source: ThreadSelectionSource;
  route_decision_id: string | null;
  set_by: string;
  set_at: number;
}

const toSelection = (row: Row): ThreadSelection => ({
  selection: JSON.parse(row.selection_json) as LeadSelection,
  source: row.source,
  routeDecisionId: row.route_decision_id,
  setBy: row.set_by,
  setAt: Number(row.set_at),
});

export function createSessionModels(deps: { db: DatabaseSync; decisions: RouteDecisionStore; ledger: ModelChangeLedger; now?: () => number }): SessionModels {
  const { db, decisions, ledger } = deps;
  const now = deps.now ?? Date.now;

  function get(threadId: string, botId: string): ThreadSelection | null {
    const row = db.prepare("SELECT * FROM thread_selections WHERE thread_id = ? AND bot_id = ?").get(threadId, botId) as Row | undefined;
    return row ? toSelection(row) : null;
  }

  function write(threadId: string, botId: string, thread: ThreadSelection): void {
    db.prepare(`INSERT INTO thread_selections (thread_id, bot_id, selection_json, source, route_decision_id, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (thread_id, bot_id) DO UPDATE SET selection_json = excluded.selection_json, source = excluded.source,
      route_decision_id = excluded.route_decision_id, set_by = excluded.set_by, set_at = excluded.set_at`)
      .run(threadId, botId, JSON.stringify(thread.selection), thread.source, thread.routeDecisionId, thread.setBy, thread.setAt);
  }

  /** The router's choice as this thread's selection, with its decision and
   * one `router` ModelChange. Inside the caller's transaction. */
  function pick(threadId: string, botId: string, decided: Extract<Decided, { ok: true }>, before: ThreadSelection | null, why: string): ThreadSelection {
    const decision = decisions.record(decided.decision);
    const { chosen } = decision;
    const thread: ThreadSelection = {
      selection: clean({ instanceId: chosen.instanceId, model: chosen.model, ...(chosen.variant ? { variant: chosen.variant } : {}) }),
      source: "router",
      routeDecisionId: decision.id,
      setBy: SESSION_MODEL_ACTOR,
      setAt: now(),
    };
    write(threadId, botId, thread);
    ledger.append([{ scope: "thread", scopeId: threadScopeId(botId, threadId), from: before?.selection ?? null, to: thread.selection, source: "router",
      actor: SESSION_MODEL_ACTOR, reason: `${why}the router's first candidate for the ${decision.roleId} role. ${decision.why ?? ""}`.trim(), runId: null }]);
    return thread;
  }

  return {
    get,
    forBot(botId) {
      const rows = db.prepare("SELECT * FROM thread_selections WHERE bot_id = ?").all(botId) as unknown as Row[];
      return new Map(rows.map((row) => [row.thread_id, toSelection(row)]));
    },
    freeze(threadId, botId, route) {
      const frozen = get(threadId, botId);
      if (frozen) return { thread: frozen, picked: false };
      // Routing syncs the pool, so it runs before the write transaction.
      const decided = route();
      if (!decided.ok) throw new RouteRefusedError(decided);
      return inTransaction(db, () => {
        const raced = get(threadId, botId);
        return raced ? { thread: raced, picked: false } : { thread: pick(threadId, botId, decided, null, ""), picked: true };
      });
    },
    chooseAgain(threadId, botId, route, why) {
      const decided = route();
      if (!decided.ok) throw new RouteRefusedError(decided);
      return inTransaction(db, () => pick(threadId, botId, decided, get(threadId, botId), `${why} `));
    },
    setByPerson(threadId, botId, selection, actor) {
      const next = clean(selection);
      return inTransaction(db, () => {
        const before = get(threadId, botId);
        if (before && before.source === "person" && JSON.stringify(before.selection) === JSON.stringify(next)) return before;
        const thread: ThreadSelection = { selection: next, source: "person", routeDecisionId: null, setBy: actor, setAt: now() };
        write(threadId, botId, thread);
        if (JSON.stringify(before?.selection ?? null) !== JSON.stringify(next)) {
          ledger.append([{ scope: "thread", scopeId: threadScopeId(botId, threadId), from: before?.selection ?? null, to: next, source: "person", actor, reason: null, runId: null }]);
        }
        return thread;
      });
    },
    releaseToRouter(threadId, botId, actor) {
      return inTransaction(db, () => {
        const before = get(threadId, botId);
        if (!before || before.source !== "person") return false;
        db.prepare("DELETE FROM thread_selections WHERE thread_id = ? AND bot_id = ?").run(threadId, botId);
        ledger.append([{ scope: "thread", scopeId: threadScopeId(botId, threadId), from: before.selection, to: null, source: "person", actor,
          reason: "the owner let routing choose this conversation's model again", runId: null }]);
        return true;
      });
    },
  };
}
