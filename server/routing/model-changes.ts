// The ModelChange ledger (P1-09, model-routing summary 7): every change of a
// bot's, a thread's or the workspace's model selection is one append-only
// row saying where it came from (a person, the lead, the router, recovery,
// escalation, heal, a migration or a policy).
//
// This module is the single writer. The store's thread model setters
// (switchTaskModel, followBotModel) are called from here only, a bot
// default written through `patchBot` goes through `patchBot` here, and every
// other model setter runs inside `change`, which compares the selections
// before and after and records one row per scope that changed: never zero,
// never two. A test fails when another file calls those setters, or hands
// the store's patchBot a modelSelection.
//
// While the routing spine is off there is no hattera.db: the setters run
// exactly as before and nothing is recorded. The store write comes first; a
// row that cannot be written is logged, recorded in the spine's health
// (a "may" failure), and never undoes or fails the change
// a person or the runtime made.
//
// The v1 import (run at every spine start, keyed by scope and id, so each
// choice is imported once) turns each bot default, each thread's own model
// and the workspace default into a pool entry if missing and one `migration`
// row with no `from` and the import time: who chose it, and when, is not
// known, and is never guessed. A thread whose last row is that import reads
// as `legacy-unknown`.
import type { DatabaseSync } from "node:sqlite";

import { ulid } from "../hdb/ulid.ts";
import type { ModelSelection } from "../contracts.ts";
import type { BotRecord, Store } from "../store.ts";
import type { PoolStore } from "./pool.ts";
import { recordSpineFailure, recordSpineSuccess } from "./spine-health.ts";
import { inTransaction } from "./transaction.ts";

export type ModelChangeScope = "run" | "thread" | "bot" | "workspace" | "lead";
export type ModelChangeSource = "person" | "lead" | "router" | "recovery" | "escalation" | "heal" | "migration" | "policy";

/** The selection fields a change records, in a fixed order. */
export type RecordedSelection = Pick<ModelSelection, "instanceId" | "model" | "effort" | "variant">;

export interface ModelChange {
  id: string;
  at: number;
  scope: ModelChangeScope;
  /** A bot id, `botId/threadId` for a thread, `default` or `new-bot-default`
   * for the workspace, `selection` or `backup-N` (N from 1) for the lead, a
   * run id. */
  scopeId: string;
  from: RecordedSelection | null;
  to: RecordedSelection | null;
  source: ModelChangeSource;
  /** A person, a bot id, or the system component that made the change. */
  actor: string;
  reason: string | null;
  runId: string | null;
}

export type NewModelChange = Omit<ModelChange, "id" | "at">;

/** Who changes a selection, and why. */
export interface ChangeOrigin {
  source: ModelChangeSource;
  actor: string;
  reason?: string;
  runId?: string;
}

/** What v1 holds, read at import. `bots` is the store's own list. */
export interface V1ModelState {
  bots: readonly Pick<BotRecord, "id" | "modelSelection" | "tasks">[];
  workspaceDefault?: ModelSelection;
  newBotDefault?: ModelSelection;
}

export const V1_IMPORT_ACTOR = "v1-import";
const IMPORT_REASON = "state found at import";

export interface ModelChangeLedger {
  append(changes: readonly NewModelChange[]): ModelChange[];
  /** Every row, oldest first, optionally for one scope. */
  list(filter?: { scope?: ModelChangeScope; scopeId?: string }): ModelChange[];
  /** Where the current selection of a scope came from: the last row's
   * source, `legacy-unknown` for a thread whose last row is the v1 import,
   * or null when nothing is recorded. */
  selectionSource(scope: ModelChangeScope, scopeId: string): ModelChangeSource | "legacy-unknown" | null;
  /** The v1 import. Idempotent; returns the rows it added. */
  importV1(state: V1ModelState, pool: Pick<PoolStore, "addMigrated">): ModelChange[];
}

export const threadScopeId = (botId: string, threadId: string): string => `${botId}/${threadId}`;
/** The lead's constant selection, and each position of its backup list. */
export const LEAD_SELECTION_SCOPE_ID = "selection";
export const leadBackupScopeId = (index: number): string => `backup-${index + 1}`;

function recorded(selection: ModelSelection | null | undefined): RecordedSelection | null {
  if (!selection?.instanceId || !selection.model) return null;
  return {
    instanceId: selection.instanceId,
    model: selection.model,
    ...(selection.effort !== undefined ? { effort: selection.effort } : {}),
    ...(selection.variant !== undefined ? { variant: selection.variant } : {}),
  };
}

interface ChangeRow {
  id: string;
  at: number;
  scope: ModelChangeScope;
  scope_id: string;
  from_json: string | null;
  to_json: string | null;
  source: ModelChangeSource;
  actor: string;
  reason: string | null;
  run_id: string | null;
}

function toChange(row: ChangeRow): ModelChange {
  return {
    id: row.id,
    at: Number(row.at),
    scope: row.scope,
    scopeId: row.scope_id,
    from: row.from_json === null ? null : JSON.parse(row.from_json) as RecordedSelection,
    to: row.to_json === null ? null : JSON.parse(row.to_json) as RecordedSelection,
    source: row.source,
    actor: row.actor,
    reason: row.reason,
    runId: row.run_id,
  };
}

export function createModelChangeLedger(hdb: { db: DatabaseSync }, now: () => number = Date.now): ModelChangeLedger {
  const { db } = hdb;

  function append(changes: readonly NewModelChange[]): ModelChange[] {
    if (!changes.length) return [];
    return inTransaction(db, () => changes.map((change) => {
      const at = now();
      const id = ulid(at);
      db.prepare("INSERT INTO model_changes (id, at, scope, scope_id, from_json, to_json, source, actor, reason, run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        id, at, change.scope, change.scopeId,
        change.from === null ? null : JSON.stringify(recorded(change.from)),
        change.to === null ? null : JSON.stringify(recorded(change.to)),
        change.source, change.actor, change.reason, change.runId,
      );
      return toChange(db.prepare("SELECT * FROM model_changes WHERE id = ?").get(id) as unknown as ChangeRow);
    }));
  }

  const imported = (scope: ModelChangeScope, scopeId: string): boolean =>
    db.prepare("SELECT 1 FROM model_changes WHERE scope = ? AND scope_id = ? AND source = 'migration' AND actor = ?").get(scope, scopeId, V1_IMPORT_ACTOR) !== undefined;

  return {
    append,
    list(filter = {}) {
      const clauses: string[] = [];
      const values: string[] = [];
      if (filter.scope !== undefined) { clauses.push("scope = ?"); values.push(filter.scope); }
      if (filter.scopeId !== undefined) { clauses.push("scope_id = ?"); values.push(filter.scopeId); }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      return (db.prepare(`SELECT * FROM model_changes ${where} ORDER BY rowid`).all(...values) as unknown as ChangeRow[]).map(toChange);
    },
    selectionSource(scope, scopeId) {
      const row = db.prepare("SELECT source, actor FROM model_changes WHERE scope = ? AND scope_id = ? ORDER BY rowid DESC LIMIT 1").get(scope, scopeId) as
        { source: ModelChangeSource; actor: string } | undefined;
      if (!row) return null;
      return scope === "thread" && row.source === "migration" && row.actor === V1_IMPORT_ACTOR ? "legacy-unknown" : row.source;
    },
    importV1(state, pool) {
      const found: { scope: ModelChangeScope; scopeId: string; selection: RecordedSelection }[] = [];
      const add = (scope: ModelChangeScope, scopeId: string, selection: ModelSelection | null | undefined) => {
        const kept = recorded(selection);
        if (kept) found.push({ scope, scopeId, selection: kept });
      };
      for (const bot of state.bots) {
        add("bot", bot.id, bot.modelSelection);
        for (const task of bot.tasks ?? []) add("thread", threadScopeId(bot.id, task.threadId), task.modelSelection);
      }
      add("workspace", "default", state.workspaceDefault);
      // Saving one default keeps both in step (saveConfig), so a separate
      // new-bot default is a choice of its own only when it differs.
      if (JSON.stringify(recorded(state.newBotDefault)) !== JSON.stringify(recorded(state.workspaceDefault))) add("workspace", "new-bot-default", state.newBotDefault);
      return inTransaction(db, () => {
        for (const { selection } of found) pool.addMigrated({ instanceId: selection.instanceId, model: selection.model, variant: selection.variant ?? "" });
        return append(found.filter(({ scope, scopeId }) => !imported(scope, scopeId)).map(({ scope, scopeId, selection }) => ({
          scope, scopeId, from: null, to: selection, source: "migration", actor: V1_IMPORT_ACTOR, reason: IMPORT_REASON, runId: null,
        })));
      });
    },
  };
}

/** The store's model setters this module wraps, and what it reads. */
export type ModelStore = Pick<Store, "bots" | "switchTaskModel" | "followBotModel" | "patchBot">;

export interface ModelChanges {
  /** Runs `apply`, which must be synchronous, and records one row per
   * bot, thread or workspace selection it changed. */
  change<T>(origin: ChangeOrigin, apply: () => T): T;
  /** Store.switchTaskModel, recorded. */
  switchThreadModel(origin: ChangeOrigin, ...args: Parameters<Store["switchTaskModel"]>): ReturnType<Store["switchTaskModel"]>;
  /** Store.followBotModel, recorded. */
  followBot(origin: ChangeOrigin, ...args: Parameters<Store["followBotModel"]>): ReturnType<Store["followBotModel"]>;
  /** Store.patchBot, recorded: the one way to write a bot's default model
   * with a patch (a bot PATCH from a person, the hosted reconcile). */
  patchBot(origin: ChangeOrigin, ...args: Parameters<Store["patchBot"]>): ReturnType<Store["patchBot"]>;
}

type Snapshot = Map<string, { scope: ModelChangeScope; scopeId: string; selection: RecordedSelection | null }>;

export function createModelChanges(deps: {
  store: ModelStore;
  workspaceDefault: () => ModelSelection | undefined;
  /** The spine's ledger, or null while the spine is off. */
  ledger: () => ModelChangeLedger | null;
}): ModelChanges {
  const { store } = deps;

  function snapshot(): Snapshot {
    const seen: Snapshot = new Map();
    const put = (scope: ModelChangeScope, scopeId: string, selection: ModelSelection | null | undefined) =>
      seen.set(`${scope}\u0000${scopeId}`, { scope, scopeId, selection: recorded(selection) });
    for (const bot of store.bots) {
      put("bot", bot.id, bot.modelSelection);
      for (const task of bot.tasks ?? []) put("thread", threadScopeId(bot.id, task.threadId), task.modelSelection);
    }
    put("workspace", "default", deps.workspaceDefault());
    return seen;
  }

  // A change inside another is recorded once, by the outer one.
  let depth = 0;

  function change<T>(origin: ChangeOrigin, apply: () => T): T {
    const ledger = deps.ledger();
    if (!ledger || depth > 0) return apply();
    const before = snapshot();
    depth += 1;
    let result: T;
    try {
      result = apply();
    } finally {
      depth -= 1;
    }
    try {
      const rows: NewModelChange[] = [];
      for (const [key, after] of snapshot()) {
        const from = before.get(key)?.selection ?? null;
        // A bot or thread created by `apply` has no earlier choice to change.
        if (!before.has(key) || JSON.stringify(from) === JSON.stringify(after.selection)) continue;
        rows.push({ scope: after.scope, scopeId: after.scopeId, from, to: after.selection, source: origin.source, actor: origin.actor, reason: origin.reason ?? null, runId: origin.runId ?? null });
      }
      ledger.append(rows);
      recordSpineSuccess("model-change");
    } catch (error) {
      // May: the change itself is applied (bots.json); only its ledger row
      // is missing. Recorded in the spine's health so the owner sees it.
      const message = `could not record a ${origin.source} model change: ${error instanceof Error ? error.message : String(error)}`;
      recordSpineFailure("model-change", "may", message);
      console.error(`[routing-spine] ${message}`);
    }
    return result;
  }

  return {
    change,
    switchThreadModel: (origin, ...args) => change(origin, () => store.switchTaskModel(...args)),
    followBot: (origin, ...args) => change(origin, () => store.followBotModel(...args)),
    patchBot: (origin, ...args) => change(origin, () => store.patchBot(...args)),
  };
}
