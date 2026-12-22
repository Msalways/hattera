// K-09: who sees what a run is given, and which scopes its role may read
// (rnd/knowledge-and-store.md 3.4 and KS4; knowledge-slices K-09).
//
// A run's audience is the set of principals who will see its output.
// retrieve() admits a fact only if the fact's audience holds every one of
// them, so adding a principal can only narrow what is visible:
// - the owner's own 1:1 lane: {owner};
// - a tailnet peer's job: {peer:<key>}, or {peer:<key>, owner} once the
//   owner writes in it too (the owner watching);
// - anyone else who writes in the thread (another signed-in person of a
//   shared workspace, a relayed line) is their own principal
//   `person:<id>`, which no personal fact's audience holds;
// - a delegated run inherits the audience of the turn that delegated it,
//   and a child run its parent's (runs.ts writes it with the run).
//
// A run's scopes come from its bot's grants when the owner set them
// (bot_knowledge_grant, migration 0076, memory eval fix M8), else from its
// role's recipe (role_knowledge_scopes, migration 0053), read for the run's
// audience kind: `owner` when the audience is exactly {owner}, `peer`
// otherwise. Personal and legacy scopes are refused here to any audience
// that is not exactly the owner, whatever a row says. A scope's sensitive
// facts (health and the like) are read only where a row says so.
import type { DatabaseSync } from "node:sqlite";

import type { KnowledgeTrust } from "../../shared/knowledge.ts";

export const OWNER = "owner";
const PEER_PREFIX = "peer:";

/** A message's sender as a principal: no sender is the owner (the desktop
 * owner's own sends carry none), `peer:<key>` a tailnet peer, anyone else
 * `person:<id>`. */
export function principalOfSender(senderId: string | null | undefined): string {
  if (senderId === null || senderId === undefined) return OWNER;
  if (senderId.startsWith(PEER_PREFIX) && senderId.length > PEER_PREFIX.length) return senderId;
  return `person:${senderId || "unknown"}`;
}

export const isPeer = (principal: string) => principal.startsWith(PEER_PREFIX) && principal.length > PEER_PREFIX.length;

/** Whether the audience is exactly the owner. */
export const isOwnerOnly = (audience: readonly string[]) => {
  const set = new Set(audience);
  return set.size === 1 && set.has(OWNER);
};

/** The audience of a turn, from the senders of the people's lines in its
 * thread (null for the owner's own). A thread no person wrote in (a
 * routine, a bot's own job) is the owner's. Sorted, without repeats. */
export function turnAudience(senderIds: readonly (string | null | undefined)[]): string[] {
  const principals = new Set(senderIds.map(principalOfSender));
  return principals.size ? [...principals].sort() : [OWNER];
}

export interface Speaker {
  principal: string;
  trust: KnowledgeTrust;
  scope: string;
  audience: string[];
}

/** Who the person of a turn is, for the episodes it becomes (K-03), or null
 * for anyone knowledge does not learn from. The owner's words go to
 * `personal:owner` for {owner}, or to `project:<id>` for {owner} when the
 * conversation is in a project (its bot works in a registered project's
 * folder, or the chat in that project's worktree): extraction then files
 * each fact under the project, or under the owner's personal or work
 * preference scope when the fact is about the owner (extract.ts). A peer's
 * words go to `peer:<key>` for {peer, owner} (design question 5: the owner
 * may read them), in a project or not: a peer's project knowledge is the
 * peer's (3.4). */
export function speakerOf(senderId: string | null, project?: string | null): Speaker | null {
  if (senderId === null) return { principal: OWNER, trust: "owner", scope: project ? `project:${project}` : "personal:owner", audience: [OWNER] };
  if (isPeer(senderId)) return { principal: senderId, trust: "peer", scope: senderId, audience: [senderId, OWNER] };
  return null;
}

/** What a run brings to the scope lookup. */
export interface ScopeRun {
  kind: "run" | "session";
  id: string;
  role: string;
  /** The bot the run or session belongs to: its grants, when the owner set
   * them, replace the role's recipe (M8). Absent or null: the recipe. */
  botId?: string | null;
  audience: readonly string[];
  /** The project the run works on, for `project:{project}` rows. */
  project?: string;
  /** For a session: the earlier sessions of its conversation it continues
   * (pinned.ts, 0087), whose `run:{run}` notes it reads as its own. */
  carried?: readonly string[];
}

export interface RoleScopes {
  /** Every scope pattern the run may search (pinned ones included). */
  searchable: string[];
  /** The scope patterns pinned at session start. */
  pinned: string[];
  /** The scope patterns whose sensitive facts the run may read. */
  sensitive: string[];
}

export type AudienceKind = "owner" | "peer";

export interface ScopeRow {
  scope_pattern: string;
  mode: "pinned" | "searchable";
  sensitive: number;
}

/** The bot's own grants for an audience kind, or null when the owner has
 * not set the bot's memory access (its role's recipe applies). */
export function botGrantRows(db: DatabaseSync, botId: string, audience: AudienceKind): ScopeRow[] | null {
  if (!db.prepare("SELECT 1 FROM bot_knowledge_access WHERE bot_id = ?").get(botId)) return null;
  return db.prepare("SELECT scope_pattern, mode, sensitive FROM bot_knowledge_grant WHERE bot_id = ? AND audience = ? ORDER BY scope_pattern")
    .all(botId, audience) as unknown as ScopeRow[];
}

/** A role's recipe for an audience kind (0053, sensitive since 0076). */
export function recipeRows(db: DatabaseSync, role: string, audience: AudienceKind): ScopeRow[] {
  return db.prepare("SELECT scope_pattern, mode, sensitive FROM role_knowledge_scopes WHERE role_id = ? AND audience = ? ORDER BY scope_pattern")
    .all(role, audience) as unknown as ScopeRow[];
}

/** Scopes only the owner's own audience may ever read. */
export const OWNER_ONLY_KINDS = ["personal:", "legacy:"];

/** The run's scope patterns: exact scopes or `<kind>:*` prefixes, sorted.
 * Its bot's grants when the owner set them, else its role's recipe. */
export function roleScopes(db: DatabaseSync, run: ScopeRun): RoleScopes {
  const ownerOnly = isOwnerOnly(run.audience);
  const kind: AudienceKind = ownerOnly ? "owner" : "peer";
  const rows = (run.botId ? botGrantRows(db, run.botId, kind) : null) ?? recipeRows(db, run.role, kind);
  const peers = [...new Set(run.audience)].filter(isPeer).map((principal) => principal.slice(PEER_PREFIX.length));
  const searchable = new Set<string>();
  const pinned = new Set<string>();
  const sensitive = new Set<string>();
  for (const row of rows) {
    for (const pattern of fill(row.scope_pattern, run, peers)) {
      if (!ownerOnly && OWNER_ONLY_KINDS.some((prefix) => pattern.startsWith(prefix))) continue;
      searchable.add(pattern);
      if (row.mode === "pinned") pinned.add(pattern);
      if (row.sensitive === 1) sensitive.add(pattern);
    }
  }
  return { searchable: [...searchable].sort(), pinned: [...pinned].sort(), sensitive: [...sensitive].sort() };
}

/** A pattern with its placeholders filled; none when the run lacks what a
 * placeholder names. */
function fill(pattern: string, run: ScopeRun, peers: readonly string[]): string[] {
  let patterns = [pattern];
  const replace = (name: string, values: readonly string[]) => {
    patterns = patterns.flatMap((current) => (current.includes(name) ? values.map((value) => current.replaceAll(name, value)) : [current]));
  };
  // A session's own notes (K-13's knowledge_note) live in run:<session id>,
  // as a delegated run's do in run:<run id>.
  replace("{run}", run.id ? [run.id, ...(run.carried ?? [])] : []);
  replace("{role}", run.role ? [run.role] : []);
  replace("{project}", run.project ? [run.project] : []);
  replace("{peer}", peers);
  return patterns.filter((value) => !/[{}]/.test(value));
}
