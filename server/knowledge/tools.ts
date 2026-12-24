// K-13: the three knowledge tools, on demand (rnd/knowledge-and-store.md 3.0
// R4, R5, R9 and 3.3; knowledge-slices K-13).
//
// - knowledge_search(query): retrieve() at the tool moment, packed lines.
// - knowledge_get(ref): a fact with its sources and quoted spans (f3 or
//   f:12), an entity's facts (ent:7), an old note (ep:5), or the pinned
//   facts as they are now (pinned, which a memory_changed line points to).
// - knowledge_note(text, keep): a note for this conversation only (scope
//   run:<session>), or with keep a fact proposed for the owner's review
//   (trust bot, never active).
//
// Each tool works in the conversation's session (K-11): its audience, role
// and project as frozen at the session's start, and its served set. A fact
// the session already has comes back by its short id only (R4, K-9); a new
// one gets the session's next short id (R5), continuing from the pinned
// core. Facts are read only through retrieve.ts and written only through the
// store, so the audience filter and the ledger hold here too (K-2, K-3).
import type { DatabaseSync } from "node:sqlite";

import { isOwnerOnly, isPeer } from "./audience.ts";
import { hasNeverSave } from "./never-save.ts";
import { estimateTokens, renderFact } from "./pack.ts";
import { createPinnedMemory, GONE_LABELS, latestSession, serveFacts, servedShortIds, withShortIds, type SessionContext } from "./pinned.ts";
import { knowledgeGet, retrieve, type QueryVector, type RetrievalBudget, type RetrievalRun } from "./retrieve.ts";
import { normaliseName, type KnowledgeStore } from "./store.ts";

/** Per call, by role (3.5): 8 facts and 1,000 tokens for the lead and the
 * personal roles, 10 and 1,500 for the dev roles. */
export const TOOL_BUDGETS: Readonly<Record<string, RetrievalBudget>> = {
  lead: { maxFacts: 8, maxTokens: 1_000 },
  general: { maxFacts: 8, maxTokens: 1_000 },
  builder: { maxFacts: 10, maxTokens: 1_500 },
  verifier: { maxFacts: 10, maxTokens: 1_500 },
  planner: { maxFacts: 10, maxTokens: 1_500 },
  designer: { maxFacts: 10, maxTokens: 1_500 },
  mechanical: { maxFacts: 10, maxTokens: 1_500 },
};
const DEFAULT_BUDGET: RetrievalBudget = { maxFacts: 8, maxTokens: 1_000 };
export const NOTE_MAX_CHARS = 1_000;
const MAX_QUERY_CHARS = 500;

export type KnowledgeToolResult = { ok: true; text: string } | { ok: false; status: number; error: string };

export interface KnowledgeTools {
  /** `vector`: the query's vector when the vector search add-on is on (K-19). */
  search(botId: string, threadId: string, query: unknown, vector?: QueryVector | null): KnowledgeToolResult;
  get(botId: string, threadId: string, ref: unknown): KnowledgeToolResult;
  note(botId: string, threadId: string, text: unknown, keep: unknown): KnowledgeToolResult;
}

const NO_SESSION: KnowledgeToolResult = { ok: false, status: 409, error: "Knowledge is not on in this conversation yet." };
const budgetOf = (session: SessionContext) => TOOL_BUDGETS[session.role] ?? DEFAULT_BUDGET;

/** Where a kept note goes for the owner's review: the run's project, the
 * owner's own scope in their 1:1, else the peer's scope with them. None for
 * any other audience: a note it may keep must have a scope its readers own. */
function keepScope(session: SessionContext): string | null {
  if (session.project) return `project:${session.project}`;
  if (isOwnerOnly(session.audience)) return "personal:owner";
  const peers = session.audience.filter(isPeer);
  return peers.length === 1 ? peers[0]! : null;
}

export function createKnowledgeTools(db: DatabaseSync, store: KnowledgeStore, options: { now?: () => number } = {}): KnowledgeTools {
  const now = options.now ?? Date.now;
  const pinned = createPinnedMemory(db, { now });

  // The session's bot decides its scopes (M8); a session from before 0076
  // is the calling bot's, whose conversation it is.
  const runOf = (session: SessionContext, at: number, botId: string): RetrievalRun => ({
    kind: "session", id: session.id, role: session.role, audience: session.audience, ...(session.project ? { project: session.project } : {}),
    botId: session.botId ?? botId, asOf: at, ...(session.carried.length ? { carried: session.carried } : {}),
  });
  // A fact the memory index showed has no short id (M9): named by its id.
  const shortList = (ids: readonly number[], shortIds: ReadonlyMap<number, number>) => ids.map((id) => (shortIds.has(id) ? `f${shortIds.get(id)}` : `f:${id}`)).join(", ");

  /** Serve the fact refs a result shows in full and write them as short ids. */
  function served(session: SessionContext, lines: readonly string[], refs: readonly string[], at: number): string[] {
    const ids = refs.filter((ref) => ref.startsWith("f:")).map((ref) => Number(ref.slice(2)));
    return withShortIds(lines, serveFacts(db, session.id, ids, "tool", at));
  }

  return {
    search(botId, threadId, query, vector) {
      if (typeof query !== "string" || !query.trim()) return { ok: false, status: 400, error: "query is the question to search memory for" };
      if (query.length > MAX_QUERY_CHARS) return { ok: false, status: 400, error: `query is at most ${MAX_QUERY_CHARS} characters` };
      const session = latestSession(db, botId, threadId);
      if (!session) return NO_SESSION;
      const at = now();
      const already = servedShortIds(db, session.id);
      const slice = retrieve(db, runOf(session, at, botId), query, "tool", budgetOf(session), { now, served: new Set(already.keys()), ...(vector ? { vector } : {}) });
      const lines = served(session, slice.lines, slice.served, at);
      if (slice.repeated.length) lines.push(`already in context: ${shortList(slice.repeated, already)}`);
      return { ok: true, text: lines.join("\n") };
    },

    get(botId, threadId, ref) {
      if (typeof ref !== "string" || !ref.trim()) return { ok: false, status: 400, error: "ref is f3, f:12, ent:7, ep:5 or pinned" };
      const session = latestSession(db, botId, threadId);
      if (!session) return NO_SESSION;
      const at = now();
      const asked = ref.trim();
      const budget = budgetOf(session);
      if (asked === "pinned") {
        const current = pinned.pinnedNow(session.id);
        const before = servedShortIds(db, session.id);
        const facts = (current?.facts ?? []).slice(0, budget.maxFacts);
        const shortIds = serveFacts(db, session.id, facts.map((entry) => entry.fact.id), "tool", at);
        const lines: string[] = [];
        for (const entry of facts) {
          const line = `${renderFact(entry.fact, `f${shortIds.get(entry.fact.id)}`)}${current!.added.has(entry.fact.id) ? " (new since this session started)" : ""}`;
          if (estimateTokens([...lines, line].join("\n")) > budget.maxTokens) break;
          lines.push(line);
        }
        const left = (current?.facts.length ?? 0) - lines.length;
        if (left > 0) lines.push(`[more] ${left} more pinned ${left === 1 ? "fact" : "facts"}: knowledge_search finds them`);
        for (const reason of ["superseded", "withdrawn", "hidden"] as const) {
          const ids = (current?.gone ?? []).filter((entry) => entry.reason === reason).map((entry) => entry.factId);
          if (ids.length) lines.push(`${GONE_LABELS[reason].list}: ${shortList(ids, before)}`);
        }
        return { ok: true, text: lines.length ? lines.join("\n") : "no pinned facts in this conversation" };
      }
      // A short id names a fact this session was served; anything else is
      // read as the global ref it is. Either way the run's filter decides.
      const short = /^f([1-9]\d*)$/.exec(asked);
      let global = asked;
      if (short) {
        const id = [...servedShortIds(db, session.id)].find(([, value]) => value === Number(short[1]))?.[0];
        if (id === undefined) return { ok: true, text: `not found: ${asked}` };
        global = `f:${id}`;
      }
      const result = knowledgeGet(db, runOf(session, at, botId), global, budget, { now });
      if (!result.found) return { ok: true, text: `not found: ${asked}` };
      return { ok: true, text: served(session, result.lines, result.served, at).join("\n") };
    },

    note(botId, threadId, text, keep) {
      if (typeof text !== "string" || !text.trim()) return { ok: false, status: 400, error: "text is the note, one or two plain sentences" };
      const note = text.replace(/\s+/g, " ").trim();
      if (note.length > NOTE_MAX_CHARS) return { ok: false, status: 400, error: `a note is at most ${NOTE_MAX_CHARS} characters` };
      // Said before anything is written: the episode would be redacted and
      // its span would no longer be the note, so the whole note failed with
      // a span error and its other facts were lost (live verification).
      if (hasNeverSave(note)) return { ok: false, status: 400, error: "This note holds something memory never keeps (a password, key, code, card, bank or id number): note the rest without it." };
      if (keep !== undefined && typeof keep !== "boolean") return { ok: false, status: 400, error: "keep is true or false" };
      const session = latestSession(db, botId, threadId);
      if (!session) return NO_SESSION;
      const kept = keep === true;
      const scope = kept ? keepScope(session) : `run:${session.id}`;
      if (!scope) return { ok: false, status: 409, error: "This conversation's notes can't be kept: keep it for this conversation only." };
      const at = now();
      const actor = `bot:${botId}` as const;
      const episodeId = store.addEpisode({
        kind: "document", sourceRef: `knowledge_note:${session.id}`, principal: actor, trust: "bot", scope, occurredAt: at, text: note, audience: session.audience,
      }, actor);
      const topic = db.prepare("SELECT id FROM entity WHERE scope = ? AND kind = 'topic' AND normalised_name = ? AND merged_into IS NULL ORDER BY id LIMIT 1")
        .get(scope, normaliseName("notes")) as { id: number } | undefined;
      const subject = topic?.id ?? store.addEntity({ kind: "topic", name: "notes", scope }, actor);
      // A bot's note is never an active fact outside its own conversation:
      // kept, it waits for the owner as a proposal (KS10).
      const factId = store.addFact({
        subjectEntityId: subject, predicate: "note", object: { literal: "note" }, statement: note, scope, audience: session.audience,
        status: kept ? "proposed" : "active", confidence: 0.5, trust: "bot",
      }, [{ episodeId, quotedSpan: note, start: 0, end: note.length }], actor);
      const shortId = serveFacts(db, session.id, [factId], "tool", at).get(factId);
      return { ok: true, text: kept ? `proposed for the owner's review as f${shortId}` : `noted as f${shortId}, for this conversation only` };
    },
  };
}
