// Stored choices of a program's own choice (rule 13a). Such a choice names no
// model. Once it is known which one it runs, each stored choice of it becomes
// that model: a bot's and a conversation's by what it last ran as itself, the
// others, and one that never ran, by the account's last run or the program's
// listing, whichever is newer (pool.ts modelOfOwnChoice). That is: the pool's own rows there, and here a bot's, its
// conversations' and backups, the new-bot default, the recovery backup, the
// lead's with its backups, a room's override and a conversation's frozen
// pick. Until it is known, or while a newer listing says another model than
// the last run, they keep running as they are.
//
// A run's requested model and a lead's ask are records of what was asked and
// are never rewritten. Whatever shows a run shows, for one that asked for the
// program's own choice, the model its engine reported (askedFor).
import type { DatabaseSync } from "node:sqlite";

import type { ModelSelection } from "../contracts.ts";
import type { LeadSelection } from "../../shared/routing.ts";
import { LEAD_TURN_SCOPE_ID } from "./lead.ts";
import { LEAD_SELECTION_SCOPE_ID, leadBackupScopeId, threadScopeId, type ChangeOrigin, type ModelChangeLedger, type NewModelChange } from "./model-changes.ts";
import type { OwnChoiceNow, Whose } from "./pool.ts";
import { inTransaction } from "./transaction.ts";

type Choice = Pick<ModelSelection, "instanceId" | "model">;

/** One notice for each model an account's own choice became. */
export const ownChoiceNotice = (instanceId: string, runs: string) => `own-choice:${instanceId}:${runs}`;
export const ownChoiceText = (account: string, name: string, from: "run" | "listing") =>
  `${account} was left to pick the model itself. ${from === "run" ? `It last ran ${name}` : `Its program says that is ${name}`}, so what was set that way is set to ${name} now.`;

export const OWN_CHOICE_ORIGIN: ChangeOrigin = { source: "migration", actor: "own-choice", reason: "the program's own choice, by the model it runs" };

/** The choices kept outside hattera.db: bots.json and the settings. */
export interface OutsideChoices {
  list(): readonly (Choice | null | undefined)[];
  /** Replaces the choices of `from` on the account, each by the model `to`
   * gives for whose it is, recorded; null leaves one as it is. */
  replace(account: string, from: string, to: (whose: Whose) => string | null): void;
}

export interface OwnChoices {
  /** Whether a stored choice names this one. */
  chosen(key: Choice): boolean;
  settle(choices: readonly OwnChoiceNow[]): void;
}

/** What a run asked for, as it is shown: a program's own choice by the model
 * its engine reported for that very run; as recorded while it reported none. */
export const askedFor = <T extends Choice>(requested: T, reported: string | null, isOwnChoice: (key: Choice) => boolean): T =>
  (reported !== null && isOwnChoice(requested) && !isOwnChoice({ instanceId: requested.instanceId, model: reported }) ? { ...requested, model: reported } : requested);
/** The model an engine itself reported for a run; an acknowledged switch only
 * repeats what was asked. */
export const reportedBy = (run: { actualModel: string | null; actualSource: string }): string | null => (run.actualSource === "engine_reported" ? run.actualModel : null);

const names = (choice: Choice | null | undefined, { instanceId, model }: Choice) => choice?.instanceId === instanceId && choice.model === model;

export function createOwnChoices(deps: {
  db: DatabaseSync;
  ledger: Pick<ModelChangeLedger, "append" | "list">;
  outside?: OutsideChoices;
  tell(key: string, message: string): void;
  accountName(instanceId: string): string;
  now?: () => number;
}): OwnChoices {
  const { db, ledger } = deps;
  const lead = () => {
    const row = db.prepare("SELECT selection_json, backups_json FROM lead_selection WHERE id = 1").get() as { selection_json: string | null; backups_json: string };
    return { selection: row.selection_json === null ? null : JSON.parse(row.selection_json) as LeadSelection, backups: JSON.parse(row.backups_json) as LeadSelection[] };
  };
  const perThread = (table: "room_thread_overrides" | "thread_selections", key: Choice) =>
    db.prepare(`SELECT thread_id, bot_id, selection_json FROM ${table} WHERE json_extract(selection_json, '$.instanceId') = ? AND json_extract(selection_json, '$.model') = ?`)
      .all(key.instanceId, key.model) as { thread_id: string; bot_id: string; selection_json: string }[];

  function settleStored({ instanceId, own }: OwnChoiceNow, to: (whose: Whose) => string | null): void {
    const from = { instanceId, model: own };
    const changes: NewModelChange[] = [];
    const swapped = (selection: LeadSelection, scope: "lead" | "thread", scopeId: string, whose: Whose = {}): LeadSelection => {
      const runs = names(selection, from) ? to(whose) : null;
      if (runs === null) return selection;
      const next = { ...selection, model: runs };
      changes.push({ ...OWN_CHOICE_ORIGIN, scope, scopeId, from: selection, to: next, reason: OWN_CHOICE_ORIGIN.reason ?? null, runId: null });
      return next;
    };
    inTransaction(db, () => {
      const { selection, backups } = lead();
      const nextLead = selection && swapped(selection, "lead", LEAD_SELECTION_SCOPE_ID);
      const all = backups.map((backup, index) => swapped(backup, "lead", leadBackupScopeId(index)));
      if (changes.length) {
        // The lead's list names each choice once: a backup that turns out to
        // be a model already there goes.
        const seen = new Set([JSON.stringify(nextLead)]);
        const nextBackups = all.filter((backup) => !seen.has(JSON.stringify(backup)) && seen.add(JSON.stringify(backup)));
        db.prepare("UPDATE lead_selection SET selection_json = ?, backups_json = ? WHERE id = 1").run(nextLead ? JSON.stringify(nextLead) : null, JSON.stringify(nextBackups));
      }
      // What the lead ran on last, so its next turn is no switch.
      const last = ledger.list({ scope: "lead", scopeId: LEAD_TURN_SCOPE_ID }).at(-1)?.to;
      if (last) swapped(last, "lead", LEAD_TURN_SCOPE_ID);
      for (const table of ["room_thread_overrides", "thread_selections"] as const) {
        for (const row of perThread(table, from)) {
          const next = swapped(JSON.parse(row.selection_json) as LeadSelection, "thread", threadScopeId(row.bot_id, row.thread_id), { botId: row.bot_id, threadId: row.thread_id });
          db.prepare(`UPDATE ${table} SET selection_json = ? WHERE thread_id = ? AND bot_id = ?`).run(JSON.stringify(next), row.thread_id, row.bot_id);
        }
      }
      ledger.append(changes);
    });
  }

  return {
    chosen(key) {
      const { selection, backups } = lead();
      return [selection, ...backups, ...deps.outside?.list() ?? []].some((choice) => names(choice, key))
        || perThread("room_thread_overrides", key).length > 0 || perThread("thread_selections", key).length > 0;
    },
    settle(choices) {
      for (const choice of choices) {
        const { instanceId, own } = choice;
        const became = new Map<string, { name: string; from: "run" | "listing" }>();
        const to = (whose: Whose) => {
          const model = choice.modelOf(whose);
          if (!model) return null;
          if (!became.has(model.runs)) choice.carryYes(model.runs);
          if (!became.has(model.runs) || model.from === "run") became.set(model.runs, model);
          return model.runs;
        };
        settleStored(choice, to);
        deps.outside?.replace(instanceId, own, to);
        for (const [runs, { name, from }] of became) deps.tell(ownChoiceNotice(instanceId, runs), ownChoiceText(deps.accountName(instanceId), name, from));
      }
    },
  };
}

/** The settings that hold a model. */
export interface ModelSettings {
  workspaceDefault?: ModelSelection;
  newBots?: ModelSelection;
  recoveryBackup?: ModelSelection;
}

/** The choices of bots.json and the settings. `save` writes the settings
 * given, and the copies in memory. */
export function outsideChoices(deps: {
  store: { bots: readonly { modelSelection: ModelSelection; fallback?: readonly Choice[]; tasks?: readonly { modelSelection?: ModelSelection }[] }[]; replaceModel(account: string, from: string, to: (whose: Whose) => string | null): boolean };
  settings(): ModelSettings;
  save(settings: ModelSettings): void;
  change<T>(origin: ChangeOrigin, apply: () => T): T;
}): OutsideChoices {
  const { store } = deps;
  return {
    list: () => [...Object.values(deps.settings()), ...store.bots.flatMap((bot) => [bot.modelSelection, ...bot.fallback ?? [], ...(bot.tasks ?? []).map((task) => task.modelSelection)])],
    replace(account, from, to) {
      const old = { instanceId: account, model: from };
      const saved = Object.entries(deps.settings()).filter(([, selection]) => names(selection, old));
      const inBots = store.bots.some((bot) => [bot.modelSelection, ...bot.fallback ?? [], ...(bot.tasks ?? []).map((task) => task.modelSelection)].some((choice) => names(choice, old)));
      if (!saved.length && !inBots) return;
      deps.change(OWN_CHOICE_ORIGIN, () => {
        const model = saved.length ? to({}) : null;
        if (model !== null) deps.save(Object.fromEntries(saved.map(([name, selection]) => [name, { ...selection as ModelSelection, model }])));
        if (inBots) store.replaceModel(account, from, to);
      });
    },
  };
}
