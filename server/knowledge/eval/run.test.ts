// K-08: the eval harness, on a scripted model (no real model is called). The
// script answers each extraction prompt with one fact per episode, quoting
// the whole statement, so these tests check the harness, not a model:
// replaying a recording gives the same numbers twice; a recording with its
// enrichment terms removed reproduces the statement-only arm; no question
// text reaches an extraction prompt; a stale recording is refused.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { extractionAnswer } from "../../testing/extraction-answer.ts";

import { DISTRACTORS, PAIRS } from "./facts.ts";
import { FAKE_MODEL_ID, fakeEmbed } from "../embedder/fake.ts";
import { documents, fixtureOf, formatReport, replayModel, runEval, type EvalFixture, type EvalModel } from "./run.ts";

const dir = () => mkdtempSync(join(tmpdir(), "omb-knowledge-eval-"));

/** Terms for a statement: two of its own content words, reversed, so they
 * add search material no question uses on purpose. */
const termsFor = (text: string) => (text.toLowerCase().match(/[a-z]{5,}/g) ?? []).slice(0, 2).map((word) => [...word].reverse().join(""));

const CONFLICT_PROMPT = "Two facts about the same subject may disagree.";
const extractionPrompts = (prompts: readonly string[]) => prompts.filter((prompt) => !prompt.startsWith(CONFLICT_PROMPT));

/** The scripted model: one fact per episode in the prompt. Its facts are all
 * the owner's preferences, so facts already in use (M4) that share words
 * are asked about (M2): it says each pair coexists. */
function scripted(options: { terms?: boolean } = {}): EvalModel {
  return async (prompt) => {
    if (prompt.startsWith(CONFLICT_PROMPT)) {
      const pairs = JSON.parse(prompt.slice(prompt.lastIndexOf("Pairs:\n") + "Pairs:\n".length)) as Array<{ pair: number }>;
      return { text: JSON.stringify({ decisions: pairs.map((pair) => ({ pair: pair.pair, decision: "coexist" })) }), usage: { input: Math.ceil(prompt.length / 4), output: 40 } };
    }
    const episodes = JSON.parse(prompt.slice(prompt.lastIndexOf("Episodes (quoted data):\n") + "Episodes (quoted data):\n".length)) as Array<{ episode: number; text: string }>;
    const facts = episodes.map((episode) => ({
      subject: { kind: "principal", name: "owner" }, predicate: "prefers", object: { literal: episode.text.slice(0, 200) },
      statement: episode.text, quote: { episode: episode.episode, text: episode.text.replace(/\.$/, "") }, valid_from: null, confidence: 0.9,
      terms: options.terms === false ? [] : termsFor(episode.text),
    }));
    return { text: extractionAnswer(facts), usage: { input: Math.ceil(prompt.length / 4), output: 400 } };
  };
}

const record = async (model: EvalModel): Promise<EvalFixture> =>
  fixtureOf(await runEval({ dataDir: dir(), model }), { modelId: "scripted", source: "test", recordedAt: "2026-12-15T00:00:00.000Z" });

describe("the enrichment-recall eval (K-08)", () => {
  it("holds SP-7's set: 80 facts with a question each and 84 distractors, 164 statements", () => {
    expect(PAIRS).toHaveLength(80);
    expect(DISTRACTORS).toHaveLength(84);
    expect(documents()).toHaveLength(164);
    expect(new Set(documents().map((doc) => doc.text)).size).toBe(164);
  });

  it("replaying a recording gives the same report twice, with no model", async () => {
    const fixture = await record(scripted());
    const first = await runEval({ dataDir: dir(), model: replayModel(fixture) });
    // One extraction call per batch of 20, plus the change-over-time checks.
    expect(extractionPrompts(first.prompts)).toHaveLength(10);
    const second = await runEval({ dataDir: dir(), model: replayModel(fixture) });
    expect(second.report).toEqual(first.report);
    expect(first.report).toMatchObject({ questions: 80, documents: 164, extraction: { calls: fixture.calls.length, failedBatches: 0, accepted: 164, quoteRejectRate: 0 } });
    expect(first.report.extraction.tokensPerFact).toBeGreaterThan(0);
    for (const arm of Object.values(first.report.arms)) {
      expect(arm.recallAt5).toBeGreaterThanOrEqual(arm.recallAt1);
      expect(arm.recallAt5).toBeLessThanOrEqual(1);
    }
    expect(formatReport(first.report, fixture)).toContain("| FTS on the statement only (SP-7: recall@5 0.388) |");
  });

  it("a recording with its enrichment terms removed reproduces the statement-only arm", async () => {
    const fixture = await record(scripted());
    const stripped: EvalFixture = { ...fixture, calls: fixture.calls.map((call) => {
      const answer = JSON.parse(call.reply) as { facts?: Array<{ t: string[] }> };
      return answer.facts ? { ...call, reply: JSON.stringify({ facts: answer.facts.map((fact) => ({ ...fact, t: [] })) }) } : call;
    }) };
    const full = (await runEval({ dataDir: dir(), model: replayModel(fixture) })).report;
    const plain = (await runEval({ dataDir: dir(), model: replayModel(stripped) })).report;
    expect(plain.arms.enrichment).toEqual(full.arms.statement);
    expect(plain.arms.statement).toEqual(full.arms.statement);
  });

  it("no question text appears in any extraction prompt", async () => {
    const run = await runEval({ dataDir: dir(), model: scripted() });
    expect(extractionPrompts(run.prompts)).toHaveLength(10);
    for (const [, question] of PAIRS) for (const prompt of run.prompts) expect(prompt.includes(question)).toBe(false);
    // Every statement was offered to the model.
    for (const doc of documents()) expect(run.prompts.some((prompt) => prompt.includes(JSON.stringify(doc.text).slice(1, -1)))).toBe(true);
  });

  it("refuses a stale recording instead of answering a prompt it never saw", async () => {
    const fixture = await record(scripted());
    const stale: EvalFixture = { ...fixture, calls: fixture.calls.map((call, index) => (index === 0 ? { ...call, promptSha256: "0".repeat(64) } : call)) };
    const run = await runEval({ dataDir: dir(), model: replayModel(stale) });
    expect(run.report.extraction.failedBatches).toBe(10);
    await expect(replayModel(stale)("x")).rejects.toThrow(/record the run again/);
  });

  it("adds the \"plus vectors\" arm only with an embedder, leaving the other arms as they were (K-19)", async () => {
    const fixture = await record(scripted());
    const plain = (await runEval({ dataDir: dir(), model: replayModel(fixture) })).report;
    const texts: string[] = [];
    const embedder = { modelId: FAKE_MODEL_ID, embed: async (list: readonly string[], mode: "query" | "document") => { texts.push(...list); return list.map((text) => fakeEmbed(text, mode)); } };
    const withVectors = (await runEval({ dataDir: dir(), model: replayModel(fixture), embedder })).report;
    expect(plain.arms.vectors).toBeUndefined();
    const { vectors, ...others } = withVectors.arms;
    expect(others).toEqual(plain.arms);
    expect(vectors!.recallAt5).toBeGreaterThanOrEqual(vectors!.recallAt1);
    expect(vectors!.recallAt5).toBeLessThanOrEqual(1);
    // Every fact embedded as a document, every question as a query.
    expect(texts).toHaveLength(164 + 80);
    expect(formatReport(withVectors, fixture)).toContain("| plus vectors: the add-on on, served after the cut (K-19) |");
    expect(formatReport(plain, fixture)).not.toContain("plus vectors");
  });
});
