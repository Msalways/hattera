// Memory of a conversation that works in projects by delegating
// (rnd/project-scope-plan.md 4.5): a batch gets its project when it is
// flushed, from the runs its own person's messages asked for, and stays
// personal otherwise; extraction still files what is sensitive about the
// owner under the owner's scope; recall names the project; a failing flush
// never drops or stalls the lane. Over a real hattera.db with real runs in
// a temporary data folder; the quiet spell runs on fake timers and the
// model is a script.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { flushProjectOf, sessionProjectOf } from "../routing/run-project.ts";
import { createRunStore, type RunStore } from "../routing/runs.ts";
import { compactFact, type ScriptedFact } from "../testing/extraction-answer.ts";
import { createKnowledgeIntake, sourceOf, type FlushedTurns, type KnowledgeTurn } from "./episodes.ts";
import { extractEpisodes } from "./extract.ts";
import { createKnowledgeJobs } from "./jobs.ts";
import { retrieve, type RetrievalRun } from "./retrieve.ts";
import type { Message } from "../store.ts";
import { createPinnedMemory } from "./pinned.ts";
import { createKnowledgeStore } from "./store.ts";
import { askingTurnOf, knowledgeTurnOf } from "./turn-match.ts";

const QUIET_MS = 120_000;
const ALPHA = "01JAAAAAAAAAAAAAAAAAAAAAAA";
const BETA = "01JBBBBBBBBBBBBBBBBBBBBBBB";
const UNREGISTERED = "01JZZZZZZZZZZZZZZZZZZZZZZZ";
const LEAD = "lead-bot";
const THREAD = "lead-thread";
const ACTOR = "system:knowledge-intake" as const;

const opened: Hdb[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  for (const hdb of opened.splice(0)) hdb.close();
});

interface Options {
  /** Wraps the intake's projectOf, so a test can make it fail. */
  projectOf?: (read: (turns: FlushedTurns) => string | null) => (turns: FlushedTurns) => string | null;
  hdb?: Hdb;
  /** Refuses the intake's read of the waiting lanes while it returns true. */
  backlogReadFails?: () => boolean;
}

/** The database as the intake sees it, refusing its backlog read on cue. */
function intakeDb(db: DatabaseSync, fails: (() => boolean) | undefined): DatabaseSync {
  if (!fails) return db;
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") {
        return (sql: string) => {
          if (sql.includes("SELECT DISTINCT") && fails()) throw new Error("database is locked");
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, key) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

function setup(options: Options = {}) {
  const hdb = options.hdb ?? openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-project-scope-")), appVersion: "9.9.9" });
  if (!options.hdb) {
    opened.push(hdb);
    for (const [id, name] of [[ALPHA, "alpha"], [BETA, "beta"]] as const) hdb.db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)").run(id, name);
  }
  const runs: RunStore = createRunStore(hdb);
  const store = createKnowledgeStore(hdb.db);
  const jobs = createKnowledgeJobs({ db: hdb.db, dailyTokenCap: () => 1_000 });
  const logged: string[] = [];
  // The spine's health as the runtime reports intake problems to it.
  const health: string[] = [];
  // As the runtime reads it (knowledgeFlushProject), with no project folder.
  const read = (turns: FlushedTurns) => flushProjectOf({ folder: () => null, runs }, turns);
  const intake = createKnowledgeIntake({
    db: intakeDb(hdb.db, options.backlogReadFails), store, jobs, quietMs: () => QUIET_MS, log: (line) => logged.push(line), projectOf: options.projectOf ? options.projectOf(read) : read,
    health: { failed: (message) => health.push(`failed: ${message}`), worked: () => health.push("worked") },
  });
  let count = (hdb.db.prepare("SELECT count(*) AS n FROM episode").get() as { n: number }).n;
  let worker = 0;
  const delegate = (project: string, extra: { requesterTurnId?: string; parentRunId?: string } = {}) => {
    worker += 1;
    return runs.create({
      kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", botId: "worker", roleId: "builder",
      threadId: `worker-${worker}`, sessionKey: `worker-${worker}`, requester: { botId: LEAD, threadId: THREAD }, project, ...extra,
    });
  };
  /** One finished turn of the owner's (or a peer's) in the lead's thread,
   * which delegated in `delegate` while it ran (asked for in its message). */
  const say = (person: string, bot: string, opts: { delegate?: string; senderId?: string | null; project?: string; during?: () => void } = {}) => {
    count += 1;
    const at = count * 1_000;
    if (opts.delegate) delegate(opts.delegate, { requesterTurnId: `turn-${count}` });
    opts.during?.();
    const turn: KnowledgeTurn = {
      botId: LEAD, threadId: THREAD, turnId: `turn-${count}`,
      person: { messageId: `m-${count}-p`, text: person, at, senderId: opts.senderId ?? null },
      bot: { messageId: `m-${count}-b`, text: bot, at: at + 500 },
      ...(opts.project ? { project: opts.project } : {}),
    };
    intake.noteTurn(turn);
  };
  const quiet = (ms = QUIET_MS) => vi.advanceTimersByTime(ms);
  return { hdb, store, runs, intake, say, quiet, delegate, logged, health };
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
    expect(hdb.db.prepare("SELECT count(*) AS n FROM knowledge_ledger WHERE action = 'episode.rescope' AND actor = ?").get(ACTOR)).toEqual({ n: 6 });
    expect(JSON.parse((hdb.db.prepare("SELECT detail_json FROM knowledge_ledger WHERE action = 'episode.rescope' ORDER BY id LIMIT 1").get() as { detail_json: string }).detail_json))
      .toEqual({ from: "personal:owner", to: `project:${ALPHA}` });
  });

  it("a later batch that delegated nowhere stays personal, also a clarification about another project in a thread that works in one", () => {
    const { hdb, say, quiet } = setup();
    say("Fix the login timeout in the web app.", "Delegated the login fix.", { delegate: ALPHA });
    quiet();
    say("Also make the toggle remember the choice per device.", "Noted.");
    quiet();
    say("For the docs site, which landing page copy do we keep?", "The second draft, I think.");
    quiet();
    expect(scopes(hdb)).toEqual([...repeat(`project:${ALPHA}`, 2), ...repeat("personal:owner", 4)]);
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
    expect(() => store.rescopeEpisodes([1], `project:${ALPHA}`, ACTOR)).toThrow(/immutable/);
  });

  it("two projects in one thread: each batch is filed by its own delegations", () => {
    const { hdb, say, quiet } = setup();
    say("Fix the login timeout in the web app.", "Delegated the login fix.", { delegate: ALPHA });
    quiet();
    say("Now update the docs site's landing page copy.", "Delegated the landing page copy.", { delegate: BETA });
    quiet();
    expect(scopes(hdb)).toEqual([...repeat(`project:${ALPHA}`, 2), ...repeat(`project:${BETA}`, 2)]);
  });

  it("a review run of one project that starts during another project's batch does not count: no person's message asked for it", () => {
    const { hdb, say, quiet, delegate } = setup();
    const work = delegate(ALPHA, { requesterTurnId: "earlier" });
    say("Now update the docs site's landing page copy.", "Delegated the landing page copy.", {
      delegate: BETA,
      // Hattera's review of the alpha work starts while this turn runs, asked for in the lead's thread.
      during: () => delegate(ALPHA, { parentRunId: work.id }),
    });
    quiet();
    expect(scopes(hdb)).toEqual(repeat(`project:${BETA}`, 2));
  });

  it("a batch that delegated in two projects at once stays personal", () => {
    const { hdb, say, quiet } = setup();
    say("Fix the login timeout in the web app.", "Delegated.", { delegate: ALPHA });
    say("And update the docs site's landing page copy.", "Delegated that too.", { delegate: BETA });
    quiet();
    expect(scopes(hdb)).toEqual(repeat("personal:owner", 4));
  });

  it("a run whose project is a legacy value, not a registered project, leaves the batch personal", () => {
    const { hdb, say, quiet } = setup();
    say("Fix the login timeout in the old app.", "Delegated.", { delegate: "hattera-old" });
    quiet();
    expect(scopes(hdb)).toEqual(repeat("personal:owner", 2));
  });

  it("a peer's batch keeps the peer's scope, and a project folder's batch keeps its folder", () => {
    const { hdb, say, quiet } = setup();
    say("Our deploy window is Tuesday mornings.", "Understood.", { senderId: "peer:key-1", delegate: ALPHA });
    quiet();
    say("This folder's tests run with Vitest.", "Noted.", { project: BETA, delegate: ALPHA });
    quiet();
    expect(scopes(hdb)).toEqual(["peer:key-1", "peer:key-1", `project:${BETA}`, `project:${BETA}`]);
  });
});

describe("a batch's runs are found by the engine turn, as the runtime records both (turn-match.ts)", () => {
  /** A thread as the runtime drives it: the transcript, the thread's live
   * engine turn (set by each event naming a turn, cleared at its end) and
   * the request's first turn, with delegate calls tagged by askingTurnOf
   * and finished turns read by knowledgeTurnOf. */
  function conversation(context: ReturnType<typeof setup>) {
    const path: Message[] = [];
    let at = 0;
    let live: string | undefined;
    let requestTurn: string | null = null;
    const add = (message: Partial<Message>) => path.push({ id: `msg-${path.length + 1}`, at: (at += 1_000), ...message } as Message);
    return {
      person: (text: string) => add({ role: "user", kind: "text", text }),
      startTurn: (turnId: string, opts: { newRequest?: boolean } = {}) => {
        live = turnId;
        if (opts.newRequest !== false) requestTurn = turnId;
      },
      // A driver that names the turn only when it ends.
      unstamped: () => { live = undefined; },
      delegate: (project: string) => {
        const turnId = askingTurnOf({ active: true, liveTurnId: live, requestTurnId: requestTurn });
        context.delegate(project, turnId ? { requesterTurnId: turnId } : {});
      },
      reply: (turnId: string, text: string) => {
        add({ role: "bot", kind: "text", text, turnId });
        live = undefined;
        const turn = knowledgeTurnOf(path, LEAD, THREAD, turnId, null);
        if (turn) context.intake.noteTurn(turn);
        return turn;
      },
    };
  }

  it("files a plain turn, a card continuation, a message that arrived mid-turn and a late-stamped turn under the project each delegated in", () => {
    const context = setup();
    const chat = conversation(context);
    // A plain turn.
    chat.person("Fix the login timeout in the web app.");
    chat.startTurn("T1");
    chat.delegate(ALPHA);
    chat.reply("T1", "Delegated the login fix.");
    context.quiet();
    // A card continuation: the request goes on in a new engine turn after
    // the owner answers the card, which the reply's person line is.
    chat.person("Update the docs site's landing page.");
    chat.startTurn("T2");
    chat.reply("T2", "Shall I ask the designer first?");
    chat.person("Yes, ask the designer.");
    chat.startTurn("T3", { newRequest: false });
    chat.delegate(BETA);
    expect(chat.reply("T3", "Asked the designer.")!.person.text).toBe("Yes, ask the designer.");
    context.quiet();
    // A message that arrives while the turn runs: the reply's person line is
    // the later message, the run was asked for under the first.
    chat.person("Add a dark mode toggle to the web app.");
    chat.startTurn("T4");
    chat.delegate(ALPHA);
    chat.person("And keep the default light.");
    expect(chat.reply("T4", "Delegated the toggle.")!.person.text).toBe("And keep the default light.");
    context.quiet();
    // A driver that names the turn only at its end: the request's first turn.
    chat.person("Now the docs search box.");
    chat.startTurn("T5");
    chat.unstamped();
    chat.delegate(BETA);
    chat.reply("T5", "Delegated the search box.");
    context.quiet();
    expect(scopes(context.hdb)).toEqual([
      `project:${ALPHA}`, `project:${ALPHA}`,
      `project:${BETA}`, `project:${BETA}`, `project:${BETA}`, `project:${BETA}`,
      `project:${ALPHA}`, `project:${ALPHA}`,
      `project:${BETA}`, `project:${BETA}`,
    ]);
  });

  it("two engines on one thread read the same session project from the stored runs", () => {
    const context = setup();
    const chat = conversation(context);
    chat.person("Fix the login timeout in the web app.");
    chat.startTurn("T1");
    chat.delegate(ALPHA);
    chat.reply("T1", "Delegated.");
    const pinned = createPinnedMemory(context.hdb.db);
    const sessionOn = (engine: string) => pinned.sessionCore({
      key: `${LEAD}/${THREAD}/${engine}`, botId: LEAD, fresh: false, role: "lead", audience: ["owner"],
      ...((project) => (project ? { project } : {}))(sessionProjectOf(null, context.runs.threadRunProjects(THREAD))),
    });
    sessionOn("engine-1");
    sessionOn("engine-2");
    expect(context.hdb.db.prepare("SELECT session_key, project FROM knowledge_session ORDER BY session_key").all()).toEqual([
      { session_key: `${LEAD}/${THREAD}/engine-1`, project: ALPHA }, { session_key: `${LEAD}/${THREAD}/engine-2`, project: ALPHA },
    ]);
  });
});

describe("the one move the database admits (0087)", () => {
  /** An episode written straight to the store, past or at the watermark. */
  function episode(context: ReturnType<typeof setup>, scope: string, extra: { audience?: string[]; kind?: "message" | "document"; source?: string | null } = {}) {
    const source = extra.source === undefined ? sourceOf(LEAD, THREAD) : extra.source;
    return context.store.addEpisode({
      kind: extra.kind ?? "message", kindData: source ? { source, role: "person" } : {}, principal: "owner", trust: "owner", scope,
      occurredAt: 1, text: "We ship on Fridays.", audience: extra.audience ?? ["owner"],
    }, ACTOR);
  }
  const move = (context: ReturnType<typeof setup>, id: number, to: string) => () => context.store.rescopeEpisodes([id], to, ACTOR);

  it("moves a waiting owner's chat message from their personal scope to a registered project", () => {
    const context = setup();
    const id = episode(context, "personal:owner");
    move(context, id, `project:${ALPHA}`)();
    expect(scopes(context.hdb)).toEqual([`project:${ALPHA}`]);
  });

  it("refuses every other move", () => {
    const context = setup();
    const refused = (id: number, to: string) => expect(move(context, id, to)).toThrow(/immutable/);
    refused(episode(context, `project:${ALPHA}`), `project:${BETA}`);
    refused(episode(context, `project:${ALPHA}`), "personal:owner");
    refused(episode(context, "peer:key-1", { audience: ["owner", "peer:key-1"] }), `project:${ALPHA}`);
    refused(episode(context, "personal:owner", { audience: ["owner", "peer:key-1"] }), `project:${ALPHA}`);
    refused(episode(context, "personal:owner"), `project:${UNREGISTERED}`);
    refused(episode(context, "personal:owner"), "project:alpha");
    refused(episode(context, "personal:owner", { kind: "document" }), `project:${ALPHA}`);
    refused(episode(context, "personal:owner", { source: null }), `project:${ALPHA}`);
    // Quoted by a fact.
    const quoted = episode(context, "personal:owner");
    const entity = context.store.addEntity({ kind: "topic", name: "release", scope: "personal:owner" }, ACTOR);
    context.store.addFact({ subjectEntityId: entity, predicate: "decided", object: { literal: "Fridays" }, statement: "Releases ship on Fridays.", scope: "personal:owner",
      audience: ["owner"], status: "active", confidence: 0.9, trust: "owner" }, [{ episodeId: quoted, quotedSpan: "We ship on Fridays", start: 0, end: 18 }], "owner");
    refused(quoted, `project:${ALPHA}`);
    // Cleared by a privacy delete.
    const deleted = episode(context, "personal:owner");
    context.hdb.db.prepare("UPDATE episode SET text = '', kind_data_json = '{}', deleted_at = 1 WHERE id = ?").run(deleted);
    refused(deleted, `project:${ALPHA}`);
    // At or below its lane's watermark: given to a job already.
    const given = episode(context, "personal:owner");
    context.hdb.db.prepare("INSERT INTO extraction_watermark (source_id, last_episode_id, extractor_version, updated_at) VALUES (?, ?, 'x1', 1)").run(sourceOf(LEAD, THREAD), given);
    refused(given, `project:${ALPHA}`);
  });
});

describe("a failing flush never drops or stalls the lane", () => {
  it("is reported and tried again with a growing wait, then queues the batch", () => {
    let failures = 2;
    const { hdb, say, quiet, logged } = setup({ projectOf: (read) => (turns) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error("runs unreadable");
      }
      return read(turns);
    } });
    say("Fix the login timeout in the web app.", "Delegated.", { delegate: ALPHA });
    quiet();
    expect(jobsOf(hdb)).toEqual([]);
    expect(logged).toEqual([expect.stringContaining("could not queue chat:lead-bot:lead-thread (attempt 1), trying again in 120s: runs unreadable")]);
    quiet();
    expect(logged[1]).toContain("(attempt 2), trying again in 240s");
    quiet(QUIET_MS * 2 - 1);
    expect(jobsOf(hdb)).toEqual([]);
    quiet(1);
    expect(jobsOf(hdb)).toEqual([[1, 2]]);
    expect(scopes(hdb)).toEqual(repeat(`project:${ALPHA}`, 2));
  });

  it("keeps a new turn when the flush before a change of scope fails, and queues each scope as its own job", () => {
    let fail = true;
    const { hdb, say, quiet, logged } = setup({ projectOf: (read) => (turns) => {
      if (fail) throw new Error("runs unreadable");
      return read(turns);
    } });
    say("Fix the login timeout in the web app.", "Delegated.", { delegate: ALPHA });
    say("Our deploy window is Tuesday mornings.", "Understood.", { senderId: "peer:key-1" });
    expect(logged).toEqual([expect.stringContaining("before a change of scope; keeping the new turn")]);
    expect(scopes(hdb)).toEqual(["personal:owner", "personal:owner", "peer:key-1", "peer:key-1"]);
    fail = false;
    quiet();
    expect(jobsOf(hdb)).toEqual([[1, 2], [3, 4]]);
    expect(scopes(hdb)).toEqual([`project:${ALPHA}`, `project:${ALPHA}`, "peer:key-1", "peer:key-1"]);
  });

  it("at start, queues every lane it can and reports and retries the one that fails, throwing nothing", () => {
    const first = setup();
    first.say("Fix the login timeout in the web app.", "Delegated.", { delegate: ALPHA });
    first.intake.stop();
    // A second lane, in another thread, waiting too.
    first.store.addEpisode({ kind: "message", kindData: { source: sourceOf(LEAD, "other-thread"), botId: LEAD, threadId: "other-thread", turnId: "t", role: "person" },
      sourceRef: "o-1", principal: "owner", trust: "owner", scope: "personal:owner", occurredAt: 1, text: "Book the dentist for Monday.", audience: ["owner"] }, ACTOR);
    let fail = true;
    const restarted = setup({ hdb: first.hdb, projectOf: (read) => (turns) => {
      if (fail && turns.threadId === THREAD) throw new Error("runs unreadable");
      return read(turns);
    } });
    expect(() => restarted.intake.queueBacklog()).not.toThrow();
    expect(jobsOf(first.hdb)).toEqual([[3]]);
    expect(restarted.logged).toEqual([expect.stringContaining(`could not queue ${sourceOf(LEAD, THREAD)} at start`)]);
    expect(restarted.health).toEqual([expect.stringContaining("failed: knowledge: could not queue")]);
    fail = false;
    restarted.quiet();
    expect(jobsOf(first.hdb)).toEqual([[3], [1, 2]]);
    // Working again: the owner's notice clears.
    expect(restarted.health.at(-1)).toBe("worked");
  });

  it("a backlog that cannot be read is retried with a growing wait and shown to the owner until it works", () => {
    const first = setup();
    first.say("Fix the login timeout in the web app.", "Delegated.", { delegate: ALPHA });
    first.intake.stop();
    let failures = 2;
    const restarted = setup({ hdb: first.hdb, backlogReadFails: () => failures-- > 0 });
    expect(() => restarted.intake.queueBacklog()).not.toThrow();
    expect(jobsOf(first.hdb)).toEqual([]);
    expect(restarted.health).toEqual([expect.stringContaining("failed: knowledge: could not read the lanes waiting to be queued (attempt 1), trying again in 120s: database is locked")]);
    restarted.quiet();
    expect(restarted.health[1]).toContain("(attempt 2), trying again in 240s");
    restarted.quiet(QUIET_MS * 2);
    expect(jobsOf(first.hdb)).toEqual([[1, 2]]);
    expect(restarted.health.at(-1)).toBe("worked");
  });
});

describe("what a project batch becomes, and who reads it (4.5)", () => {
  const fact = (episode: number, quote: string, extra: Partial<ScriptedFact> & Pick<ScriptedFact, "subject" | "predicate" | "object" | "statement">): ScriptedFact => ({
    quote: { episode, text: quote }, valid_from: null, confidence: 0.9, ...extra,
  });
  const SAID = "alpha uses Postgres. alpha stores patient records. Never push straight to main, in any repo. I am allergic to penicillin. I plan to file for divorce.";
  const ANSWER = (episode: number) => [
    fact(episode, "alpha uses Postgres", { subject: { kind: "project", name: "alpha" }, predicate: "uses", object: { literal: "Postgres" }, statement: "alpha's database is Postgres." }),
    // A sensitive fact about the project, not the owner: the project's.
    fact(episode, "alpha stores patient records", {
      subject: { kind: "project", name: "alpha" }, predicate: "owns", object: { literal: "patient records" }, statement: "alpha stores patient records.", sensitivity: "health",
    }),
    fact(episode, "Never push straight to main, in any repo", {
      subject: { kind: "principal", name: "owner" }, predicate: "prefers", object: { literal: "no pushes to main" }, statement: "The owner never wants anything pushed straight to main.", scope: "work_prefs",
    }),
    // About the owner, and sensitive: the owner's, whatever scope the answer gave.
    fact(episode, "I am allergic to penicillin", {
      subject: { kind: "principal", name: "owner" }, predicate: "allergic_to", object: { literal: "penicillin" }, statement: "The owner is allergic to penicillin.", scope: "work_prefs",
    }),
    fact(episode, "I plan to file for divorce", {
      subject: { kind: "principal", name: "owner" }, predicate: "plans", object: { literal: "file for divorce" }, statement: "The owner plans to file for divorce.", sensitivity: "personal", scope: "project",
    }),
  ];
  const EXPECTED = (project: string) => [
    { statement: "alpha's database is Postgres.", scope: project, sensitivity: "normal", status: "active", audience: "owner" },
    { statement: "alpha stores patient records.", scope: project, sensitivity: "health", status: "proposed", audience: "owner" },
    { statement: "The owner never wants anything pushed straight to main.", scope: "work_prefs:owner", sensitivity: "normal", status: "active", audience: "owner" },
    { statement: "The owner is allergic to penicillin.", scope: "personal:owner", sensitivity: "health", status: "proposed", audience: "owner" },
    { statement: "The owner plans to file for divorce.", scope: "personal:owner", sensitivity: "personal", status: "proposed", audience: "owner" },
  ];

  async function extracted(opts: { project?: string } = {}) {
    const context = setup();
    const { hdb, store, say, quiet } = context;
    say(SAID, "Noted, and I asked the builder to start.", opts.project ? { project: opts.project } : { delegate: ALPHA });
    quiet();
    const result = await extractEpisodes({ db: hdb.db, store, call: async () => JSON.stringify({ facts: ANSWER(1).map(compactFact) }) }, { episodeIds: jobsOf(hdb)[0]! });
    expect(result.report.accepted).toBe(5);
    return context;
  }

  const filed = (hdb: Hdb) => hdb.db.prepare(`SELECT f.statement, f.scope, f.sensitivity, f.status, (SELECT group_concat(principal) FROM fact_audience a WHERE a.fact_id = f.id) AS audience
    FROM fact f ORDER BY f.id`).all();
  const read = (hdb: Hdb, run: Omit<RetrievalRun, "kind" | "asOf">, query: string) =>
    retrieve(hdb.db, { kind: "session", asOf: Date.now(), ...run }, query, "tool", { maxFacts: 8, maxTokens: 1_000 }).lines;

  it("files the project's facts in the project, sensitive ones too, a work preference in the owner's work preferences, and the owner's sensitive remarks in their personal scope", async () => {
    const { hdb } = await extracted();
    expect(filed(hdb)).toEqual(EXPECTED(`project:${ALPHA}`));
  });

  it("files the same way in a conversation whose bot works in a project's folder", async () => {
    const { hdb } = await extracted({ project: BETA });
    expect(filed(hdb)).toEqual(EXPECTED(`project:${BETA}`));
  });

  it("a worker in the project reads the project's fact and none of the sensitive ones", async () => {
    const { hdb } = await extracted();
    const worker = { id: "run-1", role: "worker", audience: ["owner"], project: ALPHA };
    expect(read(hdb, worker, "Postgres database").join("\n")).toContain("project alpha: alpha's database is Postgres.");
    for (const query of ["patient records", "penicillin allergy", "divorce"]) expect(read(hdb, worker, query).join("\n")).not.toMatch(/patient|penicillin|divorce/);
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
