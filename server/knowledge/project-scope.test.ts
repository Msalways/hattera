// Memory of a conversation that works in projects by delegating
// (rnd/project-scope-plan.md 4.5): a batch gets its project when it is
// flushed, from the runs its own turns asked for, else the thread's single
// project; extraction still files what is about the owner under the
// owner's scopes; recall names the project. Over a real hattera.db with
// real runs in a temporary data folder; the quiet spell runs on fake
// timers and the model is a script.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { knowledgeProjectOf } from "../routing/run-project.ts";
import { createRunStore, type RunStore } from "../routing/runs.ts";
import { compactFact, type ScriptedFact } from "../testing/extraction-answer.ts";
import { createKnowledgeIntake, type KnowledgeTurn } from "./episodes.ts";
import { extractEpisodes } from "./extract.ts";
import { createKnowledgeJobs } from "./jobs.ts";
import { retrieve, type RetrievalRun } from "./retrieve.ts";
import { createKnowledgeStore } from "./store.ts";

const QUIET_MS = 120_000;
const ALPHA = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const BETA = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const LEAD = "lead-bot";
const THREAD = "lead-thread";

const opened: Hdb[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  for (const hdb of opened.splice(0)) hdb.close();
});

function setup() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-project-scope-")), appVersion: "9.9.9" });
  opened.push(hdb);
  for (const [id, name] of [[ALPHA, "alpha"], [BETA, "beta"]] as const) hdb.db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)").run(id, name);
  let clock = 0;
  const runs: RunStore = createRunStore(hdb, () => clock);
  const store = createKnowledgeStore(hdb.db);
  const jobs = createKnowledgeJobs({ db: hdb.db, dailyTokenCap: () => 1_000 });
  // When each person's message was sent, as the transcript has it.
  const personAt: number[] = [];
  // As the runtime reads it (knowledgeFlushProject), with no project folder.
  const intake = createKnowledgeIntake({
    db: hdb.db, store, jobs, quietMs: () => QUIET_MS,
    projectOf: (turns) => knowledgeProjectOf(null, runs.threadRunProjects(turns.threadId), { from: turns.from, until: personAt.find((at) => at > turns.to) ?? null }),
  });
  let count = 0;
  let worker = 0;
  /** One finished turn of the owner's (or a peer's) in the lead's thread,
   * which delegated in `delegate` while it ran. */
  const say = (person: string, bot: string, options: { delegate?: string; senderId?: string | null; project?: string } = {}) => {
    count += 1;
    const at = count * 1_000;
    personAt.push(at);
    if (options.delegate) {
      clock = at + 200;
      worker += 1;
      runs.create({
        kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", botId: "worker", roleId: "builder",
        threadId: `worker-${worker}`, sessionKey: `worker-${worker}`, requester: { botId: LEAD, threadId: THREAD }, project: options.delegate,
      });
    }
    const turn: KnowledgeTurn = {
      botId: LEAD, threadId: THREAD, turnId: `turn-${count}`,
      person: { messageId: `m-${count}-p`, text: person, at, senderId: options.senderId ?? null },
      bot: { messageId: `m-${count}-b`, text: bot, at: at + 500 },
      ...(options.project ? { project: options.project } : {}),
    };
    intake.noteTurn(turn);
  };
  const quiet = () => vi.advanceTimersByTime(QUIET_MS);
  return { hdb, store, runs, intake, say, quiet };
}

const scopes = (hdb: Hdb) => (hdb.db.prepare("SELECT scope FROM episode ORDER BY id").all() as { scope: string }[]).map((row) => row.scope);
const jobsOf = (hdb: Hdb) => (hdb.db.prepare("SELECT episode_ids_json FROM knowledge_job ORDER BY id").all() as { episode_ids_json: string }[])
  .map((row) => JSON.parse(row.episode_ids_json) as number[]);
const audiences = (hdb: Hdb) => (hdb.db.prepare("SELECT group_concat(principal) AS audience FROM episode_audience GROUP BY episode_id ORDER BY episode_id").all() as { audience: string }[])
  .map((row) => row.audience);
const repeat = <T>(value: T, times: number) => Array.from({ length: times }, () => value);

describe("a batch gets its project when it is flushed (4.5)", () => {
  it("a clarification over two turns, then a delegation on the third: the batch flushed after it is filed under the project, all of it", () => {
    const { hdb, say, quiet } = setup();
    say("I want a dark mode toggle in the settings page.", "Which settings page, the app's or the admin's?");
    say("The app's settings page, and keep the default light.", "Got it. Shall I ask the builder?");
    say("Yes, go ahead with it.", "Delegated the dark mode toggle to the builder.", { delegate: ALPHA });
    // Written in the owner's personal scope when the turns finished ...
    expect(scopes(hdb)).toEqual(repeat("personal:owner", 6));
    quiet();
    // ... and filed under the project when flushed, for the owner alone.
    expect(scopes(hdb)).toEqual(repeat(`project:${ALPHA}`, 6));
    expect(audiences(hdb)).toEqual(repeat("owner", 6));
    expect(jobsOf(hdb)).toEqual([[1, 2, 3, 4, 5, 6]]);
    expect(hdb.db.prepare("SELECT count(*) AS n FROM knowledge_ledger WHERE action = 'episode.rescope' AND actor = 'system:knowledge-intake'").get()).toEqual({ n: 6 });
    expect(JSON.parse((hdb.db.prepare("SELECT detail_json FROM knowledge_ledger WHERE action = 'episode.rescope' ORDER BY id LIMIT 1").get() as { detail_json: string }).detail_json))
      .toEqual({ from: "personal:owner", to: `project:${ALPHA}` });

    // A later batch that delegated nowhere goes under the thread's single project.
    say("Also make the toggle remember the choice per device.", "Noted, I will tell the builder.");
    quiet();
    expect(scopes(hdb).slice(6)).toEqual(repeat(`project:${ALPHA}`, 2));
  });

  it("a batch flushed before any delegation stays personal (the stated known limit), and can no longer be moved", () => {
    const { hdb, store, say, quiet } = setup();
    say("I want a dark mode toggle in the settings page.", "Which settings page, the app's or the admin's?");
    say("The app's settings page, and keep the default light.", "Got it.");
    quiet();
    say("Go ahead and ask the builder now.", "Delegated the dark mode toggle.", { delegate: ALPHA });
    quiet();
    expect(scopes(hdb)).toEqual([...repeat("personal:owner", 4), ...repeat(`project:${ALPHA}`, 2)]);
    expect(jobsOf(hdb)).toEqual([[1, 2, 3, 4], [5, 6]]);
    // Given to a job, an episode keeps its scope: the database refuses the move.
    expect(() => store.rescopeEpisodes([1], `project:${ALPHA}`, "system:knowledge-intake")).toThrow(/immutable/);
  });

  it("two projects in one thread: each batch is filed by its own delegations, and one with none in a thread of several stays personal", () => {
    const { hdb, say, quiet } = setup();
    say("Fix the login timeout in the web app.", "Delegated the login fix.", { delegate: ALPHA });
    quiet();
    say("Now update the docs site's landing page copy.", "Delegated the landing page copy.", { delegate: BETA });
    quiet();
    say("Remind me what we were talking about earlier today.", "The login fix and the landing page copy.");
    quiet();
    expect(scopes(hdb)).toEqual([...repeat(`project:${ALPHA}`, 2), ...repeat(`project:${BETA}`, 2), ...repeat("personal:owner", 2)]);
  });

  it("a batch that delegated in two projects at once stays personal", () => {
    const { hdb, say, quiet } = setup();
    say("Fix the login timeout in the web app.", "Delegated.", { delegate: ALPHA });
    say("And update the docs site's landing page copy.", "Delegated that too.", { delegate: BETA });
    quiet();
    expect(scopes(hdb)).toEqual(repeat("personal:owner", 4));
  });

  it("a peer's batch keeps the peer's scope, and a project folder's batch keeps its folder", () => {
    const { hdb, say, quiet } = setup();
    say("Fix the login timeout in the web app.", "Delegated.", { delegate: ALPHA });
    quiet();
    say("Our deploy window is Tuesday mornings.", "Understood.", { senderId: "peer:key-1" });
    quiet();
    say("This folder's tests run with Vitest.", "Noted.", { project: BETA });
    quiet();
    expect(scopes(hdb)).toEqual([...repeat(`project:${ALPHA}`, 2), "peer:key-1", "peer:key-1", `project:${BETA}`, `project:${BETA}`]);
  });
});

describe("what a project batch becomes, and who reads it (4.5)", () => {
  const fact = (episode: number, quote: string, extra: Partial<ScriptedFact> & Pick<ScriptedFact, "subject" | "predicate" | "object" | "statement">): ScriptedFact => ({
    quote: { episode, text: quote }, valid_from: null, confidence: 0.9, ...extra,
  });

  async function extracted() {
    const context = setup();
    const { hdb, store, say, quiet } = context;
    say("alpha uses Postgres. Never push straight to main, in any repo. I am allergic to penicillin. I plan to file for divorce.",
      "Noted, and I asked the builder to start.", { delegate: ALPHA });
    quiet();
    expect(scopes(hdb)).toEqual(repeat(`project:${ALPHA}`, 2));
    const answer = [
      fact(1, "alpha uses Postgres", { subject: { kind: "project", name: "alpha" }, predicate: "uses", object: { literal: "Postgres" }, statement: "alpha's database is Postgres." }),
      fact(1, "Never push straight to main, in any repo", {
        subject: { kind: "principal", name: "owner" }, predicate: "prefers", object: { literal: "no pushes to main" }, statement: "The owner never wants anything pushed straight to main.", scope: "work_prefs",
      }),
      // A health remark the answer gave no scope: the owner's, never the project's.
      fact(1, "I am allergic to penicillin", { subject: { kind: "principal", name: "owner" }, predicate: "allergic_to", object: { literal: "penicillin" }, statement: "The owner is allergic to penicillin." }),
      fact(1, "I plan to file for divorce", {
        subject: { kind: "principal", name: "owner" }, predicate: "plans", object: { literal: "file for divorce" }, statement: "The owner plans to file for divorce.", sensitivity: "personal",
      }),
    ];
    const result = await extractEpisodes({ db: hdb.db, store, call: async () => JSON.stringify({ facts: answer.map(compactFact) }) }, { episodeIds: jobsOf(hdb)[0]! });
    expect(result.report.accepted).toBe(4);
    return context;
  }

  const filed = (hdb: Hdb) => hdb.db.prepare(`SELECT f.statement, f.scope, f.sensitivity, (SELECT group_concat(principal) FROM fact_audience a WHERE a.fact_id = f.id) AS audience
    FROM fact f ORDER BY f.id`).all();
  const read = (hdb: Hdb, run: Omit<RetrievalRun, "kind" | "asOf">, query: string) =>
    retrieve(hdb.db, { kind: "session", asOf: Date.now(), ...run }, query, "tool", { maxFacts: 8, maxTokens: 1_000 }).lines;

  it("files the project's fact in the project, a work preference in the owner's work preferences, and health and personal remarks in the owner's personal scope", async () => {
    const { hdb } = await extracted();
    expect(filed(hdb)).toEqual([
      { statement: "alpha's database is Postgres.", scope: `project:${ALPHA}`, sensitivity: "normal", audience: "owner" },
      { statement: "The owner never wants anything pushed straight to main.", scope: "work_prefs:owner", sensitivity: "normal", audience: "owner" },
      { statement: "The owner is allergic to penicillin.", scope: "personal:owner", sensitivity: "health", audience: "owner" },
      { statement: "The owner plans to file for divorce.", scope: "personal:owner", sensitivity: "personal", audience: "owner" },
    ]);
  });

  it("a worker in the project reads the project's fact and none of the owner's sensitive remarks", async () => {
    const { hdb } = await extracted();
    const worker = { id: "run-1", role: "worker", audience: ["owner"], project: ALPHA };
    expect(read(hdb, worker, "Postgres database").join("\n")).toContain("project alpha: alpha's database is Postgres.");
    for (const query of ["penicillin allergy", "divorce"]) expect(read(hdb, worker, query).join("\n")).not.toMatch(/penicillin|divorce/);
  });

  it("recall names the project, with \"(another project)\" in a conversation that works in a different one", async () => {
    const { hdb } = await extracted();
    const lead = { id: "s-1", role: "lead", audience: ["owner"] };
    expect(read(hdb, { ...lead, project: ALPHA }, "Postgres database")).toContainEqual(expect.stringMatching(/ project alpha: alpha's database is Postgres\.$/));
    expect(read(hdb, { ...lead, project: BETA }, "Postgres database")).toContainEqual(expect.stringMatching(/ project alpha \(another project\): alpha's database is Postgres\.$/));
    expect(read(hdb, lead, "Postgres database").join("\n")).not.toContain(ALPHA);
  });

  it("a peer in the thread never sees the owner's project facts: their audience stays the owner", async () => {
    const { hdb } = await extracted();
    const withPeer = { id: "s-2", role: "lead", audience: ["owner", "peer:key-1"], project: ALPHA };
    expect(read(hdb, withPeer, "Postgres database").join("\n")).not.toContain("Postgres");
  });
});
