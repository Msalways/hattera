// K-08: the enrichment-recall eval (rnd/knowledge-slices.md K-08 and
// section 5). It measures whether keyword search with save-time enrichment
// finds reworded questions well enough to be the default path.
//
// 1. The 164 statements of the set (facts.ts: 80 facts and 84 distractors,
//    interleaved) become owner episodes in a fresh hattera.db and go through
//    the real K-05 pipeline (extractEpisodes) in batches, one model call per
//    batch. The questions are never in a prompt.
// 2. The 80 questions are asked through retrieve() (K-07) on an owner run.
//    A question is answered at rank r when the r-th fact of an arm's ranking
//    was extracted from the question's own statement.
// 3. Arms:
//    - statement: FTS on the statement only (enrichment terms removed);
//      SP-7's reference is recall@5 0.388;
//    - enrichment: FTS on statement plus enrichment terms;
//    - walk: the fused ranking with the entity list and the 1 to 2 hop walk;
//    - shipped: what retrieve() serves, after its cut and abstain gate (the
//      default path as shipped; the gate judges this one);
//    - vectors (K-19, only when an embedder is given): what retrieve()
//      serves with the vector search add-on on, the query's vector fused as
//      a third list. The real-model run of this arm needs the owner's go.
//    Each reports recall@1, recall@5, MRR and questions with no hit.
// 4. Extraction: the quote-check reject rate and tokens per accepted fact.
//
// The model is a parameter. The owner-gated real run records every call
// (prompt hash, reply, usage) into a fixture (enrichment.fixture.json); a
// replay of that fixture gives the same numbers with no model, which is
// what CI runs. A replay whose prompt no longer matches the recording fails:
// the extractor changed, and the run must be recorded again.
import { createHash } from "node:crypto";

import { openHdb } from "../../hdb/open.ts";
import { extractEpisodes, type ExtractionReport } from "../extract.ts";
import { EXTRACTOR_VERSION } from "../jobs.ts";
import { backfillAll } from "../embeddings.ts";
import type { EmbedMode } from "../embedder/protocol.ts";
import { retrieve, type QueryVector, type RetrievalRun } from "../retrieve.ts";
import { bruteForceIndex } from "../vector-index.ts";
import { createKnowledgeStore } from "../store.ts";
import { DISTRACTORS, PAIRS } from "./facts.ts";

/** Statements per extraction call: about ten calls for the 164 (section 5). */
export const BATCH_SIZE = 17;
/** The gate (owner question 4): the shipped path's recall@5, and the quote-check reject rate. */
export const GATE_RECALL_AT_5 = 0.85;
export const GATE_MAX_QUOTE_REJECT = 0.05;
/** The fixed clock of a run, so a replay is byte-identical. */
export const EVAL_NOW = Date.UTC(2026, 11, 15, 12);
const BUDGET = { maxFacts: 50, maxTokens: 100_000 };

export interface CallUsage { input: number | null; output: number | null }

/** One model call; resolves with its reply and what it reported using. */
export type EvalModel = (prompt: string) => Promise<{ text: string; usage?: Partial<CallUsage> }>;

export interface FixtureCall {
  promptSha256: string;
  reply: string;
  usage: CallUsage;
}

/** What the owner-gated run saves; CI replays it. */
export interface EvalFixture {
  kind: "knowledge-eval-extraction";
  /** The model as its provider lists it. */
  modelId: string;
  /** Where it ran (the provider's base address or name), for the report. */
  source: string;
  recordedAt: string;
  extractorVersion: string;
  batchSize: number;
  calls: FixtureCall[];
}

export interface ArmScore {
  recallAt1: number;
  recallAt5: number;
  mrr: number;
  notFound: number;
}

export type ArmName = "statement" | "enrichment" | "walk" | "shipped";

export interface EvalReport {
  questions: number;
  documents: number;
  arms: Record<ArmName, ArmScore> & { vectors?: ArmScore };
  extraction: {
    calls: number;
    failedBatches: number;
    accepted: number;
    rejected: ExtractionReport["rejected"];
    quoteRejectRate: number;
    /** Input plus output tokens per accepted fact; null when no call reported usage. */
    tokensPerFact: number | null;
  };
  gate: { recallAt5: number; quoteRejectRate: number; pass: boolean };
}

export interface EvalRun {
  report: EvalReport;
  /** Every prompt sent, in order (for the "no question in a prompt" check). */
  prompts: string[];
  calls: FixtureCall[];
}

export const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

/** The 164 statements, facts and distractors interleaved, each with the
 * question it answers (none for a distractor). */
export function documents(): Array<{ text: string; question: number | null }> {
  const out: Array<{ text: string; question: number | null }> = [];
  for (let index = 0; index < Math.max(PAIRS.length, DISTRACTORS.length); index += 1) {
    if (index < PAIRS.length) out.push({ text: PAIRS[index]![0], question: index });
    if (index < DISTRACTORS.length) out.push({ text: DISTRACTORS[index]!, question: null });
  }
  return out;
}

/** A model that answers from a fixture, in order, refusing a prompt the
 * recording did not see. */
export function replayModel(fixture: EvalFixture): EvalModel {
  if (fixture.kind !== "knowledge-eval-extraction") throw new Error("not a knowledge eval fixture");
  let next = 0;
  return async (prompt) => {
    const call = fixture.calls[next];
    if (!call) throw new Error(`the fixture has ${fixture.calls.length} calls; the run asked for more: record it again`);
    if (call.promptSha256 !== sha256(prompt)) throw new Error(`prompt ${next + 1} differs from the recording (the extractor changed): record the run again`);
    next += 1;
    return { text: call.reply, usage: call.usage };
  };
}

function score(ranks: ReadonlyArray<number | null>): ArmScore {
  const n = ranks.length;
  const round = (value: number) => Math.round(value * 1000) / 1000;
  return {
    recallAt1: round(ranks.filter((rank) => rank === 1).length / n),
    recallAt5: round(ranks.filter((rank) => rank !== null && rank <= 5).length / n),
    mrr: round(ranks.reduce<number>((sum, rank) => sum + (rank === null ? 0 : 1 / rank), 0) / n),
    notFound: ranks.filter((rank) => rank === null).length,
  };
}

/** Runs the eval in a fresh hattera.db under `dataDir`. */
export async function runEval(options: {
  dataDir: string; model: EvalModel; batchSize?: number;
  /** K-19's "plus vectors" arm: the embedder and the model it embeds with. */
  embedder?: { modelId: string; embed(texts: readonly string[], mode: EmbedMode): Promise<Float32Array[]> };
}): Promise<EvalRun> {
  const batchSize = options.batchSize ?? BATCH_SIZE;
  const hdb = openHdb({ dataDir: options.dataDir, appVersion: "knowledge-eval" });
  try {
    const { db } = hdb;
    const now = () => EVAL_NOW;
    const store = createKnowledgeStore(db, { now });
    const docs = documents();
    const episodeIds = docs.map((doc, index) => store.addEpisode({
      kind: "message", kindData: { source: "knowledge-eval" }, principal: "owner", trust: "owner", scope: "personal:owner", audience: ["owner"],
      occurredAt: EVAL_NOW - (docs.length - index) * 60_000, text: doc.text,
    }, "system:knowledge-eval"));

    const prompts: string[] = [];
    const calls: FixtureCall[] = [];
    const call = async (prompt: string) => {
      prompts.push(prompt);
      const answer = await options.model(prompt);
      calls.push({ promptSha256: sha256(prompt), reply: answer.text, usage: { input: answer.usage?.input ?? null, output: answer.usage?.output ?? null } });
      return answer.text;
    };
    const rejected: ExtractionReport["rejected"] = { invalid: 0, quote: 0, predicate: 0, never_infer: 0, trust: 0, duplicate: 0, never_save: 0 };
    let accepted = 0;
    let failedBatches = 0;
    for (let start = 0; start < episodeIds.length; start += batchSize) {
      try {
        const result = await extractEpisodes({ db, store, call, now }, { episodeIds: episodeIds.slice(start, start + batchSize) });
        accepted += result.report.accepted;
        for (const [reason, count] of Object.entries(result.report.rejected)) rejected[reason as keyof typeof rejected] += count;
      } catch {
        failedBatches += 1;
      }
    }

    // Which statement each fact came from.
    const episodeOfFact = new Map((db.prepare("SELECT fact_id, min(episode_id) AS episode_id FROM fact_source GROUP BY fact_id").all() as { fact_id: number; episode_id: number }[])
      .map((row) => [Number(row.fact_id), Number(row.episode_id)]));
    const targetEpisode = new Map(docs.flatMap((doc, index) => (doc.question === null ? [] : [[doc.question, episodeIds[index]!] as const])));
    const rankOf = (question: number, factIds: readonly number[]) => {
      const at = factIds.findIndex((id) => episodeOfFact.get(id) === targetEpisode.get(question));
      return at < 0 ? null : at + 1;
    };
    const run: RetrievalRun = { kind: "session", id: "knowledge-eval", role: "lead", audience: ["owner"], asOf: EVAL_NOW };
    const ask = (question: string, vector?: QueryVector) => {
      const slice = retrieve(db, run, question, "tool", BUDGET, { now, ...(vector ? { vector } : {}) });
      const receipt = db.prepare("SELECT lists_json FROM retrieval_receipt WHERE id = ?").get(slice.receiptId) as { lists_json: string };
      const fused = (JSON.parse(receipt.lists_json) as { fused: Array<[string, number]> }).fused
        .filter(([ref]) => ref.startsWith("f:")).map(([ref]) => Number(ref.slice(2)));
      return { fts: slice.candidates.fts, fused, served: slice.served.filter((ref) => ref.startsWith("f:")).map((ref) => Number(ref.slice(2))) };
    };
    const enriched = PAIRS.map(([, question]) => ask(question));
    let withVectors: ReturnType<typeof ask>[] | null = null;
    if (options.embedder) {
      const { embedder } = options;
      const index = bruteForceIndex(db);
      await backfillAll(db, index, embedder.modelId, (texts) => embedder.embed(texts, "document"), now);
      const queries = await embedder.embed(PAIRS.map(([, question]) => question), "query");
      withVectors = PAIRS.map(([, question], at) => ask(question, { index, vector: queries[at]!, modelId: embedder.modelId }));
    }
    // The statement-only arm: the same facts with their enrichment terms gone.
    db.exec("DELETE FROM fact_terms");
    const plain = PAIRS.map(([, question]) => ask(question));

    const arms: EvalReport["arms"] = {
      statement: score(plain.map((answer, index) => rankOf(index, answer.fts))),
      enrichment: score(enriched.map((answer, index) => rankOf(index, answer.fts))),
      walk: score(enriched.map((answer, index) => rankOf(index, answer.fused))),
      shipped: score(enriched.map((answer, index) => rankOf(index, answer.served))),
      ...(withVectors ? { vectors: score(withVectors.map((answer, index) => rankOf(index, answer.served))) } : {}),
    };
    const judged = accepted + Object.values(rejected).reduce((sum, count) => sum + count, 0);
    const quoteRejectRate = judged ? Math.round((rejected.quote / judged) * 1000) / 1000 : 0;
    const reported = calls.filter((entry) => entry.usage.input !== null || entry.usage.output !== null);
    const tokens = reported.reduce((sum, entry) => sum + (entry.usage.input ?? 0) + (entry.usage.output ?? 0), 0);
    return {
      report: {
        questions: PAIRS.length, documents: docs.length, arms,
        extraction: { calls: calls.length, failedBatches, accepted, rejected, quoteRejectRate, tokensPerFact: reported.length && accepted ? Math.round(tokens / accepted) : null },
        gate: { recallAt5: arms.shipped.recallAt5, quoteRejectRate, pass: arms.shipped.recallAt5 >= GATE_RECALL_AT_5 && quoteRejectRate < GATE_MAX_QUOTE_REJECT },
      },
      prompts,
      calls,
    };
  } finally {
    hdb.close();
  }
}

/** The fixture a recorded run saves. */
export function fixtureOf(run: EvalRun, meta: { modelId: string; source: string; recordedAt: string; batchSize?: number }): EvalFixture {
  return { kind: "knowledge-eval-extraction", modelId: meta.modelId, source: meta.source, recordedAt: meta.recordedAt, extractorVersion: EXTRACTOR_VERSION,
    batchSize: meta.batchSize ?? BATCH_SIZE, calls: run.calls };
}

/** The report as markdown, for rnd/knowledge-eval-1.md. */
export function formatReport(report: EvalReport, meta: { modelId: string; source: string; recordedAt: string; extractorVersion: string }): string {
  const row = (name: string, arm: ArmScore) => `| ${name} | ${arm.recallAt1.toFixed(3)} | ${arm.recallAt5.toFixed(3)} | ${arm.mrr.toFixed(3)} | ${arm.notFound} |`;
  const { extraction, gate } = report;
  return [
    "# Knowledge eval 1: enrichment recall (K-08)",
    "",
    `Model: ${meta.modelId} (${meta.source}), recorded ${meta.recordedAt}, extractor ${meta.extractorVersion}.`,
    `Set: ${report.questions} questions over ${report.documents} statements (SP-7's set, synthetic).`,
    "",
    "| Arm | Recall@1 | Recall@5 | MRR | No hit |",
    "|---|---|---|---|---|",
    row("FTS on the statement only (SP-7: recall@5 0.388)", report.arms.statement),
    row("plus enrichment terms", report.arms.enrichment),
    row("plus the entity list and 1 to 2 hop walk (fused)", report.arms.walk),
    row("as shipped: retrieve() after its cut (the gate's arm)", report.arms.shipped),
    ...(report.arms.vectors ? [row("plus vectors: the add-on on, served after the cut (K-19)", report.arms.vectors)] : []),
    "",
    `Extraction: ${extraction.calls} calls, ${extraction.failedBatches} failed batches, ${extraction.accepted} facts accepted;`
      + ` rejected: ${Object.entries(extraction.rejected).map(([reason, count]) => `${reason} ${count}`).join(", ")}.`,
    `Quote-check reject rate: ${(extraction.quoteRejectRate * 100).toFixed(1)}%. Tokens per accepted fact: ${extraction.tokensPerFact ?? "not reported"}.`,
    "",
    `Gate (recall@5 at least ${GATE_RECALL_AT_5}, quote rejects under ${GATE_MAX_QUOTE_REJECT * 100}%): **${gate.pass ? "pass" : "miss"}**`
      + ` (recall@5 ${gate.recallAt5.toFixed(3)}, quote rejects ${(gate.quoteRejectRate * 100).toFixed(1)}%).`,
    "",
  ].join("\n");
}
