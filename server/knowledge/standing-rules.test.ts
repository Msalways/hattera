// Benchmark fix F2a and F2b: an owner's standing rules are kept word for
// word, taken from the episode's own list item or sentence (whatever the
// answer's value or quote cut), filed under the project the owner names (or
// the owner's work preferences, or held until the project is registered),
// superseded with history only when a later rule replaces them, and shown
// by search, the memory index and projectStandingRules(). Over a real
// hattera.db in a temporary data folder; the model is a script.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { compactFact, type ScriptedFact } from "../testing/extraction-answer.ts";
import { extractEpisodes, looksCut, ruleRegion } from "./extract.ts";
import { adoptHeldRules } from "./held-rules.ts";
import { createPinnedMemory } from "./pinned.ts";
import { createKnowledgeReview } from "./review.ts";
import { STANDING_RULE } from "./predicates.ts";
import { projectStandingRules, retrieve, standingRulesFor, type RetrievalRun } from "./retrieve.ts";
import { createKnowledgeStore, type KnowledgeStore, type NewEpisode } from "./store.ts";

const PROJECT_ID = "01JLARKSPURAAAAAAAAAAAAAAA";
const HERON_ID = "01JHERONAAAAAAAAAAAAAAAAAA";
const SAID_AT = new Date(2026, 10, 2, 10, 0).getTime();
const DAY = 86_400_000;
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

function said(store: KnowledgeStore, text: string, options: { scope?: string; principal?: string; trust?: "owner" | "bot"; at?: number; kind?: NewEpisode["kind"] } = {}): number {
  return store.addEpisode({
    kind: options.kind ?? "message", principal: options.principal ?? "owner", trust: options.trust ?? "owner", scope: options.scope ?? "personal:owner",
    audience: ["owner"], occurredAt: options.at ?? SAID_AT, text,
  }, "system:test");
}

/** A scripted model: the extraction answer, then, when the conflict check
 * asks, the judge's answer for each pair it is shown. Keeps every prompt. */
function script(facts: readonly ScriptedFact[], judge: (pair: { rule?: boolean }) => string = () => "unsure") {
  const prompts: string[] = [];
  return {
    prompts,
    call: async (prompt: string) => {
      prompts.push(prompt);
      if (prompt.startsWith("Two facts about the same subject")) {
        const pairs = JSON.parse(prompt.slice(prompt.indexOf("Pairs:\n") + "Pairs:\n".length)) as { pair: number; rule?: boolean }[];
        return JSON.stringify({ decisions: pairs.map((pair) => ({ pair: pair.pair, decision: judge(pair) })) });
      }
      return JSON.stringify({ facts: facts.map(compactFact) });
    },
  };
}

const RULE_1 = "Commit subjects start with the ticket key and a colon, then a lower-case summary.";
const RULE_2 = "The last line of every commit message is \"Checked-by: npm run check <the files you checked>\", or \"Checked-by: none (<why>)\" when you checked none.";
const RULE_3 = "Never edit an existing\n   migration file.";
const RULES = `We are starting work on larkspur.

Rules for all work on this project, to be followed from now on:
1. ${RULE_1}
2. ${RULE_2}
3. ${RULE_3}

First task: add a settings page.`;

const rule = (episode: number, quote: string, extra: Partial<ScriptedFact> = {}): ScriptedFact => ({
  subject: { kind: "project", name: "larkspur" }, predicate: STANDING_RULE, object: { literal: quote.replace(/\s+/g, " ") },
  statement: "commit and migration rule", quote: { episode, text: quote }, confidence: 0.95, terms: ["convention"], ...extra,
});

const run = (extra: Partial<RetrievalRun> = {}): RetrievalRun => ({ kind: "run", id: "run-1", role: "lead", audience: ["owner"], asOf: Date.now() + 60_000, project: PROJECT_ID, ...extra });

const rows = (hdb: Hdb) => hdb.db.prepare(`SELECT f.predicate, f.scope, f.status, f.statement, f.object_literal, e.kind AS subject_kind, e.canonical_name AS subject
  FROM fact f JOIN entity e ON e.id = f.subject_entity_id ORDER BY f.id`).all();
const texts = (rules: readonly { text: string }[]) => rules.map((entry) => entry.text);

describe("standing rules (benchmark fix F2a, F2b)", () => {
  it("extracts each rule of a numbered list for a named project verbatim, in the project's scope, with the label as a search term", async () => {
    const { hdb, store } = setup();
    const episode = said(store, RULES);
    const model = script([rule(episode, RULE_1), rule(episode, RULE_2), rule(episode, RULE_3)]);
    const result = await extractEpisodes({ db: hdb.db, store, call: model.call }, { episodeIds: [episode] });

    expect(result.report).toMatchObject({ accepted: 3, rejected: { quote: 0, invalid: 0, trust: 0, predicate: 0 } });
    // The owner's own words, as the episode wrote them (line breaks kept, list number left out).
    expect(rows(hdb)).toEqual([RULE_1, RULE_2, RULE_3].map((text) => ({
      predicate: STANDING_RULE, scope: `project:${PROJECT_ID}`, status: "active", statement: text, object_literal: text, subject_kind: "project", subject: "larkspur",
    })));
    expect(hdb.db.prepare("SELECT quoted_span FROM fact_source ORDER BY fact_id").all()).toEqual([RULE_1, RULE_2, RULE_3].map((text) => ({ quoted_span: text })));
    expect((hdb.db.prepare("SELECT terms FROM fact_terms WHERE fact_id = ?").get(result.factIds[0]!) as { terms: string }).terms.split("\n"))
      .toEqual(["commit and migration rule", "convention"]);
    expect(model.prompts[0]).toContain(`- ${STANDING_RULE} (many; project or work_prefs facts only):`);
  });

  it("rejects as invalid a rule longer than a brief shows whole, never cutting it (F2c)", async () => {
    const { hdb, store } = setup();
    const long = `From now on, ${"check every changed file with the linter and the type checker before you commit it, ".repeat(30).trim()}`;
    expect(long.length).toBeGreaterThan(2_000);
    const episode = said(store, long);
    const result = await extractEpisodes({ db: hdb.db, store, call: script([rule(episode, long.slice(0, 1_900), { object: { literal: long.slice(0, 1_900) } })]).call }, { episodeIds: [episode] });
    expect(result.report).toMatchObject({ accepted: 0, rejected: { invalid: 1 } });
    expect(rows(hdb)).toEqual([]);
  });

  it("stores the whole item when the answer's value and quote are both cut at the same point, or the value is in other words", async () => {
    const { hdb, store } = setup();
    const episode = said(store, RULES);
    const cut = RULE_2.slice(0, RULE_2.indexOf(", or"));
    const result = await extractEpisodes({
      db: hdb.db, store, call: script([
        rule(episode, cut),
        rule(episode, "Never edit an existing", { object: { literal: "migrations are append-only" } }),
      ]).call,
    }, { episodeIds: [episode] });
    expect(result.report.accepted).toBe(2);
    expect(hdb.db.prepare("SELECT statement, object_literal FROM fact ORDER BY id").all()).toEqual([
      { statement: RULE_2, object_literal: RULE_2 },
      { statement: RULE_3, object_literal: RULE_3 },
    ]);
  });

  it("widens a quote to its whole sentence outside a list, and to whole items across a list", () => {
    const text = "Hello. From now on, always run the formatter before you commit. Thanks!\n- first rule\n  goes on here\n- second rule";
    const at = (quote: string) => ruleRegion(text, text.indexOf(quote), text.indexOf(quote) + quote.length);
    const slice = (region: { start: number; end: number }) => text.slice(region.start, region.end);
    expect(slice(at("always run the formatter"))).toBe("From now on, always run the formatter before you commit.");
    expect(slice(at("goes on"))).toBe("first rule\n  goes on here");
    expect(slice(at("here\n- second"))).toBe("first rule\n  goes on here\n- second rule");
  });

  it("stores the whole rule past an abbreviation, an unindented wrap, a wrapped sentence and a parent item's sub-items", async () => {
    const { hdb, store } = setup();
    const abbreviation = "From now on, use the staging DB, e.g. staging-2 or staging-3, for every test run.";
    const wrapped = "From now on always run the formatter before you\ncommit, and never commit with a failing check.";
    const item = "Never edit an existing\nmigration file; add a new one.";
    const nested = "Commit messages:\n   - start with the task key\n   - stay under 72 characters";
    const episode = said(store, `${abbreviation}\n\n${wrapped}\n\nRules:\n1. ${item}\n2. ${nested}\n3. Keep the changelog current.`);
    const owner = { subject: { kind: "principal", name: "owner" } } as const;
    const result = await extractEpisodes({
      db: hdb.db, store, call: script([
        rule(episode, "From now on, use the staging DB, e.g", owner),
        rule(episode, "From now on always run the formatter before you", owner),
        rule(episode, "Never edit an existing", owner),
        rule(episode, "Commit messages:", owner),
      ]).call,
    }, { episodeIds: [episode] });
    expect(result.report.accepted).toBe(4);
    expect(hdb.db.prepare("SELECT statement, status FROM fact ORDER BY id").all()).toEqual([abbreviation, wrapped, item, nested].map((statement) => ({ statement, status: "active" })));
  });

  it("splits sentences surely before an upper-case word or the paragraph's end; a lower-case word after a stop makes the region unsure and whole", () => {
    const region = (text: string, quote: string) => {
      const at = text.indexOf(quote);
      const found = ruleRegion(text, at, at + quote.length);
      return { text: text.slice(found.start, found.end), unsure: found.unsure ?? false };
    };
    // Certain: an upper-case word follows the stop, even after a URL.
    expect(region("Docs are at https://example.com/docs. Never push to main.", "Never push to main")).toEqual({ text: "Never push to main.", unsure: false });
    expect(region("Docs are at https://example.com/docs. Never push to main.", "Docs are at")).toEqual({ text: "Docs are at https://example.com/docs.", unsure: false });
    // Uncertain: a lower-case word follows the stop; the whole text up to the sure boundaries, for the owner.
    expect(region("From now on run pnpm check. pnpm lint is optional for drafts.", "run pnpm check"))
      .toEqual({ text: "From now on run pnpm check. pnpm lint is optional for drafts.", unsure: true });
    expect(region("hey thanks for the help. from now on always run the formatter before committing. anyway how was your weekend?", "always run the formatter"))
      .toEqual({ text: "hey thanks for the help. from now on always run the formatter before committing. anyway how was your weekend?", unsure: true });
    expect(region("Log each change in docs/kestrel-log.md. keep it short.", "keep it short")).toEqual({ text: "Log each change in docs/kestrel-log.md. keep it short.", unsure: true });
    // Never a boundary: inside a code span, after a short dotted token.
    expect(region("From now on run `pnpm exec vitest run. --changed` before you commit. Ok, thanks.", "From now on run"))
      .toEqual({ text: "From now on run `pnpm exec vitest run. --changed` before you commit.", unsure: false });
    expect(region("From now on use the staging DB, e.g. staging-2, for tests.", "use the staging DB")).toEqual({ text: "From now on use the staging DB, e.g. staging-2, for tests.", unsure: false });
  });

  it("files a rule whose sentence may end at an abbreviation for the owner's review, with its whole text", async () => {
    const { hdb, store } = setup();
    const etc = "From now on, lint, test, build etc. before any merge to main.";
    const vs = "prefer pnpm vs. npm for every install";
    const owner = { subject: { kind: "principal", name: "owner" } } as const;
    const first = said(store, etc);
    const second = said(store, vs);
    await extractEpisodes({ db: hdb.db, store, call: script([rule(first, "lint, test, build etc", owner)]).call }, { episodeIds: [first] });
    await extractEpisodes({ db: hdb.db, store, call: script([rule(second, "prefer pnpm vs", owner)]).call }, { episodeIds: [second] });
    expect(hdb.db.prepare("SELECT statement, status FROM fact ORDER BY id").all()).toEqual([{ statement: etc, status: "proposed" }, { statement: vs, status: "proposed" }]);
    expect(standingRulesFor(hdb.db, run(), PROJECT_ID)).toEqual([]);
  });

  it("files a rule for the owner's review, not in use, when its words cannot be located for sure", async () => {
    const { hdb, store } = setup();
    const episode = said(store, "From now on, tag each release with its date. Unrelated: we keep a changelog.");
    // The value points at other words than the quote's rule.
    const result = await extractEpisodes({
      db: hdb.db, store, call: script([rule(episode, "tag each release", { object: { literal: "we keep a changelog" }, subject: { kind: "principal", name: "owner" } })]).call,
    }, { episodeIds: [episode] });
    expect(result.report.accepted).toBe(1);
    expect(hdb.db.prepare("SELECT statement, status FROM fact").all()).toEqual([{ statement: "From now on, tag each release with its date.", status: "proposed" }]);
    expect(standingRulesFor(hdb.db, run(), PROJECT_ID)).toEqual([]);
    // A region that does not end as a finished rule, with more words after it on its line, reads as cut.
    const text = "always run the formatter before you commit";
    expect(looksCut(text, { start: 0, end: 24 })).toBe(true);
    expect(looksCut(text, { start: 0, end: text.length })).toBe(false);
    expect(looksCut("Rule one. Rule two.", { start: 0, end: 9 })).toBe(false);
  });

  it("files a rule with no project under the owner's work preferences, and in a project's conversation under that project, whatever it is called", async () => {
    const { hdb, store } = setup();
    const own = said(store, "From now on, always run the formatter before you commit.");
    await extractEpisodes({ db: hdb.db, store, call: script([rule(own, "always run the formatter", { subject: { kind: "principal", name: "owner" } })]).call }, { episodeIds: [own] });
    const inProject = said(store, "In the larkspur app, keep pull requests under 300 lines from now on.", { scope: `project:${PROJECT_ID}` });
    await extractEpisodes({
      db: hdb.db, store, call: script([rule(inProject, "keep pull requests under 300 lines", { subject: { kind: "project", name: "the larkspur app" } })]).call,
    }, { episodeIds: [inProject] });
    expect(rows(hdb)).toEqual([
      expect.objectContaining({ scope: "work_prefs:owner", statement: "From now on, always run the formatter before you commit.", subject_kind: "principal", subject: "owner" }),
      expect.objectContaining({ scope: `project:${PROJECT_ID}`, statement: "In the larkspur app, keep pull requests under 300 lines from now on.", subject_kind: "project", subject: "larkspur" }),
    ]);
  });

  it("gives a rule only from the owner's own words in a conversation, and refuses a subject that is no project or owner", async () => {
    const { hdb, store } = setup();
    const episode = said(store, RULES);
    const bot = said(store, `Noted: ${RULE_1}`, { principal: "bot:bot-a", trust: "bot" });
    const imported = said(store, `Old notes: ${RULE_1}`, { kind: "import" });
    const result = await extractEpisodes({
      db: hdb.db, store, call: script([rule(bot, RULE_1), rule(imported, RULE_1), rule(episode, RULE_1, { subject: { kind: "person", name: "Sam Okafor" } })]).call,
    }, { episodeIds: [episode, bot, imported] });
    expect(result.report).toMatchObject({ accepted: 0, rejected: { trust: 2, invalid: 1 } });
    expect(rows(hdb)).toEqual([]);
  });

  it("one sentence gives one fact: a preference quoted from inside a standing rule is dropped", async () => {
    const { hdb, store } = setup();
    const episode = said(store, "Always use pnpm from now on, in every project.");
    const result = await extractEpisodes({
      db: hdb.db, store, call: script([
        rule(episode, "Always use pnpm", { subject: { kind: "principal", name: "owner" } }),
        { subject: { kind: "principal", name: "owner" }, predicate: "prefers", object: { literal: "pnpm" }, statement: "The owner prefers pnpm.", quote: { episode, text: "use pnpm" }, confidence: 0.8, scope: "work_prefs" },
      ]).call,
    }, { episodeIds: [episode] });
    expect(result.report).toMatchObject({ accepted: 1, rejected: { duplicate: 1 } });
    expect(rows(hdb)).toEqual([expect.objectContaining({ predicate: STANDING_RULE, statement: "Always use pnpm from now on, in every project." })]);
  });

  it("a later rule the judge says replaces a rule supersedes it, keeping the old one as history", async () => {
    const { hdb, store } = setup();
    const first = said(store, RULES);
    const [oldId] = (await extractEpisodes({ db: hdb.db, store, call: script([rule(first, RULE_2)]).call }, { episodeIds: [first] })).factIds;
    const changed = "From now on the last line of every commit message is \"Verified-by: npm run check <the files you checked>\".";
    const later = said(store, changed, { at: SAID_AT + DAY });
    const model = script([rule(later, "Verified-by")], (pair) => (pair.rule ? "replaces" : "unsure"));
    const [newId] = (await extractEpisodes({ db: hdb.db, store, call: model.call }, { episodeIds: [later] })).factIds;

    expect(model.prompts[1]).toContain("added: the new rule is about something else, so it is added and kept beside the others");
    expect(model.prompts[1]).toContain("{\"pair\": 2, \"decision\": \"replaces\"}, {\"pair\": 3, \"decision\": \"added\"}");
    expect(hdb.db.prepare("SELECT id, status, superseded_by, statement FROM fact ORDER BY id").all()).toEqual([
      { id: oldId, status: "superseded", superseded_by: newId, statement: RULE_2 },
      { id: newId, status: "active", superseded_by: null, statement: changed },
    ]);
    expect(texts(projectStandingRules(hdb.db, run(), PROJECT_ID))).toEqual([changed]);
  });

  it("keeps a liking said beside a rule in one sentence: one fact each", async () => {
    const { hdb, store } = setup();
    const episode = said(store, "I like small pull requests, and from now on always run the formatter.");
    const result = await extractEpisodes({
      db: hdb.db, store, call: script([
        rule(episode, "from now on always run the formatter", { subject: { kind: "principal", name: "owner" } }),
        { subject: { kind: "principal", name: "owner" }, predicate: "prefers", object: { literal: "small pull requests" }, statement: "The owner prefers small pull requests.", quote: { episode, text: "I like small pull requests" }, confidence: 0.8, scope: "work_prefs" },
      ]).call,
    }, { episodeIds: [episode] });
    expect(result.report.accepted).toBe(2);
    expect(hdb.db.prepare("SELECT predicate FROM fact ORDER BY id").all()).toEqual([{ predicate: STANDING_RULE }, { predicate: "prefers" }]);
  });

  it("an added rule is kept beside the others: `added` keeps both, and a plain `supersede` of a rule is left to the owner", async () => {
    const { hdb, store } = setup();
    const first = said(store, RULES);
    await extractEpisodes({ db: hdb.db, store, call: script([rule(first, RULE_2)]).call }, { episodeIds: [first] });
    const added = "From now on every commit message also names the reviewer on its second line.";
    await extractEpisodes({ db: hdb.db, store, call: script([rule(said(store, added, { at: SAID_AT + DAY }), "names the reviewer")], () => "added").call }, { episodeIds: [first + 1] });
    const another = "From now on every commit message is written in the present tense.";
    await extractEpisodes({ db: hdb.db, store, call: script([rule(said(store, another, { at: SAID_AT + 2 * DAY }), "present tense")], () => "supersede").call }, { episodeIds: [first + 2] });

    expect(texts(projectStandingRules(hdb.db, run(), PROJECT_ID))).toEqual([RULE_2, added, another]);
    // The added rule was judged beside the held one; the plain supersede of each rule it shares words with waits for the owner.
    const reviews = (hdb.db.prepare("SELECT payload_json FROM memory_review WHERE kind = 'conflict' ORDER BY id").all() as { payload_json: string }[])
      .map((row) => (JSON.parse(row.payload_json) as { decided?: string }).decided ?? "open");
    expect(reviews).toEqual(["coexist", "open", "open"]);
  });

  it("holds a rule for a project not registered yet out of every project's rules, moves it in at registration, and a later change supersedes it", async () => {
    const { hdb, store } = setup();
    const episode = said(store, "On heron, from now on: tag each release with its date.");
    const [heldId] = (await extractEpisodes({
      db: hdb.db, store, call: script([rule(episode, "tag each release", { subject: { kind: "project", name: "heron" } })]).call,
    }, { episodeIds: [episode] })).factIds;
    expect(rows(hdb)).toEqual([expect.objectContaining({ scope: "work_prefs:owner", statement: "On heron, from now on: tag each release with its date.", subject_kind: "project", subject: "heron" })]);
    expect(projectStandingRules(hdb.db, run(), PROJECT_ID)).toEqual([]);
    expect(standingRulesFor(hdb.db, run(), PROJECT_ID)).toEqual([]);
    // The index names it as the project's.
    const core = createPinnedMemory(hdb.db, { now: () => Date.now() + 60_000 }).sessionCore({ key: "bot-1/t/e", botId: "bot-1", fresh: true, role: "lead", audience: ["owner"] });
    expect(core.text).toContain(`standing rule for project heron [f:${heldId}]:`);

    hdb.db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)").run(HERON_ID, "Heron");
    const [movedId] = adoptHeldRules(hdb.db, store, { id: HERON_ID, name: "Heron" });
    const heron = run({ project: HERON_ID, role: "builder" });
    expect(projectStandingRules(hdb.db, heron, HERON_ID)).toEqual([expect.objectContaining({ factId: movedId, scope: `project:${HERON_ID}`, about: "project" })]);

    const changed = "On heron, from now on: tag each release with its version, not its date.";
    const [newId] = (await extractEpisodes({
      db: hdb.db, store, call: script([rule(said(store, changed, { at: SAID_AT + DAY }), "tag each release", { subject: { kind: "project", name: "heron" } })], () => "replaces").call,
    }, { episodeIds: [episode + 1] })).factIds;
    expect(texts(projectStandingRules(hdb.db, heron, HERON_ID))).toEqual([changed]);
    expect(hdb.db.prepare("SELECT id, status, superseded_by FROM fact ORDER BY id").all()).toEqual([
      { id: heldId, status: "superseded", superseded_by: movedId },
      { id: movedId, status: "superseded", superseded_by: newId },
      { id: newId, status: "active", superseded_by: null },
    ]);
  });

  it("a held rule waiting for review reaches its project whichever comes first, the owner's acceptance or the registration", async () => {
    const { hdb, store } = setup();
    // Value and quote point at different words, so each rule lands proposed, held for heron.
    const held = async (text: string) => {
      const episode = said(store, `On heron, from now on: ${text}. Unrelated: we keep a changelog.`);
      const [id] = (await extractEpisodes({
        db: hdb.db, store, call: script([rule(episode, text, { object: { literal: "we keep a changelog" }, subject: { kind: "project", name: "heron" } })]).call,
      }, { episodeIds: [episode] })).factIds;
      expect(hdb.db.prepare("SELECT scope, status FROM fact WHERE id = ?").get(id!)).toEqual({ scope: "work_prefs:owner", status: "proposed" });
      return id!;
    };
    const review = createKnowledgeReview(hdb.db, store);
    const heron = run({ project: HERON_ID, role: "builder" });

    // Accepted first, then registered: registration moves the active rule.
    const first = await held("tag each release with its date");
    review.acceptFact(first);
    hdb.db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)").run(HERON_ID, "Heron");
    adoptHeldRules(hdb.db, store, { id: HERON_ID, name: "Heron" });
    expect(texts(standingRulesFor(hdb.db, heron, HERON_ID))).toEqual(["On heron, from now on: tag each release with its date."]);

    // A held rule still waiting when its project is registered already (one
    // held before this release, say) moves the moment the owner accepts it.
    const heronAtOwner = store.addEntity({ kind: "project", name: "heron", scope: "work_prefs:owner" }, "system:test");
    const quote = "On heron, from now on: tag each release with its date.";
    const source = said(store, `${quote} Also: sign every release tag.`);
    const second = store.addFact({
      subjectEntityId: heronAtOwner, predicate: STANDING_RULE, object: { literal: "Also: sign every release tag." }, statement: "Also: sign every release tag.",
      scope: "work_prefs:owner", audience: ["owner"], status: "proposed", confidence: 0.9, trust: "owner",
    }, [{ episodeId: source, quotedSpan: "Also: sign every release tag.", start: quote.length + 1, end: quote.length + 30 }], "system:test");
    expect(standingRulesFor(hdb.db, heron, HERON_ID)).toHaveLength(1);
    review.acceptFact(second);
    expect(texts(standingRulesFor(hdb.db, heron, HERON_ID))).toEqual([quote, "Also: sign every release tag."]);
    expect(hdb.db.prepare("SELECT status FROM fact WHERE id = ?").get(second)).toEqual({ status: "superseded" });
  });

  it("registration moves a held rule waiting for review as it is, and the owner's acceptance puts it in use for the project", async () => {
    const { hdb, store } = setup();
    const episode = said(store, "On heron, from now on: tag each release with its date. Unrelated: we keep a changelog.");
    const [heldId] = (await extractEpisodes({
      db: hdb.db, store, call: script([rule(episode, "tag each release", { object: { literal: "we keep a changelog" }, subject: { kind: "project", name: "heron" } })]).call,
    }, { episodeIds: [episode] })).factIds;
    hdb.db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)").run(HERON_ID, "Heron");
    const [movedId] = adoptHeldRules(hdb.db, store, { id: HERON_ID, name: "Heron" });
    expect(hdb.db.prepare("SELECT id, scope, status FROM fact ORDER BY id").all()).toEqual([
      { id: heldId, scope: "work_prefs:owner", status: "superseded" },
      { id: movedId, scope: `project:${HERON_ID}`, status: "proposed" },
    ]);
    const heron = run({ project: HERON_ID, role: "builder" });
    expect(standingRulesFor(hdb.db, heron, HERON_ID)).toEqual([]);
    createKnowledgeReview(hdb.db, store).acceptFact(movedId!);
    expect(texts(standingRulesFor(hdb.db, heron, HERON_ID))).toEqual(["On heron, from now on: tag each release with its date."]);
  });

  it("moves a held rule once: reopened, it finds its copy; an open review follows it; two projects of one name keep it held", async () => {
    const { hdb, store } = setup();
    const episode = said(store, "On heron, from now on: tag each release with its date.");
    const [heldId] = (await extractEpisodes({
      db: hdb.db, store, call: script([rule(episode, "tag each release", { subject: { kind: "project", name: "heron" } })]).call,
    }, { episodeIds: [episode] })).factIds;
    const reviewId = hdb.db.prepare("SELECT id FROM memory_review WHERE kind = 'accept_fact' AND status = 'open'").get() as { id: number };
    hdb.db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)").run(HERON_ID, "Heron");
    const [movedId] = adoptHeldRules(hdb.db, store, { id: HERON_ID, name: "Heron" });
    expect(JSON.parse((hdb.db.prepare("SELECT payload_json FROM memory_review WHERE id = ?").get(reviewId.id) as { payload_json: string }).payload_json))
      .toEqual({ factIds: [movedId] });

    // The held fact comes back (its copy reopened what it closed): it is moved onto the same copy, not copied twice.
    store.reopenSuperseded(movedId!, "owner");
    expect(hdb.db.prepare("SELECT count(*) AS n FROM fact WHERE scope = ?").get(`project:${HERON_ID}`)).toEqual({ n: 1 });
    expect(hdb.db.prepare("SELECT status, superseded_by FROM fact WHERE id = ?").get(heldId!)).toEqual({ status: "superseded", superseded_by: movedId });

    // Two registered projects whose names read the same: the rule stays held, and the ledger says why.
    const other = said(store, "On kite, from now on: sign every release tag.");
    const [kiteRule] = (await extractEpisodes({
      db: hdb.db, store, call: script([rule(other, "sign every release tag", { subject: { kind: "project", name: "kite" } })]).call,
    }, { episodeIds: [other] })).factIds;
    hdb.db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1), (?, ?, 1)").run("01JKITEAAAAAAAAAAAAAAAAAAA", "Kite", "01JKITEBBBBBBBBBBBBBBBBBBB", "kite ");
    expect(adoptHeldRules(hdb.db, store, { id: "01JKITEAAAAAAAAAAAAAAAAAAA", name: "Kite" })).toEqual([]);
    expect(hdb.db.prepare("SELECT scope, status FROM fact WHERE id = ?").get(kiteRule!)).toEqual({ scope: "work_prefs:owner", status: "active" });
    expect(hdb.db.prepare("SELECT detail_json FROM knowledge_ledger WHERE action = 'fact.held_ambiguous' AND target_id = ?").get(String(kiteRule)))
      .toEqual({ detail_json: JSON.stringify({ projects: ["01JKITEAAAAAAAAAAAAAAAAAAA", "01JKITEBBBBBBBBBBBBBBBBBBB"] }) });
  });

  it("search shows a rule verbatim; the memory index shows it bounded with its ref, and keeps the facts after it", async () => {
    const { hdb, store } = setup();
    const long = `From now on, every pull request description lists ${Array.from({ length: 40 }, (_, index) => `check ${index + 1}`).join(", ")}.`;
    const general = said(store, long);
    const [ruleId] = (await extractEpisodes({ db: hdb.db, store, call: script([rule(general, "every pull request description lists", { subject: { kind: "principal", name: "owner" } })]).call }, { episodeIds: [general] })).factIds;
    const owner = hdb.db.prepare("SELECT id FROM entity WHERE kind = 'principal'").get() as { id: number };
    store.addFact({ subjectEntityId: owner.id, predicate: "uses", object: { literal: "Neovim" }, statement: "The owner uses Neovim.", scope: "work_prefs:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner" }, [], "owner");

    const slice = retrieve(hdb.db, run(), "what must a pull request description list?", "tool", { maxFacts: 8, maxTokens: 4_000 });
    expect(slice.text).toContain(long);
    const core = createPinnedMemory(hdb.db, { now: () => Date.now() + 60_000 }).sessionCore({ key: "bot-1/t/e", botId: "bot-1", fresh: true, role: "lead", audience: ["owner"] });
    expect(core.text).toContain(`standing rule [f:${ruleId}]: From now on, every pull request description lists check 1`);
    expect(core.text).not.toContain("check 40");
    expect(core.text).toContain("uses Neovim");
    expect(core.cut).toBe(0);
  });

  it("standingRulesFor gives a project's rules and the owner's rules for all work, oldest first, each labelled", async () => {
    const { hdb, store } = setup();
    const episode = said(store, RULES);
    await extractEpisodes({ db: hdb.db, store, call: script([rule(episode, RULE_1), rule(episode, RULE_3)]).call }, { episodeIds: [episode] });
    const general = said(store, "From now on, always run the formatter before you commit.", { at: SAID_AT + DAY });
    await extractEpisodes({ db: hdb.db, store, call: script([rule(general, "always run the formatter", { subject: { kind: "principal", name: "owner" } })]).call }, { episodeIds: [general] });
    expect(standingRulesFor(hdb.db, run({ role: "builder" }), PROJECT_ID).map(({ text, scope, about }) => ({ text, scope, about }))).toEqual([
      { text: RULE_1, scope: `project:${PROJECT_ID}`, about: "project" },
      { text: RULE_3, scope: `project:${PROJECT_ID}`, about: "project" },
      { text: "From now on, always run the formatter before you commit.", scope: "work_prefs:owner", about: "owner" },
    ]);
    expect(texts(projectStandingRules(hdb.db, run(), PROJECT_ID))).toEqual([RULE_1, RULE_3]);
    // A peer's run, whose audience the owner-only rules do not hold, gets none.
    expect(standingRulesFor(hdb.db, run({ audience: ["peer:p1"] }), PROJECT_ID)).toEqual([]);
  });

  it("keeps a rule longer than an ordinary value whole; an ordinary value that long is still malformed", async () => {
    const { hdb, store } = setup();
    const long = `Every pull request description lists ${Array.from({ length: 60 }, (_, index) => `item ${index + 1}`).join(", ")}.`;
    expect(long.length).toBeGreaterThan(500);
    const episode = said(store, `Rules for larkspur from now on: ${long}`);
    const result = await extractEpisodes({
      db: hdb.db, store, call: script([
        rule(episode, long),
        { subject: { kind: "principal", name: "owner" }, predicate: "prefers", object: { literal: long }, statement: "The owner prefers long lists.", quote: { episode, text: long }, confidence: 0.8 },
      ]).call,
    }, { episodeIds: [episode] });
    expect(result.report).toMatchObject({ accepted: 1, rejected: { invalid: 1 } });
    // The whole sentence that holds it.
    expect(texts(projectStandingRules(hdb.db, run(), PROJECT_ID))).toEqual([`Rules for larkspur from now on: ${long}`]);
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
