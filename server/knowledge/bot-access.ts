// Memory eval fix M8: the owner chooses each bot's memory access.
//
// A bot reads the scopes the owner granted it (migration 0076), in every
// read path: the pinned core of its conversations, the envelope and the
// session of a run it is given, knowledge_search and knowledge_get
// (audience.ts roleScopes decides for all of them). A bot the owner has not
// set reads its run's role recipe (0053), which is only the default.
//
// The audience filter and its hard rules stay whatever the grants say:
// a fact is visible only to an audience inside its own; personal and legacy
// scopes never reach an audience that is not exactly the owner; a peer's
// conversation reads only what is granted for a peer audience; a sensitive
// fact (health and the like) only where its scope is granted with its
// sensitive facts.
//
// Only the owner changes access (server/routes/knowledge-access.ts), and
// every change is logged with the grants before and after.
import type { DatabaseSync } from "node:sqlite";

import type { BotMemoryGrant } from "../../shared/knowledge.ts";
import { inTransaction } from "../routing/transaction.ts";
import { botGrantRows, OWNER_ONLY_KINDS, recipeRows, type AudienceKind, type ScopeRow } from "./audience.ts";

/** An exact scope (`project:tidepool`), `<kind>:*`, or a pattern with a
 * placeholder (`project:{project}`, `run:{run}`, `role:{role}`,
 * `peer:{peer}`) filled from the run; see shared/knowledge.ts. */
export type MemoryGrant = BotMemoryGrant;

export interface BotMemoryAccess {
  botId: string;
  /** The owner set this bot's access; false: the role's default applies. */
  custom: boolean;
  /** What the bot reads now: its grants, or the default. */
  grants: MemoryGrant[];
  /** The role recipe a bot that is not set reads. */
  defaults: MemoryGrant[];
  role: string;
}

export class BotAccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BotAccessError";
  }
}

const KINDS = ["personal", "work_prefs", "project", "role", "run", "peer", "legacy"] as const;
const PLACEHOLDERS = ["{project}", "{run}", "{role}", "{peer}"] as const;
/** A scope id: no spaces, colons, wildcards or braces. */
const SCOPE_ID = /^[^\s:*{}]+$/;
export const MAX_GRANTS = 64;

const toGrant = (audience: AudienceKind) => (row: ScopeRow): MemoryGrant =>
  ({ audience, scope: row.scope_pattern, mode: row.mode, sensitive: row.sensitive === 1 });

const sortGrants = (grants: MemoryGrant[]) =>
  grants.sort((a, b) => a.audience.localeCompare(b.audience) || a.scope.localeCompare(b.scope));

/** A bot's access: its grants when the owner set them, else the default of
 * `role` (the role its own conversations run as). */
export function botMemoryAccess(db: DatabaseSync, botId: string, role: string): BotMemoryAccess {
  const own = (["owner", "peer"] as const).map((audience) => ({ audience, rows: botGrantRows(db, botId, audience) }));
  const defaults = sortGrants((["owner", "peer"] as const).flatMap((audience) => recipeRows(db, role, audience).map(toGrant(audience))));
  const custom = own[0]!.rows !== null;
  const grants = custom ? sortGrants(own.flatMap(({ audience, rows }) => (rows ?? []).map(toGrant(audience)))) : defaults;
  return { botId, custom, grants, defaults, role };
}

/** The grants as sent, checked; throws BotAccessError on the first problem. */
export function parseGrants(value: unknown): MemoryGrant[] {
  if (!Array.isArray(value)) throw new BotAccessError("grants is a list of {audience, scope, mode, sensitive}");
  if (value.length > MAX_GRANTS) throw new BotAccessError(`at most ${MAX_GRANTS} grants`);
  const seen = new Set<string>();
  return value.map((item, index) => {
    const at = `grant ${index + 1}`;
    if (!item || typeof item !== "object") throw new BotAccessError(`${at} is an object`);
    const { audience, scope, mode, sensitive } = item as Record<string, unknown>;
    if (audience !== "owner" && audience !== "peer") throw new BotAccessError(`${at}: audience is owner or peer`);
    if (mode !== "pinned" && mode !== "searchable") throw new BotAccessError(`${at}: mode is pinned or searchable`);
    if (sensitive !== undefined && typeof sensitive !== "boolean") throw new BotAccessError(`${at}: sensitive is true or false`);
    if (typeof scope !== "string") throw new BotAccessError(`${at}: scope is a string such as project:tidepool`);
    const [kind, ...rest] = scope.split(":");
    const id = rest.join(":");
    if (!KINDS.includes(kind as (typeof KINDS)[number])) throw new BotAccessError(`${at}: scope kind is one of ${KINDS.join(", ")}`);
    if (!(id === "*" || PLACEHOLDERS.includes(id as (typeof PLACEHOLDERS)[number]) || SCOPE_ID.test(id))) {
      throw new BotAccessError(`${at}: scope is ${kind}:<id>, ${kind}:* or ${kind}:{project}, {run}, {role} or {peer}`);
    }
    // Refused rather than kept and never applied: a grant must mean what it says.
    if (audience === "peer" && OWNER_ONLY_KINDS.some((prefix) => scope.startsWith(prefix))) {
      throw new BotAccessError(`${at}: personal and legacy memory are never read in a conversation with anyone but the owner`);
    }
    const key = `${audience}\u0000${scope}`;
    if (seen.has(key)) throw new BotAccessError(`${at}: ${scope} is granted twice for the ${audience} audience`);
    seen.add(key);
    return { audience, scope, mode, sensitive: sensitive === true };
  });
}

function log(db: DatabaseSync, botId: string, actor: string, action: "set" | "reset", before: BotMemoryAccess, after: BotMemoryAccess, at: number): void {
  const shown = (access: BotMemoryAccess) => JSON.stringify(access.custom ? access.grants : []);
  db.prepare("INSERT INTO bot_knowledge_access_log (at, bot_id, actor, action, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?)")
    .run(at, botId, actor, action, shown(before), shown(after));
}

/** The owner sets the bot's grants: they replace its default, all at once. */
export function setBotMemoryAccess(db: DatabaseSync, input: { botId: string; role: string; grants: readonly MemoryGrant[]; actor: string; at: number }): BotMemoryAccess {
  return inTransaction(db, () => {
    const before = botMemoryAccess(db, input.botId, input.role);
    db.prepare("DELETE FROM bot_knowledge_grant WHERE bot_id = ?").run(input.botId);
    db.prepare("INSERT INTO bot_knowledge_access (bot_id, updated_at) VALUES (?, ?) ON CONFLICT (bot_id) DO UPDATE SET updated_at = excluded.updated_at").run(input.botId, input.at);
    const insert = db.prepare("INSERT INTO bot_knowledge_grant (bot_id, audience, scope_pattern, mode, sensitive) VALUES (?, ?, ?, ?, ?)");
    for (const grant of input.grants) insert.run(input.botId, grant.audience, grant.scope, grant.mode, grant.sensitive ? 1 : 0);
    const after = botMemoryAccess(db, input.botId, input.role);
    log(db, input.botId, input.actor, "set", before, after, input.at);
    return after;
  });
}

/** The bot goes back to its role's default. */
export function resetBotMemoryAccess(db: DatabaseSync, input: { botId: string; role: string; actor: string; at: number }): BotMemoryAccess {
  return inTransaction(db, () => {
    const before = botMemoryAccess(db, input.botId, input.role);
    if (!before.custom) return before;
    db.prepare("DELETE FROM bot_knowledge_grant WHERE bot_id = ?").run(input.botId);
    db.prepare("DELETE FROM bot_knowledge_access WHERE bot_id = ?").run(input.botId);
    const after = botMemoryAccess(db, input.botId, input.role);
    log(db, input.botId, input.actor, "reset", before, after, input.at);
    return after;
  });
}

/** The access log of a bot, newest first. */
export function botMemoryAccessLog(db: DatabaseSync, botId: string): { at: number; actor: string; action: "set" | "reset"; before: MemoryGrant[]; after: MemoryGrant[] }[] {
  return (db.prepare("SELECT at, actor, action, before_json, after_json FROM bot_knowledge_access_log WHERE bot_id = ? ORDER BY id DESC").all(botId) as
    { at: number; actor: string; action: "set" | "reset"; before_json: string; after_json: string }[])
    .map((row) => ({ at: row.at, actor: row.actor, action: row.action, before: JSON.parse(row.before_json) as MemoryGrant[], after: JSON.parse(row.after_json) as MemoryGrant[] }));
}
