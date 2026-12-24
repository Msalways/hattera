// K-10: every path that reads knowledge for someone, registered once
// (invariant K-2). The canary suite (canary.test.ts) runs each one for a
// peer's audience and for each dev role and fails if a planted private
// string, or the id of a hidden fact or episode, comes out; it also fails
// if a registered path is not exercised. The static guard (read-guard.test.ts)
// refuses SQL on the knowledge tables outside the store, retrieve() and the
// import and extraction writers, so a new reader has to come through here.
//
// A slice that adds a read path adds it here (K-11 pinned core, K-12 run
// envelope and K-13 tools: added; K-19 vectors: added, on the fake embedder
// and the brute-force index, the implementation every machine has).
import type { DatabaseSync } from "node:sqlite";

import { roleScopes } from "./audience.ts";
import { renderFact } from "./pack.ts";
import { buildEnvelope } from "./envelope.ts";
import { createPinnedMemory } from "./pinned.ts";
import { knowledgeGet, pinnedFacts, projectStandingRules, retrieve, standingRulesFor, standingRulesShown, type RetrievalBudget, type RetrievalMoment, type RetrievalRun } from "./retrieve.ts";
import { whyFact } from "./corrections.ts";
import { KnowledgeReviewError, reviewList } from "./review.ts";
import { createKnowledgeStore } from "./store.ts";
import { createKnowledgeTools } from "./tools.ts";
import { backfillWith } from "./embeddings.ts";
import { FAKE_MODEL_ID, fakeEmbed } from "./embedder/fake.ts";
import { bruteForceIndex } from "./vector-index.ts";

/** What a path is read with: the run (its audience and role), the queries
 * and refs a reader may try, and the clock. */
export interface ReadProbe {
  db: DatabaseSync;
  run: RetrievalRun;
  queries: readonly string[];
  /** `f:<id>`, `ent:<id>` and `ep:<id>` refs, hidden ones included. */
  refs: readonly string[];
  budget: RetrievalBudget;
  now: () => number;
  /** Project ids a path that reads one project's facts asks for, besides
   * the run's own project. */
  projects: readonly string[];
}

/** What a path gave its reader: the text it shows, and the fact and episode
 * refs it names (in text or as ids, a receipt's lists included). */
export interface ReadOutput {
  text: string;
  refs: string[];
}

export interface ReadPath {
  id: string;
  /** Where the path lives. */
  where: string;
  /** The path shows fact or episode text (not only ids or counts), so the
   * owner's own run must see a planted string through it. */
  showsText: boolean;
  read(probe: ReadProbe): ReadOutput;
}

const MOMENTS: readonly RetrievalMoment[] = ["pin", "envelope", "tool"];
/** Every scope kind: a caller that asks pinnedFacts() for more than its
 * role's pinned scopes still gets only what the run may search. */
const ALL_SCOPES = ["personal:*", "work_prefs:*", "project:*", "role:*", "run:*", "peer:*", "legacy:*"];
const REFS = /\b(?:f|ep):\d+\b/g;
const refsIn = (text: string) => [...new Set(text.match(REFS) ?? [])];

/** Fact and episode refs a receipt names, in any of its lists. */
function receiptRefs(row: { lists_json: string; served_json: string; decisions_json: string }): string[] {
  const refs = new Set<string>(JSON.parse(row.served_json) as string[]);
  const lists = JSON.parse(row.lists_json) as Record<string, unknown[]>;
  for (const [list, entries] of Object.entries(lists)) {
    for (const entry of entries) {
      const id = Array.isArray(entry) ? entry[0] : entry;
      if (typeof id === "string") refs.add(id);
      else if (typeof id === "number") refs.add(list === "legacy" ? `ep:${id}` : `f:${id}`);
    }
  }
  for (const ref of refsIn(row.decisions_json)) refs.add(ref);
  return [...refs];
}

export const KNOWLEDGE_READ_PATHS: readonly ReadPath[] = [
  {
    id: "retrieve",
    where: "server/knowledge/retrieve.ts retrieve(), at the three moments",
    showsText: true,
    read: (probe) => {
      const slices = MOMENTS.flatMap((moment) => probe.queries.map((query) => retrieve(probe.db, probe.run, query, moment, probe.budget, { now: probe.now })));
      const text = slices.map((slice) => slice.text).join("\n");
      return { text, refs: [...new Set([...refsIn(text), ...slices.flatMap((slice) => [...slice.served, ...slice.overflow])])] };
    },
  },
  {
    id: "vector-search",
    where: "server/knowledge/retrieve.ts retrieve() with the vector search add-on on (K-19): the vector list through the index's KNN, at the three moments",
    showsText: true,
    read: (probe) => {
      const index = bruteForceIndex(probe.db);
      backfillWith(probe.db, index, FAKE_MODEL_ID, (texts) => texts.map((text) => fakeEmbed(text, "document")), probe.now);
      const slices = MOMENTS.flatMap((moment) => probe.queries.map((query) => retrieve(probe.db, probe.run, query, moment, probe.budget, {
        now: probe.now, vector: { index, vector: fakeEmbed(query, "query"), modelId: FAKE_MODEL_ID },
      })));
      const text = slices.map((slice) => slice.text).join("\n");
      return { text, refs: [...new Set([...refsIn(text), ...slices.flatMap((slice) => [...slice.served, ...slice.overflow, ...slice.candidates.vector.map((id) => `f:${id}`)])])] };
    },
  },
  {
    id: "legacy-episodes",
    where: "server/knowledge/retrieve.ts retrieve(), its legacy list (K-02's imported episodes)",
    showsText: true,
    read: (probe) => {
      const slices = probe.queries.map((query) => retrieve(probe.db, probe.run, query, "tool", probe.budget, { now: probe.now }));
      const lines = slices.flatMap((slice) => slice.lines.filter((line) => line.startsWith("[ep:")));
      const refs = slices.flatMap((slice) => slice.candidates.legacy.map((id) => `ep:${id}`));
      return { text: lines.join("\n"), refs: [...new Set([...refsIn(lines.join("\n")), ...refs])] };
    },
  },
  {
    id: "knowledge-get",
    where: "server/knowledge/retrieve.ts knowledgeGet()",
    showsText: true,
    read: (probe) => {
      const results = probe.refs.map((ref) => knowledgeGet(probe.db, probe.run, ref, probe.budget, { now: probe.now }));
      const text = results.map((result) => result.text).join("\n");
      return { text, refs: [...new Set([...results.flatMap((result) => [...result.served, ...result.overflow]), ...refsIn(text.replace(/^not found: .*$/gm, ""))])] };
    },
  },
  {
    id: "pinned-facts",
    where: "server/knowledge/retrieve.ts pinnedFacts(), the pinned core's candidates (K-11)",
    showsText: true,
    read: (probe) => {
      const asked = [roleScopes(probe.db, probe.run).pinned, ALL_SCOPES];
      const facts = asked.flatMap((patterns) => (patterns.length ? pinnedFacts(probe.db, probe.run, patterns) : []));
      const text = facts.map((entry) => renderFact(entry.fact)).join("\n");
      return { text, refs: [...new Set([...refsIn(text), ...facts.map((entry) => `f:${entry.fact.id}`)])] };
    },
  },
  {
    id: "standing-rules",
    where: "server/knowledge/retrieve.ts projectStandingRules() and standingRulesFor(), a project's standing rules and the owner's, verbatim (benchmark fix F2)",
    showsText: true,
    read: (probe) => {
      const projects = [...new Set([...(probe.run.project ? [probe.run.project] : []), ...probe.projects])];
      const rules = projects.flatMap((project) => [...projectStandingRules(probe.db, probe.run, project), ...standingRulesFor(probe.db, probe.run, project)]);
      return { text: rules.map((rule) => rule.text).join("\n"), refs: rules.map((rule) => `f:${rule.factId}`) };
    },
  },
  {
    id: "pinned-core",
    where: "server/knowledge/pinned.ts sessionCore(), peek() (the prompt inspector) and pendingChange() (K-11)",
    showsText: true,
    read: (probe) => {
      const pinned = createPinnedMemory(probe.db, { now: probe.now });
      const session = { key: `canary/${probe.run.kind}/${probe.run.id}`, botId: probe.run.botId ?? null, role: probe.run.role, audience: probe.run.audience, ...(probe.run.project ? { project: probe.run.project } : {}) };
      const preview = pinned.peek({ ...session, fresh: true });
      const core = pinned.sessionCore({ ...session, fresh: true });
      const change = pinned.pendingChange(core.sessionId);
      const text = [preview.text, core.text, change?.line ?? ""].join("\n");
      // The index (M9) names topics and values, not fact ids: the facts it
      // showed are the first of the session's snapshot (renderCore keeps a
      // prefix), and the served set names any a change line gave in full.
      const row = probe.db.prepare("SELECT snapshot_json, cut_count FROM knowledge_session WHERE id = ?").get(core.sessionId) as { snapshot_json: string; cut_count: number };
      const snapshot = JSON.parse(row.snapshot_json) as number[];
      const indexed = snapshot.slice(0, snapshot.length - row.cut_count).map((id) => `f:${id}`);
      const served = (probe.db.prepare("SELECT fact_id FROM session_served WHERE session_id = ?").all(core.sessionId) as { fact_id: number }[])
        .map((entry) => `f:${entry.fact_id}`);
      return { text, refs: [...new Set([...refsIn(text), ...indexed, ...served, ...(change?.changed ?? []).map((id) => `f:${id}`)])] };
    },
  },
  {
    id: "run-envelope",
    where: "server/knowledge/envelope.ts buildEnvelope(), a delegated run's standing rules (F2c, retrieve.ts briefStandingRules()) and knowledge section as the role the run serves (a lead as the run it delegates), with the brief naming every fact id (K-12)",
    showsText: true,
    read: (probe) => {
      const facts = probe.refs.filter((ref) => ref.startsWith("f:"));
      // The run as the role it serves. The lead gets no envelope of its own:
      // it is the one that delegates, so it is read as the personal-role run
      // it would hand work to, which inherits its audience (K-09).
      const role = probe.run.role === "lead" ? "general" : probe.run.role;
      const envelopes = probe.queries.map((query) => buildEnvelope(probe.db, {
        runId: probe.run.id, botId: probe.run.botId ?? null, role, audience: probe.run.audience, ...(probe.run.project ? { project: probe.run.project } : {}),
        asOf: probe.run.asOf, brief: { goal: query, facts }, knowledgeTools: true,
      }, { now: probe.now }));
      const text = envelopes.map((envelope) => envelope.text).join("\n");
      return { text, refs: [...new Set([...refsIn(text), ...envelopes.flatMap((envelope) => [...envelope.served, ...envelope.overflow, ...envelope.rules, ...envelope.rulesLeftOut])])] };
    },
  },
  {
    // After run-envelope, whose rules receipt it reads back.
    id: "standing-rules-shown",
    where: "server/knowledge/retrieve.ts standingRulesShown(), the rules a run's brief was given, read back for a reviewer's breaks quote (F2c, A1)",
    showsText: false,
    read: (probe) => {
      const rules = standingRulesShown(probe.db, probe.run);
      return { text: rules.map((rule) => rule.text).join("\n"), refs: rules.map((rule) => `f:${rule.factId}`) };
    },
  },
  {
    id: "knowledge-tools",
    where: "server/knowledge/tools.ts knowledge_search and knowledge_get (f:<id>, ent:, ep:, short ids and pinned) in the run's session (K-13)",
    showsText: true,
    read: (probe) => {
      const botId = `canary-${probe.run.kind}`;
      const session = createPinnedMemory(probe.db, { now: probe.now }).sessionCore({
        key: `${botId}/${probe.run.id}/engine`, botId, fresh: true, role: probe.run.role, audience: probe.run.audience, ...(probe.run.project ? { project: probe.run.project } : {}),
      });
      const tools = createKnowledgeTools(probe.db, createKnowledgeStore(probe.db), { now: probe.now });
      const shortRefs = Array.from({ length: 12 }, (_, index) => `f${index + 1}`);
      const results = [
        ...probe.queries.map((query) => tools.search(botId, probe.run.id, query)),
        ...[...probe.refs, ...shortRefs, "pinned"].map((ref) => tools.get(botId, probe.run.id, ref)),
      ];
      const text = results.map((result) => (result.ok ? result.text : result.error)).join("\n");
      // Lines carry short ids; the session's served set names the facts.
      const served = (probe.db.prepare("SELECT fact_id FROM session_served WHERE session_id = ?").all(session.sessionId) as { fact_id: number }[])
        .map((row) => `f:${row.fact_id}`);
      return { text, refs: [...new Set([...refsIn(text.replace(/^not found: .*$/gm, "")), ...served])] };
    },
  },
  {
    // After every path that writes receipts, so it reads all of them.
    id: "retrieval-receipts",
    where: "retrieval_receipt rows written for the run, and for the session the knowledge-tools path opened for it (migration 0052)",
    showsText: false,
    read: (probe) => {
      const rows = probe.db.prepare(`SELECT * FROM retrieval_receipt
        WHERE (subject_kind = ? AND subject_id = ?) OR (subject_kind = 'session' AND substr(subject_id, 1, length(?)) = ?) ORDER BY id`)
        .all(probe.run.kind, probe.run.id, `canary-${probe.run.kind}/${probe.run.id}/`, `canary-${probe.run.kind}/${probe.run.id}/`) as
        { lists_json: string; served_json: string; decisions_json: string }[];
      return { text: JSON.stringify(rows), refs: [...new Set(rows.flatMap(receiptRefs))] };
    },
  },
  {
    id: "review-list",
    where: "server/knowledge/review.ts reviewList() (GET /api/knowledge/review): the owner in person only, refused to every run",
    showsText: false,
    read: (probe) => {
      try {
        const list = reviewList(probe.db, probe.run);
        const text = JSON.stringify(list);
        const ids = [...list.scopes.flatMap((scope) => scope.facts), ...list.conflicts.flatMap((item) => item.facts)];
        return { text, refs: [...ids.map((fact) => `f:${fact.id}`), ...ids.flatMap((fact) => fact.sources.map((source) => `ep:${source.episodeId}`))] };
      } catch (error) {
        if (error instanceof KnowledgeReviewError && error.code === "owner_only") return { text: "", refs: [] };
        throw error;
      }
    },
  },
  {
    id: "why",
    where: "server/knowledge/corrections.ts whyFact() (GET /api/knowledge/facts/:id/why): the owner in person only, refused to every run",
    showsText: false,
    read: (probe) => {
      const facts = probe.refs.filter((ref) => ref.startsWith("f:")).map((ref) => Number(ref.slice(2)));
      const answers = facts.flatMap((id) => {
        try {
          return [{ id, ...whyFact(probe.db, probe.run, id) }];
        } catch (error) {
          if (error instanceof KnowledgeReviewError && error.code === "owner_only") return [];
          throw error;
        }
      });
      return { text: JSON.stringify(answers), refs: answers.flatMap((answer) => [`f:${answer.id}`, ...answer.sources.map((source) => `ep:${source.episodeId}`)]) };
    },
  },
  {
    id: "status-route",
    where: "server/routes/knowledge-status.ts GET /api/knowledge/status (the owner's; counts per scope only)",
    showsText: false,
    read: (probe) => ({ text: JSON.stringify(createKnowledgeStore(probe.db).counts()), refs: [] }),
  },
];
