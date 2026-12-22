// Benchmark fix F2a and F2b: an owner's standing rules are kept word for
// word, filed under the project the owner names (or the owner's work
// preferences), refused when the quoted span cuts them, superseded with
// history when a later instruction changes them, and shown verbatim by
// search, the memory index and projectStandingRules(). Over a real
// hattera.db in a temporary data folder; the model is a script.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { compactFact, type ScriptedFact } from "../testing/extraction-answer.ts";
import { extractEpisodes, ruleInSpan } from "./extract.ts";
import { createPinnedMemory } from "./pinned.ts";
import { STANDING_RULE } from "./predicates.ts";
import { projectStandingRules, retrieve, standingRulesFor, type RetrievalRun } from "./retrieve.ts";
import { createKnowledgeStore, type KnowledgeStore } from "./store.ts";

const PROJECT_ID = "01JLARKSPURAAAAAAAAAAAAAAA";
const SAID_AT = new Date(2026, 10, 2, 10, 0).getTime();
const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function setup() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-standing-rules-")), appVersion: "9.9.9" });
  opened.push(hdb);
  hdb.db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)").run(PROJECT_ID, "larkspur");
  return { hdb, store: createKnowledgeStore(hdb.db) };
}

function said(store: KnowledgeStore, text: string, options: { scope?: string; principal?: string; trust?: "owner" | "bot"; at?: number } = {}): number {
  return store.addEpisode({
    kind: "message", principal: options.principal ?? "owner", trust: options.trust ?? "owner", scope: options.scope ?? "personal:owner",
    audience: ["owner"], occurredAt: options.at ?? SAID_AT, text,
  }, "system:test");
}

/** A scripted model: the extraction answer, then the conflict decisions
 * when the conflict check asks. Keeps every prompt. */
function script(facts: readonly ScriptedFact[], decisions: readonly string[] = []) {
  const prompts: string[] = [];
  return {
    prompts,
    call: async (prompt: string) => {
      prompts.push(prompt);
      if (prompt.startsWith("Two facts about the same subject")) {
        return JSON.stringify({ decisions: decisions.map((decision, index) => ({ pair: index + 1, decision })) });
      }
      return JSON.stringify({ facts: facts.map(compactFact) });
    },
  };
}

const RULE_1 = "Commit subjects start with the ticket key and a colon, then a lower-case summary.";
const RULE_2 = "The last line of every commit message is \"Checked-by: npm run check <the files you checked>\", or \"Checked-by: none (<why>)\" when you checked none.";
const RULE_3 = "Never edit an existing\n   migration file.";
const HOUSE_RULES = `We are starting work on larkspur.

House rules for every ticket in this project, from now on:
1. ${RULE_1}
2. ${RULE_2}
3. ${RULE_3}

First ticket: add a settings page.`;

const rule = (episode: number, text: string, extra: Partial<ScriptedFact> = {}): ScriptedFact => ({
  subject: { kind: "project", name: "larkspur" }, predicate: STANDING_RULE, object: { literal: text.replace(/\s+/g, " ") },
  statement: "commit and migration rule", quote: { episode, text }, confidence: 0.95, terms: ["house rules", "convention"], ...extra,
});

const run = (extra: Partial<RetrievalRun> = {}): RetrievalRun => ({ kind: "run", id: "run-1", role: "lead", audience: ["owner"], asOf: Date.now() + 60_000, project: PROJECT_ID, ...extra });

const rows = (hdb: Hdb) => hdb.db.prepare(`SELECT f.predicate, f.scope, f.status, f.statement, f.object_literal, e.kind AS subject_kind, e.canonical_name AS subject
  FROM fact f JOIN entity e ON e.id = f.subject_entity_id ORDER BY f.id`).all();

describe("standing rules (benchmark fix F2a, F2b)", () => {
  it("extracts each rule of a numbered list for a named project verbatim, in the project's scope, with the label as a search term", async () => {
    const { hdb, store } = setup();
    const episode = said(store, HOUSE_RULES);
    const model = script([rule(episode, RULE_1), rule(episode, RULE_2), rule(episode, RULE_3)]);
    const result = await extractEpisodes({ db: hdb.db, store, call: model.call }, { episodeIds: [episode] });

    expect(result.report).toMatchObject({ accepted: 3, rejected: { quote: 0, invalid: 0, trust: 0, predicate: 0 } });
    // The owner's own words, as the episode wrote them (line breaks kept), never a summary.
    expect(rows(hdb)).toEqual([RULE_1, RULE_2, RULE_3].map((text) => ({
      predicate: STANDING_RULE, scope: `project:${PROJECT_ID}`, status: "active", statement: text, object_literal: text, subject_kind: "project", subject: "larkspur",
    })));
    expect(hdb.db.prepare("SELECT quoted_span FROM fact_source ORDER BY fact_id").all()).toEqual([RULE_1, RULE_2, RULE_3].map((text) => ({ quoted_span: text })));
    expect((hdb.db.prepare("SELECT terms FROM fact_terms WHERE fact_id = ?").get(result.factIds[0]!) as { terms: string }).terms.split("\n"))
      .toEqual(["commit and migration rule", "house rules", "convention"]);
    // The prompt offers the predicate in the owner's own conversation and says how to write a rule.
    expect(model.prompts[0]).toContain(`- ${STANDING_RULE} (many; project or work_prefs facts only):`);
    expect(model.prompts[0]).toContain("the whole sentence or list item copied verbatim");
  });

  it("files a rule with no project under the owner's work preferences, and in a project's conversation under that project", async () => {
    const { hdb, store } = setup();
    const own = said(store, "From now on, always run the formatter before you commit.");
    await extractEpisodes({ db: hdb.db, store, call: script([rule(own, "always run the formatter before you commit", { subject: { kind: "principal", name: "owner" } })]).call }, { episodeIds: [own] });
    const inProject = said(store, "For every ticket here: keep pull requests under 300 lines.", { scope: `project:${PROJECT_ID}` });
    await extractEpisodes({ db: hdb.db, store, call: script([rule(inProject, "keep pull requests under 300 lines")]).call }, { episodeIds: [inProject] });
    expect(rows(hdb)).toEqual([
      expect.objectContaining({ scope: "work_prefs:owner", statement: "always run the formatter before you commit", subject_kind: "principal", subject: "owner" }),
      expect.objectContaining({ scope: `project:${PROJECT_ID}`, statement: "keep pull requests under 300 lines", subject_kind: "project", subject: "larkspur" }),
    ]);
  });

  it("rejects a rule whose quoted span cuts it short, one that is not the owner's, and one about a person", async () => {
    const { hdb, store } = setup();
    const episode = said(store, HOUSE_RULES);
    const bot = said(store, `Noted: ${RULE_1}`, { principal: "bot:bot-a", trust: "bot" });
    const cut = RULE_2.slice(0, RULE_2.indexOf(", or"));
    const result = await extractEpisodes({
      db: hdb.db, store, call: script([
        // The span loses the "or none" half the stored rule claims.
        rule(episode, cut, { object: { literal: RULE_2 } }),
        rule(bot, RULE_1),
        rule(episode, RULE_1, { subject: { kind: "person", name: "Sam Okafor" } }),
      ]).call,
    }, { episodeIds: [episode, bot] });
    expect(result.report).toMatchObject({ accepted: 0, rejected: { quote: 1, trust: 1, invalid: 1 } });
    expect(rows(hdb)).toEqual([]);
    // Whitespace is the only difference allowed.
    expect(ruleInSpan("Never edit an existing\n   migration file.", "Never edit an existing migration file.")).toBe("Never edit an existing\n   migration file.");
    expect(ruleInSpan("Never edit an existing", "Never edit an existing migration file.")).toBeNull();
    expect(ruleInSpan("never edit an existing migration file.", "Never edit an existing migration file.")).toBeNull();
  });

  it("a later instruction that changes a rule supersedes it, keeping the old rule as history", async () => {
    const { hdb, store } = setup();
    const first = said(store, HOUSE_RULES);
    const [oldId] = (await extractEpisodes({ db: hdb.db, store, call: script([rule(first, RULE_2)]).call }, { episodeIds: [first] })).factIds;
    const changed = "The last line of every commit message is \"Verified-by: npm run check <the files you checked>\".";
    const later = said(store, `Change to the house rules, from now on: ${changed}`, { at: SAID_AT + 86_400_000 });
    const model = script([rule(later, changed)], ["supersede"]);
    const [newId] = (await extractEpisodes({ db: hdb.db, store, call: model.call }, { episodeIds: [later] })).factIds;

    expect(model.prompts).toHaveLength(2);
    expect(hdb.db.prepare("SELECT id, status, superseded_by, statement FROM fact ORDER BY id").all()).toEqual([
      { id: oldId, status: "superseded", superseded_by: newId, statement: RULE_2 },
      { id: newId, status: "active", superseded_by: null, statement: changed },
    ]);
    expect(projectStandingRules(hdb.db, run(), PROJECT_ID).map((entry) => entry.text)).toEqual([changed]);
  });

  it("search and the memory index show the rule verbatim, not a summary", async () => {
    const { hdb, store } = setup();
    const episode = said(store, HOUSE_RULES);
    const general = said(store, `From now on, for all my work: ${RULE_2}`);
    await extractEpisodes({ db: hdb.db, store, call: script([rule(episode, RULE_2)]).call }, { episodeIds: [episode] });
    await extractEpisodes({ db: hdb.db, store, call: script([rule(general, RULE_2, { subject: { kind: "principal", name: "owner" } })]).call }, { episodeIds: [general] });

    const slice = retrieve(hdb.db, run(), "what is the commit message last line rule?", "tool", { maxFacts: 8, maxTokens: 2_000 });
    expect(slice.text).toContain(RULE_2);
    // The index shortens values to a few words; a rule is shown whole.
    const core = createPinnedMemory(hdb.db, { now: () => Date.now() + 60_000 })
      .sessionCore({ key: "bot-1/thread-1/engine-1", botId: "bot-1", fresh: true, role: "lead", audience: ["owner"] });
    expect(core.text).toContain(`standing rule: ${RULE_2}`);
  });

  it("projectStandingRules returns a project's active rules oldest first, and none to a run that may not read the project", async () => {
    const { hdb, store } = setup();
    const episode = said(store, HOUSE_RULES);
    await extractEpisodes({ db: hdb.db, store, call: script([rule(episode, RULE_1), rule(episode, RULE_2), rule(episode, RULE_3)]).call }, { episodeIds: [episode] });
    const later = said(store, "One more house rule from now on: name branches after the ticket key.", { at: SAID_AT + 86_400_000 });
    await extractEpisodes({ db: hdb.db, store, call: script([rule(later, "name branches after the ticket key")]).call }, { episodeIds: [later] });

    expect(projectStandingRules(hdb.db, run(), PROJECT_ID).map((entry) => entry.text)).toEqual([RULE_1, RULE_2, RULE_3, "name branches after the ticket key"]);
    expect(projectStandingRules(hdb.db, run({ role: "builder" }), PROJECT_ID)).toHaveLength(4);
    // A peer's run, whose audience the owner-only rules do not hold, gets none.
    expect(projectStandingRules(hdb.db, run({ audience: ["peer:p1"] }), PROJECT_ID)).toEqual([]);
    expect(projectStandingRules(hdb.db, run(), "01JOTHERAAAAAAAAAAAAAAAAAA")).toEqual([]);
  });

  it("keeps a rule for a project not registered yet, out of other projects' rules, and gives it to that project once registered", async () => {
    const { hdb, store } = setup();
    const episode = said(store, "For every ticket on heron, from now on: tag each release with its date.");
    const result = await extractEpisodes({
      db: hdb.db, store, call: script([rule(episode, "tag each release with its date", { subject: { kind: "project", name: "heron" } })]).call,
    }, { episodeIds: [episode] });
    expect(result.report.accepted).toBe(1);
    expect(rows(hdb)).toEqual([expect.objectContaining({ scope: "work_prefs:owner", statement: "tag each release with its date", subject_kind: "project", subject: "heron" })]);
    // Not another project's rule, nor a rule for all the owner's work.
    expect(projectStandingRules(hdb.db, run(), PROJECT_ID)).toEqual([]);
    expect(standingRulesFor(hdb.db, run(), PROJECT_ID)).toEqual([]);

    const heron = "01JHERONAAAAAAAAAAAAAAAAAA";
    hdb.db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)").run(heron, "Heron");
    expect(projectStandingRules(hdb.db, run({ project: heron, role: "builder" }), heron))
      .toEqual([expect.objectContaining({ factId: result.factIds[0], text: "tag each release with its date", scope: "work_prefs:owner", about: "project" })]);
  });

  it("standingRulesFor gives a project's rules and the owner's rules for all work, oldest first, each labelled", async () => {
    const { hdb, store } = setup();
    const episode = said(store, HOUSE_RULES);
    await extractEpisodes({ db: hdb.db, store, call: script([rule(episode, RULE_1)]).call }, { episodeIds: [episode] });
    const general = said(store, "From now on, always run the formatter before you commit.", { at: SAID_AT + 86_400_000 });
    await extractEpisodes({ db: hdb.db, store, call: script([rule(general, "always run the formatter before you commit", { subject: { kind: "principal", name: "owner" } })]).call }, { episodeIds: [general] });
    expect(standingRulesFor(hdb.db, run({ role: "builder" }), PROJECT_ID).map(({ text, scope, about }) => ({ text, scope, about }))).toEqual([
      { text: RULE_1, scope: `project:${PROJECT_ID}`, about: "project" },
      { text: "always run the formatter before you commit", scope: "work_prefs:owner", about: "owner" },
    ]);
    expect(projectStandingRules(hdb.db, run(), PROJECT_ID).map((entry) => entry.text)).toEqual([RULE_1]);
  });

  it("keeps a rule longer than an ordinary value whole; an ordinary value that long is still malformed", async () => {
    const { hdb, store } = setup();
    const long = `Every pull request description lists ${Array.from({ length: 60 }, (_, index) => `item ${index + 1}`).join(", ")}.`;
    expect(long.length).toBeGreaterThan(500);
    const episode = said(store, `House rules for larkspur, from now on: ${long}`);
    const result = await extractEpisodes({
      db: hdb.db, store, call: script([
        rule(episode, long),
        { subject: { kind: "principal", name: "owner" }, predicate: "prefers", object: { literal: long }, statement: "The owner prefers long lists.", quote: { episode, text: long }, confidence: 0.8 },
      ]).call,
    }, { episodeIds: [episode] });
    expect(result.report).toMatchObject({ accepted: 1, rejected: { invalid: 1 } });
    expect(projectStandingRules(hdb.db, run(), PROJECT_ID).map((entry) => entry.text)).toEqual([long]);
  });

  it("keeps a casual preference an ordinary fact in the answer's own words", async () => {
    const { hdb, store } = setup();
    const episode = said(store, "I like small pull requests, by the way.");
    const result = await extractEpisodes({
      db: hdb.db, store, call: script([{
        subject: { kind: "principal", name: "owner" }, predicate: "prefers", object: { literal: "small pull requests" },
        statement: "The owner prefers small pull requests.", quote: { episode, text: "I like small pull requests" }, confidence: 0.8, scope: "work_prefs",
      }]).call,
    }, { episodeIds: [episode] });
    expect(result.report.accepted).toBe(1);
    expect(rows(hdb)).toEqual([{
      predicate: "prefers", scope: "work_prefs:owner", status: "active", statement: "The owner prefers small pull requests.", object_literal: "small pull requests",
      subject_kind: "principal", subject: "owner",
    }]);
    expect(projectStandingRules(hdb.db, run(), PROJECT_ID)).toEqual([]);
  });
});
