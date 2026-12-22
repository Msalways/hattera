// K-11: the pinned core, frozen per session (rnd/knowledge-and-store.md 3.0,
// R1, R4, R5, KS8 and 3.5; knowledge-slices K-11).
//
// At a session's start the core is built once from the role's pinned scopes
// (role_knowledge_scopes, K-09) under the session's audience and the role's
// budget, and stored with the session (migration 0054). Every later turn of
// that session sends the same bytes, whatever is written meanwhile (K-4):
// nothing retrieved enters a running session's prefix. A pinned fact that
// appears or leaves the session's view mid-session reaches the session as
// one `memory_changed: ...` line in front of the person's next message (which
// says why: replaced, withdrawn, or only no longer visible to the bot), and
// takes full effect at the next session. The change counts as reported only
// once the turn carrying the line was sent (announce); a turn that failed
// before that leaves it owed to the next one. A health or safety fact is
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
import { TEAM_MEMORY_PROMPT, type PromptPart } from "../system-prompt.ts";
import { isOwnerOnly, roleScopes } from "./audience.ts";
import { entityRef, estimateTokens, factRef, renderFact } from "./pack.ts";
import { STANDING_RULE } from "./predicates.ts";
import { goneReasons, pinnedFacts, type GoneFact, type GoneReason, type PinnedFact, type RetrievalRun } from "./retrieve.ts";

/** Memory index budgets in tokens, by role and audience kind: `owner` when
 * the audience is exactly the owner, `peer` otherwise. Roles not listed pin
 * nothing. M9: the index holds values, not whole facts, so it needs about a
 * third of the old pinned core's 1,200 and 1,000 tokens. Coding roles pin
 * only the owner's work preferences (0078), in a small index for the owner
 * alone. */
const CODING_INDEX = { owner: 150, peer: 0 };
export const PINNED_BUDGETS: Readonly<Record<string, { owner: number; peer: number }>> = {
  lead: { owner: 500, peer: 150 },
  general: { owner: 400, peer: 0 },
  worker: CODING_INDEX,
  planner: CODING_INDEX,
  builder: CODING_INDEX,
  designer: CODING_INDEX,
  verifier: CODING_INDEX,
  mechanical: CODING_INDEX,
};

export function pinnedBudget(role: string, audience: readonly string[]): number {
  const budget = PINNED_BUDGETS[role];
  return budget ? budget[isOwnerOnly(audience) ? "owner" : "peer"] : 0;
}

/** The working roles a bot may be bound to (0006), in the order a bot bound
 * to several takes its conversation's role from. */
const WORKING_ROLES = ["planner", "builder", "designer", "verifier", "mechanical"] as const;

/** The knowledge role of a coding bot's own conversation and of a delegated
 * run with no role (0077): its project, its role and its run only. */
export const WORKER_ROLE = "worker";

/** The role a bot's own conversation runs as, for its memory's default
 * (least privilege, 0077; the owner's grants replace it per bot):
 * - the lead, if it is one of `leadBotIds`: the lead role's bots as routing
 *   reads them (roles.ts), the ones the owner bound or, while the owner has
 *   bound none, the Chief of Staff. Memory asks routing rather than reading
 *   bot_roles itself: with its own copy of the rule, a Chief of Staff that
 *   led every delegation still had its memory run as `general` (live
 *   verification, 2026-12-20);
 * - else a working role the owner bound it to (builder, planner, ...);
 * - else `worker` when the conversation is in a project, as a coding bot's
 *   is: a "Coding partner" works in a project's folder, so it reads that
 *   project and not the owner's personal memory;
 * - else the general personal role (an assistant, inbox, ops bot).
 * A delegated run brings its own role (K-12). */
export function conversationRole(db: DatabaseSync, botId: string, project: string | null | undefined, leadBotIds: readonly string[]): string {
  if (leadBotIds.includes(botId)) return "lead";
  const bound = new Set((db.prepare("SELECT role_id FROM bot_roles WHERE bot_id = ?").all(botId) as { role_id: string }[]).map((row) => row.role_id));
  const working = WORKING_ROLES.find((role) => bound.has(role));
  if (working) return working;
  return project ? WORKER_ROLE : "general";
}

export interface PinSession {
  /** The conversation: a bot in a thread on one engine. */
  key: string;
  /** The bot the conversation is with: its memory grants, when the owner
   * set them, decide the scopes instead of the role's recipe (M8). Null
   * only for a reader that is no bot's (the owner's own preview). */
  botId: string | null;
  /** The conversation's context was rebuilt (a rewind or a compaction):
   * a new session starts and gets a new core. */
  fresh: boolean;
  role: string;
  audience: readonly string[];
  /** The project the conversation reads memory for. When it is not the
   * one the latest session froze (the thread came to work in a project,
   * or in another one), a new session starts (project-scope-plan 4.5): its
   * core, `knowledge_note` and the tools follow the project. Without
   * `fresh` the conversation itself goes on: the new session keeps the
   * short ids the conversation was given (`fN` still names the same fact)
   * and reads the conversation-only notes of the sessions it continues. */
  project?: string;
}

/** The latest session is still the conversation's: no rebuild was asked
 * for and the conversation's project is the one it froze. */
const continues = (latest: SessionRow | undefined, session: PinSession): boolean =>
  latest !== undefined && !session.fresh && latest.project === (session.project ?? null);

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
  id: string; epoch: number; role_id: string; audience_json: string; project: string | null; bot_id: string | null; started_at: number;
  budget_tokens: number; core_text: string; core_tokens: number; cut_count: number; snapshot_json: string; announced_json: string; carried_json: string;
}

const HEADER = "\n\nMemory index (frozen for this session; one line per topic, most important first, values only;"
  + " knowledge_get ent:N reads a topic in full with its links, knowledge_search finds facts by words; cite the f ids they give):\n";

/** The longest value an index item shows, and the longest note. */
const VALUE_MAX = 48;
const NOTE_MAX = 56;
/** The longest standing rule an index item shows: its fact ref reads it in
 * full (knowledge_get), so one long rule never crowds out the facts after it. */
const RULE_MAX = 120;

/** Cut at a word boundary under `max` characters, marked with "...". */
function shorten(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 3);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}...`;
}

/** One fact as an index item: its relation and value ("lives in Antwerp",
 * "was Ghent" when it changed lately, "possibly outdated" when a newer
 * value disputes it); a note, whose value says nothing, as the start of
 * its statement. A standing rule (F2b) shows the owner's own words up to
 * RULE_MAX with its fact ref, and "..." when cut, so the bot knows to read it
 * whole before relying on it. */
export function indexItem(entry: PinnedFact): string {
  const outdated = entry.fact.outdated ? " (possibly outdated)" : "";
  if (entry.predicate === STANDING_RULE) {
    // Held for a project not registered yet (in the owner's work preferences, its subject the project): named as that project's.
    const held = entry.fact.scope === "work_prefs:owner" && entry.fact.entity.name !== "owner" ? ` for project ${shorten(entry.fact.entity.name, VALUE_MAX)}` : "";
    return `standing rule${held} [${factRef(entry.fact.id)}]: ${shorten(entry.fact.statement, RULE_MAX)}${outdated}`;
  }
  if (entry.predicate === "note" || !entry.value) return `${shorten(entry.fact.statement, NOTE_MAX)}${outdated}`;
  const was = entry.fact.was ? ` (was ${shorten(entry.fact.was.value, VALUE_MAX)})` : "";
  return `${entry.predicate.replaceAll("_", " ")} ${shorten(entry.value, VALUE_MAX)}${was}${outdated}`;
}

/** M9: the memory index under `budget`. Facts in priority order, each as a
 * short item on its topic's line (its subject entity, named with its ref so
 * knowledge_get reads it in full); topics in the order of their first fact.
 * Stops at the first fact that would not fit, so the index is a prefix of
 * the facts, then one marked line for those left out (K-6). Nothing in it
 * depends on the clock: the same facts give the same bytes. */
export function renderCore(facts: readonly PinnedFact[], budget: number): { lines: string[]; served: PinnedFact[]; tokens: number; cut: number } {
  if (budget <= 0 || facts.length === 0) return { lines: [], served: [], tokens: 0, cut: 0 };
  const topics = new Map<number, { head: string; items: string[] }>();
  const served: PinnedFact[] = [];
  const render = () => [...topics.values()].map((topic) => `${topic.head}: ${topic.items.join("; ")}`);
  const cutLine = (left: number) => `[more] ${left} more ${left === 1 ? "fact" : "facts"} left out for the ${budget}-token budget: knowledge_search finds them`;
  for (const [index, entry] of facts.entries()) {
    const { id, name } = entry.fact.entity;
    const topic = topics.get(id);
    const item = indexItem(entry);
    if (topic) topic.items.push(item);
    else topics.set(id, { head: `${shorten(name, VALUE_MAX)} [${entityRef(id)}]`, items: [item] });
    const left = facts.length - index - 1;
    const reserve = left > 0 ? estimateTokens(cutLine(left)) + 1 : 0;
    if (estimateTokens(render().join("\n")) + reserve > budget) {
      if (topic) topic.items.pop();
      else topics.delete(id);
      break;
    }
    served.push(entry);
  }
  const lines = render();
  const cut = facts.length - served.length;
  if (cut > 0 && (estimateTokens([...lines, cutLine(cut)].join("\n")) <= budget || served.length === 0)) lines.push(cutLine(cut));
  return { lines, served, tokens: estimateTokens(lines.join("\n")), cut };
}

/** How the change line and `knowledge_get pinned` name each reason. */
export const GONE_LABELS: Readonly<Record<GoneReason, { one: string; many: string; list: string }>> = {
  superseded: { one: "replaced by a newer fact", many: "replaced by newer facts", list: "replaced by a newer fact" },
  withdrawn: { one: "retracted, ended or deleted", many: "retracted, ended or deleted", list: "retracted, ended or deleted" },
  hidden: {
    one: "no longer visible to this bot", many: "no longer visible to this bot",
    list: "no longer visible to this bot (its memory access changed; not outdated or false)",
  },
};
const GONE_ORDER: readonly GoneReason[] = ["superseded", "withdrawn", "hidden"];

/** The facts a session's index showed: the first ones it considered, as
 * renderCore keeps a prefix (the same for a core frozen before M9). */
const indexed = (row: { snapshot_json: string; cut_count: number }) => {
  const snapshot = JSON.parse(row.snapshot_json) as number[];
  return snapshot.slice(0, snapshot.length - row.cut_count);
};

export interface PinnedMemory {
  /** The session's frozen core: built and stored at the session's first
   * turn, read back unchanged on every later one. */
  sessionCore(session: PinSession): PinnedCore;
  /** What the prompt inspector shows: the conversation's current core, or
   * the core a session starting now would get (nothing is stored). */
  peek(session: PinSession): PinnedCore;
  /** The `memory_changed` line the session is owed: pinned facts that
   * appeared or stopped being current since it froze its core and that no
   * line sent so far reported; null when there are none. Reads only, so a
   * turn that is never sent leaves the change owed. */
  pendingChange(sessionId: string): PinnedChange | null;
  /** Record a change as reported, once the turn that carried its line was
   * sent: its facts are not reported again, and the health facts it named
   * are served to the session under their short ids. */
  announce(change: PinnedChange): void;
  /** The pinned facts as they are now, for `knowledge_get pinned` (K-13):
   * every current one, which of them are new since the session froze its
   * core, and the frozen ones that left its view, each with its reason. */
  pinnedNow(sessionId: string): { facts: PinnedFact[]; added: Set<number>; gone: GoneFact[] } | null;
}

export interface PinnedChange {
  sessionId: string;
  /** One line, for the front of the person's next message. */
  line: string;
  /** Fact ids the line reports. */
  changed: number[];
  /** Health facts named in full, with the short ids the line gives them. */
  named: { factId: number; shortId: number }[];
}

export function createPinnedMemory(db: DatabaseSync, options: { now?: () => number } = {}): PinnedMemory {
  const now = options.now ?? Date.now;

  const current = (key: string) => db.prepare("SELECT * FROM knowledge_session WHERE session_key = ? ORDER BY epoch DESC LIMIT 1").get(key) as SessionRow | undefined;

  const runOf = (id: string, role: string, audience: readonly string[], project: string | null, botId: string | null, asOf: number, carried: readonly string[] = []): RetrievalRun => ({
    kind: "session", id, role, audience: [...audience], ...(project ? { project } : {}), botId, asOf, ...(carried.length ? { carried } : {}),
  });

  const candidates = (run: RetrievalRun) => {
    const { pinned } = roleScopes(db, run);
    return pinned.length > 0 ? pinnedFacts(db, run, pinned) : [];
  };

  const build = (id: string, session: PinSession, at: number) => {
    const audience = [...new Set(session.audience)].sort();
    const budget = pinnedBudget(session.role, audience);
    const run = runOf(id, session.role, audience, session.project ?? null, session.botId, at);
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
        if (latest && continues(latest, session)) return asCore(latest);
        const epoch = (latest?.epoch ?? 0) + 1;
        const id = `${session.key}#${epoch}`;
        const at = now();
        const built = build(id, session, at);
        // Only the project changed: the conversation goes on, with its notes
        // and its short ids.
        const carried = latest && !session.fresh ? [...(JSON.parse(latest.carried_json) as string[]), latest.id] : [];
        db.prepare(`INSERT INTO knowledge_session (id, session_key, epoch, role_id, audience_json, project, bot_id, started_at, budget_tokens, core_text, core_tokens, cut_count, snapshot_json, carried_json)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          id, session.key, epoch, session.role, JSON.stringify(built.audience), session.project ?? null, session.botId, at, built.budget,
          built.text, built.core.tokens, built.core.cut, JSON.stringify(built.facts.map((entry) => entry.fact.id)), JSON.stringify(carried),
        );
        if (latest && !session.fresh) {
          db.prepare(`INSERT INTO session_served (session_id, fact_id, moment, short_id, served_at)
            SELECT ?, fact_id, moment, short_id, served_at FROM session_served WHERE session_id = ?`).run(id, latest.id);
        }
        // M9: the index names values, not whole facts, so it serves none:
        // a read gives a fact in full, with the session's next short id.
        return { sessionId: id, text: built.text, tokens: built.core.tokens, budget: built.budget, served: built.core.served.length, cut: built.core.cut };
      });
    },

    peek(session) {
      const latest = current(session.key);
      if (latest && continues(latest, session)) return asCore(latest);
      const built = build(`${session.key}#preview`, session, now());
      return { sessionId: "", text: built.text, tokens: built.core.tokens, budget: built.budget, served: built.core.served.length, cut: built.core.cut };
    },

    pinnedNow(sessionId) {
      const row = db.prepare("SELECT * FROM knowledge_session WHERE id = ?").get(sessionId) as SessionRow | undefined;
      if (!row) return null;
      const at = now();
      const facts = row.budget_tokens === 0 ? [] : candidates(runOf(row.id, row.role_id, JSON.parse(row.audience_json) as string[], row.project, row.bot_id, at, JSON.parse(row.carried_json) as string[]));
      const visible = new Set(facts.map((entry) => entry.fact.id));
      const snapshot = new Set(JSON.parse(row.snapshot_json) as number[]);
      return {
        facts, added: new Set(facts.filter((entry) => !snapshot.has(entry.fact.id)).map((entry) => entry.fact.id)),
        gone: goneReasons(db, indexed(row).filter((id) => !visible.has(id)), at),
      };
    },

    pendingChange(sessionId) {
      const row = db.prepare("SELECT * FROM knowledge_session WHERE id = ?").get(sessionId) as SessionRow | undefined;
      if (!row || row.budget_tokens === 0) return null;
      const at = now();
      const run = runOf(row.id, row.role_id, JSON.parse(row.audience_json) as string[], row.project, row.bot_id, at, JSON.parse(row.carried_json) as string[]);
      const facts = candidates(run);
      const visible = new Set(facts.map((entry) => entry.fact.id));
      const snapshot = new Set(JSON.parse(row.snapshot_json) as number[]);
      const announced = new Set(JSON.parse(row.announced_json) as number[]);
      const added = facts.filter((entry) => !snapshot.has(entry.fact.id) && !announced.has(entry.fact.id));
      const gone = indexed(row).filter((id) => !visible.has(id) && !announced.has(id));
      if (added.length === 0 && gone.length === 0) return null;

      // Health facts get the session's next short ids now; announce() serves
      // them under exactly these ids once the line has been sent.
      const already = new Set((db.prepare("SELECT fact_id FROM session_served WHERE session_id = ?").all(row.id) as { fact_id: number }[]).map((entry) => entry.fact_id));
      let next = (db.prepare("SELECT coalesce(max(short_id), 0) AS n FROM session_served WHERE session_id = ?").get(row.id) as { n: number }).n;
      const named: { factId: number; shortId: number }[] = [];
      const namedLines: string[] = [];
      for (const entry of added.filter((candidate) => candidate.sensitivity === "health" && !already.has(candidate.fact.id))) {
        next += 1;
        named.push({ factId: entry.fact.id, shortId: next });
        namedLines.push(renderFact(entry.fact, `f${next}`));
      }
      // A fact that only left this bot's view (its access changed) is not
      // a change in the fact: said so plainly, so the bot never reports a
      // true fact as outdated or false.
      const reasons = goneReasons(db, gone, at);
      const counted = (reason: GoneReason) => reasons.filter((entry) => entry.reason === reason).length;
      const total = added.length + gone.length;
      const parts = [
        added.length ? `${added.length} new` : "",
        ...GONE_ORDER.map((reason) => {
          const count = counted(reason);
          return count ? `${count} ${count === 1 ? GONE_LABELS[reason].one : GONE_LABELS[reason].many}` : "";
        }),
      ].filter(Boolean).join(", ");
      const hidden = counted("hidden");
      const hiddenNote = hidden === 0 ? "" : ` ${hidden === 1 ? "The fact no longer visible was" : `The ${hidden} facts no longer visible were`} not changed:`
        + " the owner changed what this bot's memory may read. Do not treat them as outdated or false; just do not use them here.";
      const line = `memory_changed: ${total} pinned ${total === 1 ? "fact" : "facts"} (${parts}) since this session started; call knowledge_get pinned to see what is pinned now.${hiddenNote}`;
      return {
        sessionId: row.id, line: namedLines.length ? `${line} Health and safety, in full: ${namedLines.join(" ")}` : line,
        changed: [...added.map((entry) => entry.fact.id), ...gone], named,
      };
    },

    announce(change) {
      inTransaction(db, () => {
        const row = db.prepare("SELECT announced_json FROM knowledge_session WHERE id = ?").get(change.sessionId) as { announced_json: string } | undefined;
        if (!row) throw new Error(`knowledge session ${change.sessionId} does not exist`);
        const at = now();
        const served = db.prepare("SELECT fact_id, short_id FROM session_served WHERE session_id = ?").all(change.sessionId) as { fact_id: number; short_id: number }[];
        const byFact = new Map(served.map((entry) => [entry.fact_id, entry.short_id]));
        const insert = db.prepare("INSERT INTO session_served (session_id, fact_id, moment, short_id, served_at) VALUES (?, ?, 'delta', ?, ?)");
        for (const entry of change.named) {
          // Two turns of one session carried the same change: served once.
          if (byFact.has(entry.factId)) continue;
          insert.run(change.sessionId, entry.factId, entry.shortId, at);
        }
        const announced = new Set([...(JSON.parse(row.announced_json) as number[]), ...change.changed]);
        db.prepare("UPDATE knowledge_session SET announced_json = ? WHERE id = ?").run(JSON.stringify([...announced].sort((a, b) => a - b)), change.sessionId);
      });
    },
  };
}

/** A conversation's session short ids (`f3`) as fact ids, read from its
 * latest session's served set; null for an id it never served. A brief may
 * name facts this way (K-12). */
export function sessionShortIds(db: DatabaseSync, botId: string, threadId: string): (ref: string) => number | null {
  const session = latestSession(db, botId, threadId);
  return (ref) => {
    const short = /^f([1-9]\d*)$/.exec(ref);
    if (!session || !short) return null;
    const row = db.prepare("SELECT fact_id FROM session_served WHERE session_id = ? AND short_id = ?").get(session.id, Number(short[1])) as { fact_id: number } | undefined;
    return row?.fact_id ?? null;
  };
}

/** The prompt parts with the pinned core in place of v1 memory: the core
 * where "About the user" was, and no MEMORY.md. With no core (before the
 * owner's switch) the parts are returned as they are, so v1's prompt is
 * byte for byte what it was. */
export function withPinnedCore(parts: PromptPart[], core: PinnedCore | null): PromptPart[] {
  if (!core) return parts;
  return parts.map((part) => {
    if (part.id === "user-profile") return { id: "pinned-memory", label: `Memory index (${core.tokens} tokens${core.cut ? `, ${core.cut} left out` : ""})`, text: core.text };
    if (part.id === "memory") return { ...part, text: "" };
    // K-13: the v1 memory tools are hidden after the switch, so the prompt
    // stops naming them (session_search, propose_team_memory).
    if (part.id === "recall") return { ...part, text: "" };
    if (part.id === "team-memory" && part.text.endsWith(TEAM_MEMORY_PROMPT)) return { ...part, text: part.text.slice(0, -TEAM_MEMORY_PROMPT.length) };
    return part;
  });
}

/** A session of a conversation, as the knowledge tools read it (K-13). */
export interface SessionContext {
  id: string;
  role: string;
  audience: string[];
  project: string | null;
  /** The bot the session belongs to (M8), null for one started before 0076. */
  botId: string | null;
  /** The earlier sessions of the conversation it continues (0087): their
   * conversation-only notes are its own. */
  carried: string[];
}

/** The latest session of a bot's conversation, or null when it has none
 * (before the owner's switch, nothing starts one). */
export function latestSession(db: DatabaseSync, botId: string, threadId: string): SessionContext | null {
  const prefix = `${botId}/${threadId}/`.replace(/[\\%_]/g, (char) => `\\${char}`);
  const row = db.prepare("SELECT id, role_id, audience_json, project, bot_id, carried_json FROM knowledge_session WHERE session_key LIKE ? ESCAPE '\\' ORDER BY started_at DESC, epoch DESC, id DESC LIMIT 1")
    .get(`${prefix}%`) as { id: string; role_id: string; audience_json: string; project: string | null; bot_id: string | null; carried_json: string } | undefined;
  return row ? {
    id: row.id, role: row.role_id, audience: JSON.parse(row.audience_json) as string[], project: row.project, botId: row.bot_id, carried: JSON.parse(row.carried_json) as string[],
  } : null;
}

/** The session's served set (R4): fact id to short id (R5). */
export function servedShortIds(db: DatabaseSync, sessionId: string): Map<number, number> {
  const rows = db.prepare("SELECT fact_id, short_id FROM session_served WHERE session_id = ? ORDER BY short_id").all(sessionId) as { fact_id: number; short_id: number }[];
  return new Map(rows.map((row) => [row.fact_id, row.short_id]));
}

/** Serve facts to a session: each new one gets the session's next short id,
 * continuing the numbering the pinned core and earlier results started. */
export function serveFacts(db: DatabaseSync, sessionId: string, factIds: readonly number[], moment: "tool" | "envelope", at: number): Map<number, number> {
  return inTransaction(db, () => {
    const map = servedShortIds(db, sessionId);
    let next = Math.max(0, ...map.values());
    const insert = db.prepare("INSERT INTO session_served (session_id, fact_id, moment, short_id, served_at) VALUES (?, ?, ?, ?, ?)");
    for (const id of factIds) {
      if (map.has(id)) continue;
      next += 1;
      insert.run(sessionId, id, moment, next, at);
      map.set(id, next);
    }
    return map;
  });
}

/** Lines with their `[f:<id>]` refs written as the session's short ids. */
export function withShortIds(lines: readonly string[], shortIds: ReadonlyMap<number, number>): string[] {
  return lines.map((line) => line.replace(/^\[f:(\d+)\]/, (whole, id: string) => {
    const short = shortIds.get(Number(id));
    return short === undefined ? whole : `[f${short}]`;
  }));
}
