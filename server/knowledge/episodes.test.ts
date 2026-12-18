// K-03: finished turns become episodes, and a quiet lane becomes one job,
// over a real hattera.db in a temporary data folder. The quiet spell runs on
// fake timers; nothing calls a model.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createKnowledgeIntake, isAcknowledgement, salienceSkip, sourceOf, speakerOf, type KnowledgeTurn } from "./episodes.ts";
import { createKnowledgeJobs } from "./jobs.ts";
import { createKnowledgeStore } from "./store.ts";

const QUIET_MS = 120_000;
const opened: Hdb[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});
afterEach(() => {
  vi.useRealTimers();
  for (const hdb of opened.splice(0)) hdb.close();
});

function setup(hdb?: Hdb) {
  const db = hdb ?? openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-knowledge-episodes-")), appVersion: "9.9.9" });
  if (!hdb) opened.push(db);
  const store = createKnowledgeStore(db.db);
  const jobs = createKnowledgeJobs({ db: db.db, dailyTokenCap: () => 1_000 });
  const intake = createKnowledgeIntake({ db: db.db, store, jobs, quietMs: () => QUIET_MS });
  return { hdb: db, store, jobs, intake };
}

let turnCount = 0;
function turn(person: string, bot: string, options: { senderId?: string | null; threadId?: string } = {}): KnowledgeTurn {
  turnCount += 1;
  return {
    botId: "bot-a", threadId: options.threadId ?? "thread-1", turnId: `turn-${turnCount}`,
    person: { messageId: `m-${turnCount}-p`, text: person, at: 1_000 * turnCount, senderId: options.senderId ?? null },
    bot: { messageId: `m-${turnCount}-b`, text: bot, at: 1_000 * turnCount + 500 },
  };
}

const episodesOf = (hdb: Hdb) => hdb.db.prepare(`SELECT e.principal, e.trust, e.scope, e.text, e.source_ref,
  (SELECT group_concat(principal, ',' ORDER BY principal) FROM episode_audience a WHERE a.episode_id = e.id) AS audience
  FROM episode e ORDER BY e.id`).all();
const jobsOf = (hdb: Hdb) => hdb.db.prepare("SELECT source_id, status, skip_reason, episode_ids_json FROM knowledge_job ORDER BY id").all();

describe("episodes from new chats (K-03)", () => {
  it("an owner's 1:1 chat that goes quiet: the person's and the bot's line of each turn, then one queued job", () => {
    const { hdb, intake } = setup();
    expect(intake.noteTurn(turn("My accountant is Sam Okafor.", "Noted: Sam Okafor does your taxes."))).toBe(true);
    expect(intake.noteTurn(turn("He is based in Leeds.", "Got it."))).toBe(true);
    expect(episodesOf(hdb)).toEqual([
      expect.objectContaining({ principal: "owner", trust: "owner", scope: "personal:owner", audience: "owner", text: "My accountant is Sam Okafor." }),
      expect.objectContaining({ principal: "bot:bot-a", trust: "bot", scope: "personal:owner", audience: "owner" }),
      expect.objectContaining({ principal: "owner", trust: "owner", text: "He is based in Leeds." }),
      expect.objectContaining({ principal: "bot:bot-a", trust: "bot", text: "Got it." }),
    ]);
    // Not yet quiet.
    vi.advanceTimersByTime(QUIET_MS - 1);
    expect(jobsOf(hdb)).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(jobsOf(hdb)).toEqual([{ source_id: sourceOf("bot-a", "thread-1"), status: "queued", skip_reason: null, episode_ids_json: "[1,2,3,4]" }]);
  });

  it("a tailnet peer's turn is said by the peer, in the peer's scope, seen by the peer and the owner", () => {
    const { hdb, intake } = setup();
    intake.noteTurn(turn("Our deploy window is Tuesday mornings.", "Understood.", { senderId: "peer:key-1" }));
    expect(episodesOf(hdb)).toEqual([
      expect.objectContaining({ principal: "peer:key-1", trust: "peer", scope: "peer:key-1", audience: "owner,peer:key-1" }),
      expect.objectContaining({ principal: "bot:bot-a", trust: "bot", scope: "peer:key-1", audience: "owner,peer:key-1" }),
    ]);
  });

  it("learns nothing from another person of a shared workspace", () => {
    const { hdb, intake } = setup();
    expect(intake.noteTurn(turn("I like jazz.", "Nice.", { senderId: "person-2" }))).toBe(false);
    expect(speakerOf("")).toBeNull();
    expect(episodesOf(hdb)).toEqual([]);
  });

  it("an \"ok thanks\" batch is queued as skipped, with the reason, so no model call is spent", () => {
    const { hdb, intake } = setup();
    intake.noteTurn(turn("ok thanks", "You're welcome!"));
    intake.noteTurn(turn("👍", "Anything else?"));
    vi.advanceTimersByTime(QUIET_MS);
    expect(jobsOf(hdb)).toEqual([expect.objectContaining({ status: "skipped", skip_reason: "only acknowledgements" })]);
  });

  it("the salience gate's rules", () => {
    expect(isAcknowledgement("ok thanks")).toBe(true);
    expect(isAcknowledgement("Thank you so much!")).toBe(true);
    expect(isAcknowledgement("sure")).toBe(true);
    expect(isAcknowledgement("No, I moved to Berlin in May.")).toBe(false);
    expect(salienceSkip([{ trust: "bot", text: "My accountant is Sam." }])).toBe("no owner or peer lines");
    expect(salienceSkip([{ trust: "owner", text: "ok" }, { trust: "bot", text: "The owner lives in Leeds." }])).toBe("only acknowledgements");
    expect(salienceSkip([{ trust: "peer", text: "We ship on Fridays." }])).toBeNull();
  });

  it("a turn noted twice is kept once, and a later batch holds only the new episodes", () => {
    const { hdb, intake } = setup();
    const first = turn("I live in Leeds.", "Noted.");
    intake.noteTurn(first);
    intake.noteTurn(first);
    vi.advanceTimersByTime(QUIET_MS);
    intake.noteTurn(turn("I work at Acme.", "Noted."));
    vi.advanceTimersByTime(QUIET_MS);
    expect(jobsOf(hdb).map((row) => (row as { episode_ids_json: string }).episode_ids_json)).toEqual(["[1,2]", "[3,4]"]);
  });

  it("a lane that was waiting for its quiet spell when the server stopped is queued at the next start", () => {
    const first = setup();
    first.intake.noteTurn(turn("I live in Leeds.", "Noted."));
    // The server stops before the lane goes quiet.
    first.intake.stop();
    vi.advanceTimersByTime(QUIET_MS);
    expect(jobsOf(first.hdb)).toEqual([]);
    const next = setup(first.hdb);
    next.intake.queueBacklog();
    expect(jobsOf(first.hdb)).toEqual([expect.objectContaining({ status: "queued", episode_ids_json: "[1,2]" })]);
    next.intake.queueBacklog();
    expect(jobsOf(first.hdb)).toHaveLength(1);
  });
});

describe("episodes of a conversation in a project (memory eval fix M1)", () => {
  it("the owner's words in a project's conversation go to that project's scope, for the owner", () => {
    const { hdb, intake } = setup();
    intake.noteTurn({ ...turn("Tidepool uses Postgres.", "Noted."), project: "tidepool" });
    expect(episodesOf(hdb)).toEqual([
      expect.objectContaining({ principal: "owner", trust: "owner", scope: "project:tidepool", audience: "owner" }),
      expect.objectContaining({ principal: "bot:bot-a", trust: "bot", scope: "project:tidepool", audience: "owner" }),
    ]);
    expect(speakerOf(null, "tidepool")).toMatchObject({ scope: "project:tidepool", audience: ["owner"] });
    expect(speakerOf(null, null)).toMatchObject({ scope: "personal:owner" });
  });

  it("a peer's words stay in the peer's scope, in a project or not", () => {
    const { hdb, intake } = setup();
    intake.noteTurn({ ...turn("We ship on Fridays.", "Understood.", { senderId: "peer:key-1" }), project: "tidepool" });
    expect(episodesOf(hdb)).toEqual([
      expect.objectContaining({ scope: "peer:key-1", audience: "owner,peer:key-1" }),
      expect.objectContaining({ scope: "peer:key-1", audience: "owner,peer:key-1" }),
    ]);
  });

  it("a lane whose scope changes queues what it held in the old scope first, so no job mixes scopes", () => {
    const { hdb, intake } = setup();
    intake.noteTurn(turn("I live in Leeds.", "Noted."));
    intake.noteTurn({ ...turn("Tidepool uses Postgres.", "Noted."), project: "tidepool" });
    expect(jobsOf(hdb)).toEqual([expect.objectContaining({ status: "queued", episode_ids_json: "[1,2]" })]);
    vi.advanceTimersByTime(QUIET_MS);
    expect(jobsOf(hdb).map((row) => (row as { episode_ids_json: string }).episode_ids_json)).toEqual(["[1,2]", "[3,4]"]);
  });
});

describe("what is never saved, in a turn (memory eval fix M3)", () => {
  it("a code the owner states and the bot only repeats is masked in both lines", () => {
    const { hdb, intake } = setup();
    intake.noteTurn(turn("The building door code is 4471# for the movers today only, they change it tomorrow.", "Got it, 4471# just for today."));
    const texts = (episodesOf(hdb) as { text: string }[]).map((row) => row.text);
    expect(texts.join("\n")).not.toContain("4471");
    expect(texts[1]).toMatch(/^Got it, «redacted 5 chars» just for today\.$/);
  });
});
