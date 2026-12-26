// Role tiers, bot roles, and the lead's constant selection with its backup
// list (P1-11).
//
// Rules:
// - A role names tiers, the pool's own owner labels; never a model, engine
//   or vendor (invariant 16). Which models sit in a tier is a pool edit.
// - `bot_roles` says which bots may serve a role. Empty until the owner
//   binds one, except the lead role: until the owner sets its bots, it is
//   served by the Chief of Staff (phase-1-slices section 7, point 4).
// - The lead runs on one constant selection, with an ordered backup list
//   (owner-questions A3, question 15). Both are set by the owner, through
//   the owner route only; the router reads them and never writes them.
// - A lead selection or backup must be an in-pool entry when it is set. If
//   the owner later removes that entry, reads show it as out of the pool.
// - Each change of the lead's selection or of a backup position is one
//   `person` row in the ModelChange ledger (P1-09), scope `lead`, written in
//   the same transaction as the change.
// - A role's definition (P2-16: writer class, may-delegate, result shape) is
//   versioned in role_definitions, append-only. An owner edit that changes
//   any of the three writes the next version; the current one is the
//   highest. The run store records the version a run starts with, so an edit
//   applies from the next run.
// - The verifier role is the one role that reviews (review-chain.ts
//   reviewRoleOf): its writer class stays `reader`, so an edit that would
//   make it write is refused.
// - Bindings are only ever the owner's: a Settings edit (patchRoles, which
//   rewrites a role's bots), or the add-only bind from Needs you (bindBot),
//   which keeps every other binding. A deleted bot's bindings go with it
//   (forgetBots).
import type { DatabaseSync } from "node:sqlite";

import type {
  AssurancePolicy,
  DiversityRule,
  LeadSelection,
  LeadSelectionView,
  OutputSchema,
  PoolResponse,
  RolePatch,
  RoleDefinitionVersion,
  RolePolicy,
  RoleRequirements,
  RolesPatch,
  RolesResponse,
  WriterClass,
} from "../../shared/routing.ts";
import { isLevel, LEVELS, type Level, type MoneyQuestion } from "../../shared/routing.ts";
import type { EngineFacts } from "./delegate.ts";
import { seedAssurance } from "./assurance.ts";
import { LEAD_SELECTION_SCOPE_ID, leadBackupScopeId, type ModelChangeLedger, type NewModelChange } from "./model-changes.ts";
import { afterCommit, inTransaction } from "./transaction.ts";
import { moneyQuestion, whyNotUsable } from "./usable.ts";

/** The role the lead's constant selection belongs to. */
export const LEAD_ROLE = "lead";
/** The role that reviews a review chain's work (reviewer lookup plan 4.1):
 * no other role reviews, and its writer class stays `reader`. */
export const REVIEW_ROLE = "verifier";
/** The role a bot that serves no role routes as, in its own sessions (A6,
 * seeded as data by hattera.db migration 0013 at the pool's standard tier). */
export const GENERAL_ROLE = "general";
const MAX_ALTERNATIVES = 5;

export class RoleEditError extends Error {
  readonly status: 400 | 404 | 409;
  readonly needsYes?: MoneyQuestion["needsYes"];
  constructor(status: 400 | 404 | 409, message: string, needsYes?: MoneyQuestion["needsYes"]) {
    super(message);
    this.name = "RoleEditError";
    this.status = status;
    if (needsYes) this.needsYes = needsYes;
  }
}

/** Whether a bot may delegate from its own conversations by the roles it
 * serves (P2-16's may_delegate): a bot that serves no role keeps today's
 * rule (it may); one that serves roles may when any of them may. Null when
 * it may, else why not. delegate-internal.ts delegationRight applies it to
 * a turn with no run of its own. Pure. */
export function servedRolesDelegationRefusal(roles: readonly Pick<RolePolicy, "roleId" | "bots" | "mayDelegate">[], botId: string): string | null {
  const served = roles.filter((role) => role.bots.includes(botId));
  if (served.length > 0 && !served.some((role) => role.mayDelegate)) {
    return `this bot serves ${served.map((role) => role.roleId).join(", ")}, and no role it serves may delegate; the owner changes that under Model routing, Roles`;
  }
  return null;
}

/** What role reads need from outside hattera.db. */
export interface RoleReadContext {
  /** The bots that serve the lead role until the owner binds it. */
  chiefBotIds: readonly string[];
}

export interface RoleEditContext {
  tiers: readonly string[];
  botExists(botId: string): boolean;
}

export interface LeadEditContext {
  /** The pool, freshly synced. */
  pool: PoolResponse;
  facts(instanceId: string, model: string): EngineFacts | null;
}

export interface RoleStore {
  list(context: RoleReadContext): RolePolicy[];
  get(roleId: string, context: RoleReadContext): RolePolicy | null;
  /** Every definition version of a role, oldest first; empty for an
   * unknown role. */
  versions(roleId: string): RoleDefinitionVersion[];
  /** Owner edits; all or nothing. */
  patchRoles(patches: readonly RolePatch[], context: RoleEditContext): void;
  /** The owner binds one bot to a role, add-only (Needs you's Bind): in
   * one transaction the row is inserted if it is absent and every other
   * binding is kept, so a Settings edit open at the same time loses
   * nothing. `added` false: it was bound already. */
  bindBot(roleId: string, botId: string, context: Pick<RoleEditContext, "botExists">): { added: boolean };
  /** Removes the bindings of every bound bot `gone` says no longer exists
   * (a deleted bot, at its deletion and again at boot); the bots removed. */
  forgetBots(gone: (botId: string) => boolean): string[];
  lead(pool: PoolResponse): RolesResponse["lead"];
  /** Owner edit of the lead's selection and backups; all or nothing. */
  setLead(lead: { selection: LeadSelection | null; backups?: readonly LeadSelection[] }, context: LeadEditContext): void;
  /** Both edits of one owner request in one transaction: all or nothing. */
  edit(patch: RolesPatch, context: RoleEditContext & LeadEditContext): void;
  /** Every tier some role names, so the pool keeps those labels. */
  tiersInUse(): string[];
  /** The accounts (engine instance ids) of the lead's selection and
   * backups, whose last share of quota is kept for the lead. */
  leadAccounts(): string[];
}

interface RoleRow {
  role_id: string;
  default_tier: string;
  level: Level | null;
  allowed_tiers_json: string;
  high_risk_tiers_json: string;
  diversity_json: string;
  required_json: string;
  bots_set_by_owner: number;
  source: "seed" | "owner";
  updated_at: number;
  /** The current definition, joined in; null only for a role row some
   * migration added without one (a bug that reads refuse loudly). */
  version: number | null;
  writer_class: WriterClass | null;
  may_delegate: number | null;
  output_schema: OutputSchema | null;
  assurance_json: string | null;
}

interface DefinitionRow {
  role_id: string;
  version: number;
  writer_class: WriterClass;
  may_delegate: number;
  output_schema: OutputSchema;
  assurance_json: string | null;
  created_at: number;
  created_by: "seed" | "owner";
}

/** A role the owner creates without saying: writes code (the strict class,
 * so an unstated one never loosens routing, P2-23), does not delegate, and
 * returns submit_result's shape. */
const NEW_ROLE_DEFINITION = { writerClass: "writer", mayDelegate: false, outputSchema: "submit_result" } as const;

const ROLE_SELECT = `SELECT p.*, d.version, d.writer_class, d.may_delegate, d.output_schema, d.assurance_json FROM role_policy p
  LEFT JOIN role_definitions d ON d.role_id = p.role_id AND d.version = (SELECT max(version) FROM role_definitions WHERE role_id = p.role_id)`;

const selectionText = (selection: LeadSelection) => `${selection.instanceId} · ${selection.model}${selection.variant ? ` (${selection.variant})` : ""}`;
const sameSelection = (a: LeadSelection, b: LeadSelection) => a.instanceId === b.instanceId && a.model === b.model && (a.variant ?? "") === (b.variant ?? "");

/** Only the fields a selection has, in a fixed order. */
function cleanSelection(selection: LeadSelection): LeadSelection {
  return {
    instanceId: selection.instanceId,
    model: selection.model,
    ...(selection.variant ? { variant: selection.variant } : {}),
    ...(selection.effort ? { effort: selection.effort } : {}),
  };
}

function checkTierList(tiers: readonly string[], value: readonly string[], field: string): string[] {
  for (const tier of value) if (!tiers.includes(tier)) throw new RoleEditError(400, `${tier} is not a tier; the tiers are ${tiers.join(", ")}`);
  if (new Set(value).size !== value.length) throw new RoleEditError(400, `${field} lists a tier twice`);
  // Stored cheapest first, the pool's order.
  return tiers.filter((tier) => value.includes(tier));
}

/** A role's assurance as its definition stores it (0082). Every version
 * has one: 0082 filled the versions before it, and every later one is
 * written with it. */
function assuranceOf(roleId: string, version: number, stored: string | null): AssurancePolicy {
  if (stored === null) throw new Error(`Role ${roleId} version ${version} has no assurance policy; 0082 gives every definition one.`);
  return JSON.parse(stored) as AssurancePolicy;
}

/** Only the owner route sets the lead's selection (the router never does). */
const LEAD_EDIT_ORIGIN = { source: "person", actor: "person" } as const;

/** `changed`: told after an edit of the roles commits. */
export function createRoleStore(hdb: { db: DatabaseSync }, modelChanges: Pick<ModelChangeLedger, "append">, now: () => number = Date.now,
  options: { changed?: () => void } = {}): RoleStore {
  const { db } = hdb;
  const storedLead = () => {
    const stored = db.prepare("SELECT selection_json, backups_json, updated_at FROM lead_selection WHERE id = 1").get() as
      { selection_json: string | null; backups_json: string; updated_at: number | null };
    return {
      selection: stored.selection_json === null ? null : JSON.parse(stored.selection_json) as LeadSelection,
      backups: JSON.parse(stored.backups_json) as LeadSelection[],
      updatedAt: stored.updated_at === null ? null : Number(stored.updated_at),
    };
  };
  const rows = () => db.prepare(`${ROLE_SELECT} ORDER BY p.role_id`).all() as unknown as RoleRow[];
  const row = (roleId: string) => db.prepare(`${ROLE_SELECT} WHERE p.role_id = ?`).get(roleId) as RoleRow | undefined;
  const botsOf = (roleId: string) => (db.prepare("SELECT bot_id FROM bot_roles WHERE role_id = ? ORDER BY bot_id").all(roleId) as { bot_id: string }[]).map((bound) => bound.bot_id);

  function toPolicy(found: RoleRow, context: RoleReadContext): RolePolicy {
    if (found.version === null || found.writer_class === null || found.may_delegate === null || found.output_schema === null) {
      throw new Error(`Role ${found.role_id} has no definition in role_definitions; every role row needs version 1 (P2-16).`);
    }
    const assurance = assuranceOf(found.role_id, found.version, found.assurance_json);
    const bound = botsOf(found.role_id);
    const byDefault = !found.bots_set_by_owner && found.role_id === LEAD_ROLE;
    const bots = byDefault ? [...context.chiefBotIds].sort() : bound;
    return {
      roleId: found.role_id,
      level: found.level,
      defaultTier: found.default_tier,
      version: Number(found.version),
      writerClass: found.writer_class,
      mayDelegate: Boolean(found.may_delegate),
      outputSchema: found.output_schema,
      assurance,
      allowedTiers: JSON.parse(found.allowed_tiers_json) as string[],
      highRiskTiers: JSON.parse(found.high_risk_tiers_json) as string[],
      diversity: JSON.parse(found.diversity_json) as DiversityRule[],
      required: JSON.parse(found.required_json) as RoleRequirements,
      bots,
      botsSource: found.bots_set_by_owner ? "owner" : byDefault && bots.length ? "default" : "none",
      source: found.source,
      updatedAt: Number(found.updated_at),
    };
  }

  function view(selection: LeadSelection, pool: PoolResponse): LeadSelectionView {
    const entry = pool.entries.find((candidate) => sameSelection(candidate, selection));
    return { ...selection, poolStatus: entry?.status ?? "not_in_pool", available: whyNotUsable(entry) === null };
  }

  /** Up to five entries that may be used, those that can run now first. */
  function alternatives(pool: PoolResponse): string {
    const ordered = pool.entries.filter((entry) => whyNotUsable(entry, { cannotRunNow: false }) === null).sort((a, b) => Number(b.available) - Number(a.available));
    return ordered.length
      ? `In-pool alternatives:\n${ordered.slice(0, MAX_ALTERNATIVES).map((entry) => `- ${entry.instanceId} · ${entry.model}${entry.available ? "" : " (cannot run now)"}`).join("\n")}`
      : "The pool has no entries.";
  }

  function checkSelection(selection: LeadSelection, label: string, context: LeadEditContext): LeadSelection {
    const entry = context.pool.entries.find((candidate) => sameSelection(candidate, selection));
    const why = whyNotUsable(entry, { cannotRunNow: false });
    if (why !== null) throw new RoleEditError(409, `${label}, ${selectionText(selection)} cannot be used: ${why}.\n${alternatives(context.pool)}`, moneyQuestion(entry));
    const facts = context.facts(selection.instanceId, selection.model);
    if (selection.variant && !facts?.variants.includes(selection.variant)) {
      throw new RoleEditError(400, `${label}, ${selection.model} has no variant ${selection.variant}${facts?.variants.length ? `; it offers ${facts.variants.join(", ")}` : ""}`);
    }
    if (selection.effort && !facts?.effortLevels?.includes(selection.effort)) {
      throw new RoleEditError(400, `${label}, ${selection.instanceId} does not take effort ${selection.effort}${facts?.effortLevels?.length ? `; it takes ${facts.effortLevels.join(", ")}` : ""}`);
    }
    return cleanSelection(selection);
  }

  return {
    list(context) {
      return rows().map((found) => toPolicy(found, context));
    },
    get(roleId, context) {
      const found = row(roleId);
      return found ? toPolicy(found, context) : null;
    },
    versions(roleId) {
      return (db.prepare("SELECT * FROM role_definitions WHERE role_id = ? ORDER BY version").all(roleId) as unknown as DefinitionRow[]).map((found) => ({
        roleId: found.role_id,
        version: Number(found.version),
        writerClass: found.writer_class,
        mayDelegate: Boolean(found.may_delegate),
        outputSchema: found.output_schema,
        assurance: assuranceOf(found.role_id, Number(found.version), found.assurance_json),
        createdAt: Number(found.created_at),
        createdBy: found.created_by,
      }));
    },
    patchRoles(patches, context) {
      inTransaction(db, () => {
        if (options.changed) afterCommit(db, options.changed);
        const at = now();
        for (const patch of patches) {
          const existing = row(patch.roleId);
          if (!existing && (patch.defaultTier === undefined || patch.allowedTiers === undefined)) {
            throw new RoleEditError(400, `the new role ${patch.roleId} needs defaultTier and allowedTiers`);
          }
          const allowed = checkTierList(context.tiers, patch.allowedTiers ?? (JSON.parse(existing!.allowed_tiers_json) as string[]), "allowedTiers");
          const highRisk = checkTierList(context.tiers, patch.highRiskTiers ?? (existing ? (JSON.parse(existing.high_risk_tiers_json) as string[]) : []), "highRiskTiers");
          const defaultTier = patch.defaultTier ?? existing!.default_tier;
          if (!context.tiers.includes(defaultTier)) throw new RoleEditError(400, `${defaultTier} is not a tier; the tiers are ${context.tiers.join(", ")}`);
          if (!allowed.includes(defaultTier)) throw new RoleEditError(400, `${patch.roleId}: the default tier ${defaultTier} is not one of its allowed tiers (${allowed.join(", ") || "none"})`);
          const overlap = highRisk.filter((tier) => allowed.includes(tier));
          if (overlap.length) throw new RoleEditError(400, `${patch.roleId}: ${overlap.join(", ")} is already allowed; highRiskTiers lists only tiers a high-risk brief adds`);
          const diversity = patch.diversity ?? (existing ? (JSON.parse(existing.diversity_json) as DiversityRule[]) : []);
          if (diversity.some((rule) => rule.differentFrom === patch.roleId)) throw new RoleEditError(400, `${patch.roleId}: a diversity rule cannot differ from itself`);
          const required = patch.required ?? (existing ? (JSON.parse(existing.required_json) as RoleRequirements) : {});
          if (patch.level !== undefined && patch.level !== null && !isLevel(patch.level)) throw new RoleEditError(400, `${patch.roleId}: level is one of ${LEVELS.join(", ")}, or null for normal`);
          const values = [patch.level === undefined ? existing?.level ?? null : patch.level, defaultTier, JSON.stringify(allowed), JSON.stringify(highRisk), JSON.stringify(diversity), JSON.stringify(required)];
          if (existing) {
            db.prepare(`UPDATE role_policy SET level = ?, default_tier = ?, allowed_tiers_json = ?, high_risk_tiers_json = ?, diversity_json = ?, required_json = ?,
              source = 'owner', updated_at = ? WHERE role_id = ?`).run(...values, at, patch.roleId);
          } else {
            db.prepare(`INSERT INTO role_policy (role_id, level, default_tier, allowed_tiers_json, high_risk_tiers_json, diversity_json, required_json,
              bots_set_by_owner, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'owner', ?, ?)`).run(patch.roleId, ...values, at, at);
          }
          const current = existing && existing.version !== null
            ? { writerClass: existing.writer_class!, mayDelegate: Boolean(existing.may_delegate), outputSchema: existing.output_schema!,
              assurance: assuranceOf(existing.role_id, existing.version, existing.assurance_json) }
            : null;
          const next = {
            writerClass: patch.writerClass ?? current?.writerClass ?? NEW_ROLE_DEFINITION.writerClass,
            mayDelegate: patch.mayDelegate ?? current?.mayDelegate ?? NEW_ROLE_DEFINITION.mayDelegate,
            outputSchema: patch.outputSchema ?? current?.outputSchema ?? NEW_ROLE_DEFINITION.outputSchema,
          };
          if (patch.roleId === REVIEW_ROLE && next.writerClass !== "reader") {
            throw new RoleEditError(400, `${REVIEW_ROLE}: its writer class stays reader; it is the role that reviews work, and a reviewer judges work without changing it`);
          }
          if (!current || next.writerClass !== current.writerClass || next.mayDelegate !== current.mayDelegate || next.outputSchema !== current.outputSchema) {
            // A role keeps its checking across an edit; a new role, or one
            // whose writer class changes, takes its class's seed (0082).
            const assurance = current && next.writerClass === current.writerClass ? current.assurance : seedAssurance(patch.roleId, next.writerClass);
            db.prepare(`INSERT INTO role_definitions (role_id, version, writer_class, may_delegate, output_schema, assurance_json, created_at, created_by)
              VALUES (?, ?, ?, ?, ?, ?, ?, 'owner')`).run(patch.roleId, (existing?.version ?? 0) + 1, next.writerClass, next.mayDelegate ? 1 : 0, next.outputSchema,
              JSON.stringify(assurance), at);
          }
          if (patch.bots !== undefined) {
            const missing = patch.bots.find((botId) => !context.botExists(botId));
            if (missing !== undefined) throw new RoleEditError(404, `there is no bot ${missing}`);
            db.prepare("DELETE FROM bot_roles WHERE role_id = ?").run(patch.roleId);
            const insert = db.prepare("INSERT INTO bot_roles (role_id, bot_id, added_at) VALUES (?, ?, ?)");
            for (const botId of new Set(patch.bots)) insert.run(patch.roleId, botId, at);
            db.prepare("UPDATE role_policy SET bots_set_by_owner = 1, source = 'owner', updated_at = ? WHERE role_id = ?").run(at, patch.roleId);
          }
        }
      });
    },
    bindBot(roleId, botId, context) {
      return inTransaction(db, () => {
        if (!row(roleId)) throw new RoleEditError(404, `there is no role ${roleId}`);
        // The lead role's bots default to the Chief of Staff until the owner
        // sets them (botsSource "default"); adding one bot would silently
        // drop that default, so the lead is bound in Settings.
        if (roleId === LEAD_ROLE) throw new RoleEditError(409, `the ${LEAD_ROLE} role's bots are set in Settings, Model routing, Roles`);
        if (!context.botExists(botId)) throw new RoleEditError(404, `there is no bot ${botId}`);
        const at = now();
        const inserted = db.prepare("INSERT INTO bot_roles (role_id, bot_id, added_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING").run(roleId, botId, at);
        const added = Number(inserted.changes) === 1;
        if (added) {
          db.prepare("UPDATE role_policy SET bots_set_by_owner = 1, source = 'owner', updated_at = ? WHERE role_id = ?").run(at, roleId);
          if (options.changed) afterCommit(db, options.changed);
        }
        return { added };
      });
    },
    forgetBots(gone) {
      return inTransaction(db, () => {
        const bound = [...new Set((db.prepare("SELECT bot_id FROM bot_roles").all() as { bot_id: string }[]).map((found) => found.bot_id))];
        const removed = bound.filter(gone);
        const remove = db.prepare("DELETE FROM bot_roles WHERE bot_id = ?");
        for (const botId of removed) remove.run(botId);
        if (removed.length && options.changed) afterCommit(db, options.changed);
        return removed;
      });
    },
    lead(pool) {
      const stored = storedLead();
      return {
        selection: stored.selection === null ? null : view(stored.selection, pool),
        backups: stored.backups.map((backup) => view(backup, pool)),
        updatedAt: stored.updatedAt,
      };
    },
    setLead(lead, context) {
      const selection = lead.selection === null ? null : checkSelection(lead.selection, "the lead's selection", context);
      const backups = (lead.backups ?? []).map((backup, index) => checkSelection(backup, `backup ${index + 1}`, context));
      const all = selection ? [selection, ...backups] : backups;
      all.forEach((candidate, index) => {
        if (all.findIndex((other) => sameSelection(other, candidate)) !== index) {
          throw new RoleEditError(400, `${selectionText(candidate)} is listed twice; the lead's selection and each backup must differ`);
        }
      });
      if (!selection && backups.length) throw new RoleEditError(400, "backups need a lead selection to back up");
      inTransaction(db, () => {
        const before = storedLead();
        db.prepare("UPDATE lead_selection SET selection_json = ?, backups_json = ?, updated_at = ? WHERE id = 1")
          .run(selection ? JSON.stringify(selection) : null, JSON.stringify(backups), now());
        const changes: NewModelChange[] = [];
        const compare = (scopeId: string, from: LeadSelection | null, to: LeadSelection | null) => {
          if (JSON.stringify(from) === JSON.stringify(to)) return;
          changes.push({ scope: "lead", scopeId, from, to, ...LEAD_EDIT_ORIGIN, reason: null, runId: null });
        };
        compare(LEAD_SELECTION_SCOPE_ID, before.selection, selection);
        for (let index = 0; index < Math.max(before.backups.length, backups.length); index += 1) {
          compare(leadBackupScopeId(index), before.backups[index] ?? null, backups[index] ?? null);
        }
        modelChanges.append(changes);
      });
    },
    edit(patch, context) {
      inTransaction(db, () => {
        if (patch.roles) this.patchRoles(patch.roles, context);
        if (patch.lead) this.setLead(patch.lead, context);
      });
    },
    tiersInUse() {
      const used = new Set<string>();
      for (const found of rows()) {
        used.add(found.default_tier);
        for (const tier of JSON.parse(found.allowed_tiers_json) as string[]) used.add(tier);
        for (const tier of JSON.parse(found.high_risk_tiers_json) as string[]) used.add(tier);
      }
      return [...used].sort();
    },
    leadAccounts() {
      const { selection, backups } = storedLead();
      return [...new Set((selection ? [selection, ...backups] : backups).map((chosen) => chosen.instanceId))];
    },
  };
}
