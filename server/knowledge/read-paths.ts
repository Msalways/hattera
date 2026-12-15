// K-10: every path that reads knowledge for someone, registered once
// (invariant K-2). The canary suite (canary.test.ts) runs each one for a
// peer's audience and for each dev role and fails if a planted private
// string, or the id of a hidden fact or episode, comes out; it also fails
// if a registered path is not exercised. The static guard (read-guard.test.ts)
// refuses SQL on the knowledge tables outside the store, retrieve() and the
// import and extraction writers, so a new reader has to come through here.
//
// A slice that adds a read path adds it here (K-11 pinned core, K-12 run
// envelope, K-13 tools, K-19 vectors).
import type { DatabaseSync } from "node:sqlite";

import { knowledgeGet, retrieve, type RetrievalBudget, type RetrievalMoment, type RetrievalRun } from "./retrieve.ts";
import { whyFact } from "./corrections.ts";
import { KnowledgeReviewError, reviewList } from "./review.ts";
import { createKnowledgeStore } from "./store.ts";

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
    id: "retrieval-receipts",
    where: "retrieval_receipt rows written for the run (migration 0052)",
    showsText: false,
    read: (probe) => {
      const rows = probe.db.prepare("SELECT * FROM retrieval_receipt WHERE subject_kind = ? AND subject_id = ? ORDER BY id")
        .all(probe.run.kind, probe.run.id) as { lists_json: string; served_json: string; decisions_json: string }[];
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
