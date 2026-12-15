// K-11: the pinned core, frozen per session (rnd/knowledge-and-store.md 3.0,
// R1, R4, R5, KS8 and 3.5; knowledge-slices K-11).
//
// At a session's start the core is built once from the role's pinned scopes
// (role_knowledge_scopes, K-09) under the session's audience and the role's
// budget, and stored with the session (migration 0054). Every later turn of
// that session sends the same bytes, whatever is written meanwhile (K-4):
// nothing retrieved enters a running session's prefix. A pinned fact that
// appears or stops being current mid-session reaches the session as one
// `memory_changed: ...` line in front of the person's next message, once,
// and takes full effect at the next session. A health or safety fact is
// named in full in that line (KS8), because one line costs less than the
// risk of the bot not knowing it.
//
// Facts are read only through retrieve.ts (pinnedFacts), the one read path,
// so the audience filter runs inside the query here too (K-2).
//
// Before the owner's switch (owner question 2, features.knowledgeMemory)
// none of this is called and every prompt is v1's; after it the core takes
// the place of "About the user" and of the bot's MEMORY.md (withPinnedCore).
import type { DatabaseSync } from "node:sqlite";

import { inTransaction } from "../routing/transaction.ts";
import type { PromptPart } from "../system-prompt.ts";
import { isOwnerOnly, roleScopes } from "./audience.ts";
import { estimateTokens, renderFact } from "./pack.ts";
import { pinnedFacts, type PinnedFact, type RetrievalRun } from "./retrieve.ts";

/** Pinned-core budgets in tokens (3.5), by role and audience kind: `owner`
 * when the audience is exactly the owner, `peer` otherwise. Roles not listed
 * (the dev roles) pin nothing. */
export const PINNED_BUDGETS: Readonly<Record<string, { owner: number; peer: number }>> = {
  lead: { owner: 1_200, peer: 300 },
  general: { owner: 1_000, peer: 0 },
};

export function pinnedBudget(role: string, audience: readonly string[]): number {
  const budget = PINNED_BUDGETS[role];
  return budget ? budget[isOwnerOnly(audience) ? "owner" : "peer"] : 0;
}

/** The role a bot's own conversation runs as: the lead if the owner made it
 * the lead (bot_roles, 0006), else the general personal role. A delegated
 * run brings its own role (K-12). */
export function conversationRole(db: DatabaseSync, botId: string): string {
  return db.prepare("SELECT 1 FROM bot_roles WHERE bot_id = ? AND role_id = 'lead'").get(botId) ? "lead" : "general";
}

export interface PinSession {
  /** The conversation: a bot in a thread on one engine. */
  key: string;
  /** The conversation's context was rebuilt (a rewind or a compaction):
   * a new session starts and gets a new core. */
  fresh: boolean;
  role: string;
  audience: readonly string[];
  project?: string;
}

export interface PinnedCore {
  sessionId: string;
  /** The prompt section, empty when nothing is pinned. */
  text: string;
  /** The fact lines' tokens (the budget's measure). */
  tokens: number;
  budget: number;
  served: number;
  /** Pinned facts left out for the budget; named by a marked line. */
  cut: number;
}

interface SessionRow {
  id: string; epoch: number; role_id: string; audience_json: string; project: string | null; started_at: number;
  budget_tokens: number; core_text: string; core_tokens: number; cut_count: number; snapshot_json: string; announced_json: string;
}

const HEADER = "\n\nPinned memory (frozen for this session; cite a fact by its id, such as [f1]; knowledge_search finds more):\n";

/** Render the core under `budget`: facts in priority order until the next
 * one would not fit, then one marked line for those left out (K-6). */
export function renderCore(facts: readonly PinnedFact[], budget: number): { lines: string[]; served: PinnedFact[]; tokens: number; cut: number } {
  if (budget <= 0 || facts.length === 0) return { lines: [], served: [], tokens: 0, cut: 0 };
  const lines: string[] = [];
  const served: PinnedFact[] = [];
  let tokens = 0;
  const cutLine = (left: number) => `[more] ${left} more pinned ${left === 1 ? "fact" : "facts"} left out for the ${budget}-token budget: knowledge_search finds them`;
  for (const [index, entry] of facts.entries()) {
    const line = renderFact(entry.fact, `f${index + 1}`);
    const left = facts.length - index - 1;
    const reserve = left > 0 ? estimateTokens(cutLine(left)) + 1 : 0;
    const cost = estimateTokens(line) + (lines.length > 0 ? 1 : 0);
    if (tokens + cost + reserve > budget) break;
    lines.push(line);
    served.push(entry);
    tokens += cost;
  }
  const cut = facts.length - served.length;
  if (cut > 0) {
    const line = cutLine(cut);
    if (tokens + estimateTokens(line) + 1 <= budget || served.length === 0) {
      lines.push(line);
      tokens = estimateTokens(lines.join("\n"));
    }
  }
  return { lines, served, tokens, cut };
}

export interface PinnedMemory {
  /** The session's frozen core: built and stored at the session's first
   * turn, read back unchanged on every later one. */
  sessionCore(session: PinSession): PinnedCore;
  /** What the prompt inspector shows: the conversation's current core, or
   * the core a session starting now would get (nothing is stored). */
  peek(session: PinSession): PinnedCore;
  /** One `memory_changed` line for pinned facts that appeared or stopped
   * being current since the session froze its core and that no earlier line
   * reported; "" when there are none. */
  delta(sessionId: string): string;
}

export function createPinnedMemory(db: DatabaseSync, options: { now?: () => number } = {}): PinnedMemory {
  const now = options.now ?? Date.now;

  const current = (key: string) => db.prepare("SELECT * FROM knowledge_session WHERE session_key = ? ORDER BY epoch DESC LIMIT 1").get(key) as SessionRow | undefined;

  const runOf = (id: string, role: string, audience: readonly string[], project: string | null, asOf: number): RetrievalRun => ({
    kind: "session", id, role, audience: [...audience], ...(project ? { project } : {}), asOf,
  });

  const candidates = (run: RetrievalRun) => {
    const { pinned } = roleScopes(db, run);
    return pinned.length > 0 ? pinnedFacts(db, run, pinned) : [];
  };

  const build = (id: string, session: PinSession, at: number) => {
    const audience = [...new Set(session.audience)].sort();
    const budget = pinnedBudget(session.role, audience);
    const run = runOf(id, session.role, audience, session.project ?? null, at);
    const facts = budget > 0 ? candidates(run) : [];
    const core = renderCore(facts, budget);
    return { audience, budget, facts, core, text: core.lines.length > 0 ? `${HEADER}${core.lines.join("\n")}\n` : "" };
  };

  const asCore = (row: SessionRow): PinnedCore => ({
    sessionId: row.id, text: row.core_text, tokens: row.core_tokens, budget: row.budget_tokens,
    served: (JSON.parse(row.snapshot_json) as number[]).length - row.cut_count, cut: row.cut_count,
  });

  return {
    sessionCore(session) {
      return inTransaction(db, () => {
        const latest = current(session.key);
        if (latest && !session.fresh) return asCore(latest);
        const epoch = (latest?.epoch ?? 0) + 1;
        const id = `${session.key}#${epoch}`;
        const at = now();
        const built = build(id, session, at);
        db.prepare(`INSERT INTO knowledge_session (id, session_key, epoch, role_id, audience_json, project, started_at, budget_tokens, core_text, core_tokens, cut_count, snapshot_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          id, session.key, epoch, session.role, JSON.stringify(built.audience), session.project ?? null, at, built.budget,
          built.text, built.core.tokens, built.core.cut, JSON.stringify(built.facts.map((entry) => entry.fact.id)),
        );
        const served = db.prepare("INSERT INTO session_served (session_id, fact_id, moment, short_id, served_at) VALUES (?, ?, 'pin', ?, ?)");
        built.core.served.forEach((entry, index) => served.run(id, entry.fact.id, index + 1, at));
        return { sessionId: id, text: built.text, tokens: built.core.tokens, budget: built.budget, served: built.core.served.length, cut: built.core.cut };
      });
    },

    peek(session) {
      const latest = current(session.key);
      if (latest && !session.fresh) return asCore(latest);
      const built = build(`${session.key}#preview`, session, now());
      return { sessionId: "", text: built.text, tokens: built.core.tokens, budget: built.budget, served: built.core.served.length, cut: built.core.cut };
    },

    delta(sessionId) {
      return inTransaction(db, () => {
        const row = db.prepare("SELECT * FROM knowledge_session WHERE id = ?").get(sessionId) as SessionRow | undefined;
        if (!row || row.budget_tokens === 0) return "";
        const at = now();
        const run = runOf(row.id, row.role_id, JSON.parse(row.audience_json) as string[], row.project, at);
        const facts = candidates(run);
        const visible = new Set(facts.map((entry) => entry.fact.id));
        const snapshot = new Set(JSON.parse(row.snapshot_json) as number[]);
        const announced = new Set(JSON.parse(row.announced_json) as number[]);
        const pinnedServed = (db.prepare("SELECT fact_id FROM session_served WHERE session_id = ? AND moment = 'pin' ORDER BY short_id").all(row.id) as { fact_id: number }[])
          .map((entry) => entry.fact_id);
        const added = facts.filter((entry) => !snapshot.has(entry.fact.id) && !announced.has(entry.fact.id));
        const gone = pinnedServed.filter((id) => !visible.has(id) && !announced.has(id));
        if (added.length === 0 && gone.length === 0) return "";

        const named: string[] = [];
        const already = new Set((db.prepare("SELECT fact_id FROM session_served WHERE session_id = ?").all(row.id) as { fact_id: number }[]).map((entry) => entry.fact_id));
        let next = (db.prepare("SELECT coalesce(max(short_id), 0) AS n FROM session_served WHERE session_id = ?").get(row.id) as { n: number }).n;
        const serve = db.prepare("INSERT INTO session_served (session_id, fact_id, moment, short_id, served_at) VALUES (?, ?, 'delta', ?, ?)");
        for (const entry of added.filter((candidate) => candidate.sensitivity === "health")) {
          if (already.has(entry.fact.id)) continue;
          next += 1;
          serve.run(row.id, entry.fact.id, next, at);
          named.push(renderFact(entry.fact, `f${next}`));
        }
        db.prepare("UPDATE knowledge_session SET announced_json = ? WHERE id = ?")
          .run(JSON.stringify([...announced, ...added.map((entry) => entry.fact.id), ...gone].sort((a, b) => a - b)), row.id);

        const total = added.length + gone.length;
        const parts = [added.length ? `${added.length} new` : "", gone.length ? `${gone.length} no longer current` : ""].filter(Boolean).join(", ");
        const line = `memory_changed: ${total} pinned ${total === 1 ? "fact" : "facts"} (${parts}) since this session started; call knowledge_get pinned to see them.`;
        return named.length ? `${line} Health and safety, in full: ${named.join(" ")}` : line;
      });
    },
  };
}

/** The prompt parts with the pinned core in place of v1 memory: the core
 * where "About the user" was, and no MEMORY.md. With no core (before the
 * owner's switch) the parts are returned as they are, so v1's prompt is
 * byte for byte what it was. */
export function withPinnedCore(parts: PromptPart[], core: PinnedCore | null): PromptPart[] {
  if (!core) return parts;
  return parts.map((part) => {
    if (part.id === "user-profile") return { id: "pinned-memory", label: `Pinned memory (${core.tokens} tokens${core.cut ? `, ${core.cut} left out` : ""})`, text: core.text };
    if (part.id === "memory") return { ...part, text: "" };
    return part;
  });
}
