// K-11: the pinned core, frozen per session. Every test opens hattera.db in
// its own temporary data folder and writes synthetic facts through the store.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { TEAM_MEMORY_PROMPT, type PromptPart } from "../system-prompt.ts";
import { conversationRole, createPinnedMemory, pinnedBudget, serveFacts, withPinnedCore, type PinSession } from "./pinned.ts";
import { setBotMemoryAccess } from "./bot-access.ts";
import { createKnowledgeStore, type NewFact } from "./store.ts";
import { createKnowledgeTools } from "./tools.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 15);
const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function open() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-pinned-")), appVersion: "9.9.9", now: () => new Date(1_000) });
  opened.push(hdb);
  let clock = NOW;
  const store = createKnowledgeStore(hdb.db, { now: () => clock - DAY });
  const pinned = createPinnedMemory(hdb.db, { now: () => clock });
  const owner = store.addEntity({ kind: "principal", name: "owner", scope: "personal:owner" }, "system:test");
  const fact = (statement: string, extra: Partial<NewFact> = {}) => store.addFact({
    subjectEntityId: owner, predicate: "note", object: { literal: "x" }, statement, scope: "personal:owner", audience: ["owner"],
    status: "active", confidence: 0.9, trust: "owner", ...extra,
  }, [], "owner");
  return { hdb, store, pinned, fact, tick: (ms: number) => { clock += ms; } };
}

const LEAD: PinSession = { key: "bot-1/thread-1/engine-1", botId: "bot-1", fresh: false, role: "lead", audience: ["owner"] };

describe("pinned core (K-11)", () => {
  it("builds the core from the role's pinned scopes with session short ids", () => {
    const { hdb, pinned, fact } = open();
    const a = fact("The owner prefers short answers.", { scope: "work_prefs:owner", audience: ["owner"] });
    const b = fact("The owner's accountant is Sam Okafor.");
    fact("Harbor ships in March.", { scope: "project:harbor" });
    fact("The owner might move to Porto.", { status: "proposed" });

    const core = pinned.sessionCore(LEAD);
    // M9: a memory index of the pinned scopes' facts, which serves none of them in full.
    expect(core.text.startsWith("\n\nMemory index (frozen for this session;")).toBe(true);
    expect(core.text).toContain("The owner prefers short answers.");
    expect(core.text).toContain("The owner's accountant is Sam Okafor.");
    expect(core.text).not.toContain("Harbor");
    expect(core.text).not.toContain("Porto");
    expect(core.served).toBe(2);
    expect(core.cut).toBe(0);
    expect(JSON.parse((hdb.db.prepare("SELECT snapshot_json FROM knowledge_session WHERE id = ?").get(core.sessionId) as { snapshot_json: string }).snapshot_json).sort())
      .toEqual([a, b].sort());
    expect(hdb.db.prepare("SELECT count(*) AS n FROM session_served WHERE session_id = ?").get(core.sessionId)).toEqual({ n: 0 });
  });

  it("keeps the prefix bytes identical on every turn of a session while facts are written", () => {
    const { pinned, fact, store, tick } = open();
    const old = fact("The owner lives in Lisbon.");
    const first = pinned.sessionCore(LEAD);
    for (let turn = 0; turn < 5; turn += 1) {
      tick(60_000);
      fact(`The owner noted thing ${turn}.`);
      if (turn === 2) store.setStatus(old, "retracted", "owner");
      const again = pinned.sessionCore(LEAD);
      expect(again.text).toBe(first.text);
      expect(again.sessionId).toBe(first.sessionId);
    }
    const next = pinned.sessionCore({ ...LEAD, fresh: true });
    expect(next.sessionId).not.toBe(first.sessionId);
    expect(next.text).not.toContain("Lisbon");
    expect(next.text).toContain("The owner noted thing 4.");
  });

  it("reports a pinned change once it was sent, as one line, naming a health fact in full", () => {
    const { hdb, pinned, fact, store } = open();
    const old = fact("The owner lives in Lisbon.");
    const core = pinned.sessionCore(LEAD);
    expect(pinned.pendingChange(core.sessionId)).toBeNull();

    const allergy = fact("The owner is allergic to penicillin.", { sensitivity: "health" });
    fact("The owner likes jazz.");
    store.setStatus(old, "retracted", "owner");
    const change = pinned.pendingChange(core.sessionId)!;
    expect(change.line.split("\n")).toHaveLength(1);
    expect(change.line).toMatch(/^memory_changed: 3 pinned facts \(2 new, 1 retracted, ended or deleted\) since this session started; call knowledge_get pinned to see what is pinned now\./);
    expect(change.line).toContain("Health and safety, in full: [f1] 2026-12-14 personal:owner: The owner is allergic to penicillin.");
    expect(change.line).not.toContain("jazz");
    expect(change.named).toEqual([{ factId: allergy, shortId: 1 }]);

    pinned.announce(change);
    expect(pinned.pendingChange(core.sessionId)).toBeNull();
    expect(hdb.db.prepare("SELECT fact_id, moment, short_id FROM session_served WHERE session_id = ? AND moment = 'delta'").all(core.sessionId))
      .toEqual([{ fact_id: allergy, moment: "delta", short_id: 1 }]);
    expect(pinned.sessionCore(LEAD).text).toBe(core.text);
  });

  it("tells a replaced fact from a retracted one", () => {
    const { pinned, fact, store } = open();
    const home = fact("The owner lives in Lisbon.");
    const job = fact("The owner works at Harbor.");
    const core = pinned.sessionCore(LEAD);
    const moved = fact("The owner lives in Porto.");
    store.supersede(home, moved, "owner");
    store.setStatus(job, "retracted", "owner");
    const change = pinned.pendingChange(core.sessionId)!;
    expect(change.line).toMatch(/^memory_changed: 3 pinned facts \(1 new, 1 replaced by a newer fact, 1 retracted, ended or deleted\) since/);
    expect(change.line).not.toContain("no longer visible");
  });

  it("says a fact the bot can no longer read left its view, not that it is outdated or false", () => {
    const { hdb, pinned, fact } = open();
    for (const place of ["Lisbon", "Porto", "Faro", "Braga", "Evora"]) fact(`The owner has a friend in ${place}.`);
    fact("The owner prefers short answers.", { scope: "work_prefs:owner" });
    const core = pinned.sessionCore(LEAD);
    expect(core.served).toBe(6);

    // The owner narrows the bot's memory to work preferences mid-session.
    setBotMemoryAccess(hdb.db, { botId: "bot-1", role: "lead", grants: [{ audience: "owner", scope: "work_prefs:owner", mode: "pinned", sensitive: false }], actor: "owner", at: NOW });
    const change = pinned.pendingChange(core.sessionId)!;
    expect(change.line).toMatch(/^memory_changed: 5 pinned facts \(5 no longer visible to this bot\) since this session started;/);
    expect(change.line).not.toMatch(/no longer current|retracted|replaced/);
    expect(change.line).toContain("the owner changed what this bot's memory may read");
    expect(change.line).toContain("Do not treat them as outdated or false");
    expect(change.changed).toHaveLength(5);
  });

  it("owes the change to the next turn when the turn that carried it was never sent", () => {
    const { hdb, pinned, fact } = open();
    fact("The owner lives in Lisbon.");
    const core = pinned.sessionCore(LEAD);
    fact("The owner is allergic to penicillin.", { sensitivity: "health" });

    // The first turn computed the line but failed before it was sent.
    const failed = pinned.pendingChange(core.sessionId)!;
    expect(hdb.db.prepare("SELECT count(*) AS n FROM session_served WHERE moment = 'delta'").get()).toEqual({ n: 0 });
    // The next turn is owed the same line, with the same short id.
    const retried = pinned.pendingChange(core.sessionId)!;
    expect(retried).toEqual(failed);
    pinned.announce(retried);
    expect(pinned.pendingChange(core.sessionId)).toBeNull();
    // Announcing the same change again (two turns raced) changes nothing.
    pinned.announce(failed);
    expect(hdb.db.prepare("SELECT count(*) AS n FROM session_served WHERE moment = 'delta'").get()).toEqual({ n: 1 });
  });

  it("gives a peer's lead no pin by default, and with the owner's grant only work preferences shared with the peer", () => {
    const { hdb, pinned, fact } = open();
    fact("The owner's home address is 1 Canary Lane.", { audience: ["owner", "peer:p1"] });
    fact("The owner reviews pull requests in the morning.", { scope: "work_prefs:owner", audience: ["owner", "peer:p1"] });
    fact("The owner prefers tabs.", { scope: "work_prefs:owner", audience: ["owner"] });

    // 0078: a peer reads nothing of the owner's unless the owner grants it.
    const bare = pinned.sessionCore({ key: "bot-1/peer-thread/bare", botId: "bot-1", fresh: false, role: "lead", audience: ["peer:p1"] });
    expect(bare.text).toBe("");
    setBotMemoryAccess(hdb.db, { botId: "bot-1", role: "lead", grants: [
      { audience: "owner", scope: "personal:owner", mode: "pinned", sensitive: false },
      { audience: "peer", scope: "work_prefs:owner", mode: "pinned", sensitive: false },
    ], actor: "owner", at: NOW });
    for (const audience of [["peer:p1"], ["owner", "peer:p1"]]) {
      const core = pinned.sessionCore({ key: `bot-1/peer-thread/${audience.length}`, botId: "bot-1", fresh: false, role: "lead", audience });
      expect(core.text).not.toContain("Canary");
      expect(core.text).not.toContain("tabs");
      expect(core.text).toContain("The owner reviews pull requests in the morning.");
      expect(core.budget).toBe(150);
    }
  });

  it("pins only the owner's work preferences for a dev role, in a small index", () => {
    const { pinned, fact } = open();
    fact("The owner prefers short answers.", { scope: "work_prefs:owner" });
    fact("The owner lives in Lisbon.");
    const core = pinned.sessionCore({ key: "builder/thread/engine", botId: "builder", fresh: false, role: "builder", audience: ["owner"] });
    expect(core.text).toContain("The owner prefers short answers.");
    expect(core.text).not.toContain("Lisbon");
    expect(pinnedBudget("builder", ["owner"])).toBe(150);
    expect(pinnedBudget("builder", ["peer:p1"])).toBe(0);
  });

  it("lets a new coding bot in a project read a work preference such as 'use pnpm' with no grant (owner decision, 0078)", () => {
    const { hdb, pinned, fact, store } = open();
    fact("The owner wants pnpm used, never npm or yarn.", { scope: "work_prefs:owner" });
    fact("The owner lives in Lisbon.");
    const role = conversationRole(hdb.db, "coder", "tidepool", []);
    expect(role).toBe("worker");
    const session: PinSession = { key: "coder/thread-1/engine-1", botId: "coder", fresh: false, role, audience: ["owner"], project: "tidepool" };
    const core = pinned.sessionCore(session);
    expect(core.text).toContain("pnpm");
    expect(core.text).not.toContain("Lisbon");
    const found = createKnowledgeTools(hdb.db, store, { now: () => NOW }).search("coder", "thread-1", "which package manager, pnpm or npm?");
    expect(found.ok && "text" in found ? found.text : "").toContain("pnpm");
  });

  it("respects the budget and marks the cut", () => {
    const { pinned, fact } = open();
    for (let index = 0; index < 120; index += 1) fact(`The owner keeps note number ${index} about a long running household matter.`);
    const core = pinned.sessionCore(LEAD);
    expect(core.tokens).toBeLessThanOrEqual(500);
    expect(core.cut).toBeGreaterThan(0);
    expect(core.served + core.cut).toBe(120);
    expect(core.text).toContain(`[more] ${core.cut} more facts left out for the 500-token budget: knowledge_search finds them`);
  });

  it("shows the inspector the session's core, or a fresh one without storing it", () => {
    const { hdb, pinned, fact } = open();
    fact("The owner prefers short answers.", { scope: "work_prefs:owner" });
    const preview = pinned.peek(LEAD);
    expect(preview.text).toContain("The owner prefers short answers.");
    expect((hdb.db.prepare("SELECT count(*) AS n FROM knowledge_session").get() as { n: number }).n).toBe(0);
    const core = pinned.sessionCore(LEAD);
    expect(pinned.peek(LEAD)).toEqual(core);
  });

  it("starts a new session when the conversation's project changes, and knowledge_note and the core follow it (4.5)", () => {
    const { hdb, store, pinned, fact, tick } = open();
    fact("The owner prefers short answers.", { scope: "work_prefs:owner" });
    const tools = createKnowledgeTools(hdb.db, store, { now: () => NOW });
    const first = pinned.sessionCore(LEAD);
    expect(pinned.sessionCore(LEAD).sessionId).toBe(first.sessionId);
    // The thread comes to work in a project: a new epoch, as for a rebuild.
    tick(1_000);
    const inAlpha = pinned.sessionCore({ ...LEAD, project: "alpha" });
    expect(inAlpha.sessionId).toBe("bot-1/thread-1/engine-1#2");
    expect(pinned.sessionCore({ ...LEAD, project: "alpha" }).sessionId).toBe(inAlpha.sessionId);
    expect(pinned.peek({ ...LEAD, project: "alpha" })).toEqual(inAlpha);
    // A kept note goes to the project the session now works in.
    expect(tools.note("bot-1", "thread-1", "The release branch is cut on Fridays.", true)).toMatchObject({ ok: true });
    expect(hdb.db.prepare("SELECT scope, status FROM fact WHERE statement = 'The release branch is cut on Fridays.'").get()).toEqual({ scope: "project:alpha", status: "proposed" });
    // Another project, then none (several): a new epoch each time.
    tick(1_000);
    expect(pinned.sessionCore({ ...LEAD, project: "beta" }).sessionId).toBe("bot-1/thread-1/engine-1#3");
    expect(pinned.peek(LEAD).sessionId).toBe("");
    tick(1_000);
    expect(pinned.sessionCore(LEAD).sessionId).toBe("bot-1/thread-1/engine-1#4");
    expect(tools.note("bot-1", "thread-1", "The owner keeps a reading list.", true)).toMatchObject({ ok: true });
    expect(hdb.db.prepare("SELECT scope FROM fact WHERE statement = 'The owner keeps a reading list.'").get()).toEqual({ scope: "personal:owner" });
    expect(hdb.db.prepare("SELECT epoch, project FROM knowledge_session ORDER BY epoch").all()).toEqual([
      { epoch: 1, project: null }, { epoch: 2, project: "alpha" }, { epoch: 3, project: "beta" }, { epoch: 4, project: null },
    ]);
  });

  it("goes on with the conversation when only its project changes: fN names the same fact and conversation-only notes stay; a rebuild starts afresh", () => {
    const { hdb, store, pinned, tick } = open();
    const tools = createKnowledgeTools(hdb.db, store, { now: () => NOW });
    const text = (result: ReturnType<typeof tools.get>) => (result.ok ? result.text : `error: ${result.error}`);
    pinned.sessionCore(LEAD);
    expect(text(tools.note("bot-1", "thread-1", "The owner wants the summary in bullet points.", false))).toBe("noted as f1, for this conversation only");
    tick(1_000);
    expect(pinned.sessionCore({ ...LEAD, project: "alpha" }).sessionId).toBe("bot-1/thread-1/engine-1#2");
    expect(text(tools.get("bot-1", "thread-1", "f1"))).toContain("The owner wants the summary in bullet points.");
    expect(text(tools.search("bot-1", "thread-1", "summary bullet points"))).toMatch(/already in context: f1|\[f1\]/);
    expect(text(tools.note("bot-1", "thread-1", "The owner reads the summary on a phone.", false))).toBe("noted as f2, for this conversation only");
    // Another project: still the same conversation.
    tick(1_000);
    pinned.sessionCore({ ...LEAD, project: "beta" });
    expect(text(tools.get("bot-1", "thread-1", "f2"))).toContain("The owner reads the summary on a phone.");
    expect(text(tools.search("bot-1", "thread-1", "summary bullet points"))).not.toContain("no relevant memory");
    // A rebuild (rewind, compaction) is a new conversation context: nothing carried.
    tick(1_000);
    pinned.sessionCore({ ...LEAD, project: "beta", fresh: true });
    expect(text(tools.get("bot-1", "thread-1", "f1"))).toBe("not found: f1");
    expect(text(tools.search("bot-1", "thread-1", "summary bullet points"))).not.toContain("bullet points.");
    expect(hdb.db.prepare("SELECT epoch, carried_json FROM knowledge_session ORDER BY epoch").all()).toEqual([
      { epoch: 1, carried_json: "[]" }, { epoch: 2, carried_json: JSON.stringify(["bot-1/thread-1/engine-1#1"]) },
      { epoch: 3, carried_json: JSON.stringify(["bot-1/thread-1/engine-1#1", "bot-1/thread-1/engine-1#2"]) }, { epoch: 4, carried_json: "[]" },
    ]);
  });

  it("refuses to change a frozen core", () => {
    const { hdb, pinned, fact } = open();
    fact("The owner prefers short answers.");
    const core = pinned.sessionCore(LEAD);
    expect(() => hdb.db.prepare("UPDATE knowledge_session SET core_text = 'other' WHERE id = ?").run(core.sessionId)).toThrow(/frozen/);
    expect(() => hdb.db.prepare("UPDATE knowledge_session SET bot_id = 'other' WHERE id = ?").run(core.sessionId)).toThrow(/frozen/);
    serveFacts(hdb.db, core.sessionId, [fact("The owner reads before bed.")], "tool", NOW);
    expect(() => hdb.db.prepare("DELETE FROM session_served").run()).toThrow(/append-only/);
  });

  it("runs a bot's own conversation as the lead exactly when routing names it a lead bot, bound or by the Chief of Staff default", () => {
    const { hdb } = open();
    expect(conversationRole(hdb.db, "bot-1", undefined, [])).toBe("general");
    // The Chief of Staff, the lead while the owner has bound no lead: no
    // bot_roles row, and still the lead (live verification, 2026-12-20).
    expect(conversationRole(hdb.db, "bot-1", undefined, ["bot-1"])).toBe("lead");
    expect(conversationRole(hdb.db, "bot-1", "tidepool", ["bot-1"])).toBe("lead");
    // A lead row routing does not count (the owner bound other bots) is not.
    hdb.db.prepare("INSERT INTO bot_roles (role_id, bot_id, added_at) VALUES ('lead', 'bot-2', 1)").run();
    expect(conversationRole(hdb.db, "bot-2", undefined, ["bot-1"])).toBe("general");
  });

  it("runs a bot bound to a working role as that role, and a bot working in a project as a worker; the rest are personal", () => {
    const { hdb } = open();
    hdb.db.prepare("INSERT INTO bot_roles (role_id, bot_id, added_at) VALUES ('verifier', 'checker', 1), ('builder', 'checker', 1)").run();
    expect(conversationRole(hdb.db, "checker", undefined, [])).toBe("builder");
    expect(conversationRole(hdb.db, "checker", "tidepool", [])).toBe("builder");
    // A coding partner works in a project's folder: no personal memory there.
    expect(conversationRole(hdb.db, "dev", "tidepool", [])).toBe("worker");
    expect(conversationRole(hdb.db, "dev", null, [])).toBe("general");
  });
});

describe("withPinnedCore and the hidden v1 tools (K-13)", () => {
  it("stops naming session_search and propose_team_memory once their tools are hidden", () => {
    const core = { sessionId: "s#1", text: "", tokens: 0, budget: 0, served: 0, cut: 0 };
    const next = withPinnedCore([
      { id: "recall", label: "Recall", text: " Use session_search." },
      { id: "team-memory", label: "Team memory", text: "Team notes." },
      { id: "team-memory-rule", label: "Team memory changes", text: TEAM_MEMORY_PROMPT },
    ], core);
    expect(next).toEqual([{ id: "recall", label: "Recall", text: "" }, { id: "team-memory", label: "Team memory", text: "Team notes." }, { id: "team-memory-rule", label: "Team memory changes", text: "" }]);
  });
});

describe("withPinnedCore (K-11)", () => {
  const parts: PromptPart[] = [
    { id: "user-profile", label: "About the user", text: "\n\nAbout the user: likes tea\n" },
    { id: "files", label: "Files", text: " files" },
    { id: "memory", label: "Memory", text: " Your memory (MEMORY.md): ..." },
  ];

  it("leaves v1's parts untouched before the switch", () => {
    expect(withPinnedCore(parts, null)).toBe(parts);
  });

  it("puts the core where About the user was and drops MEMORY.md after it", () => {
    const next = withPinnedCore(parts, { sessionId: "s#1", text: "\n\nMemory index (...):\nowner [ent:1]: x\n", tokens: 3, budget: 500, served: 1, cut: 0 });
    expect(next).toEqual([
      { id: "pinned-memory", label: "Memory index (3 tokens)", text: "\n\nMemory index (...):\nowner [ent:1]: x\n" },
      { id: "files", label: "Files", text: " files" },
      { id: "memory", label: "Memory", text: "" },
    ]);
  });
});

describe("what the pinned core keeps first (memory eval fix M5)", () => {
  it("keeps old key facts (home, work, family, identity) ahead of newer everyday ones when the budget is short", () => {
    const { pinned, fact, tick } = open();
    // Weeks ago: who the owner is.
    const core = [
      fact("The owner lives in Antwerp, in Zurenborg.", { predicate: "lives_in", object: { literal: "Antwerp, in Zurenborg" } }),
      fact("The owner works at Brightloom as a product engineer.", { predicate: "works_at", object: { literal: "Brightloom" } }),
      fact("The owner's husband is Ravi.", { predicate: "partner_of", object: { literal: "Ravi" } }),
      fact("The owner wants to be called Noor.", { predicate: "preferred_name", object: { literal: "Noor" } }),
    ];
    tick(30 * DAY);
    // Since then: many small everyday facts, newer than every key fact.
    for (let index = 0; index < 60; index += 1) {
      fact(`The owner mentioned everyday detail number ${index} about coffee, books and errands this week.`, { predicate: "likes", object: { literal: `everyday detail number ${index} about coffee and books` } });
    }
    const session = pinned.sessionCore({ ...LEAD, key: "bot-1/thread-m5/engine-1" });
    expect(session.cut).toBeGreaterThan(0);
    for (const item of ["lives in Antwerp", "works at Brightloom", "partner of Ravi", "preferred name Noor"]) expect(session.text).toContain(item);
    // The everyday facts follow the key ones, in the room left.
    expect(session.text.indexOf("everyday detail number 0 about")).toBeGreaterThan(Math.max(...["Antwerp", "Brightloom", "Ravi", "Noor"].map((word) => session.text.indexOf(word))));
    expect(core).toHaveLength(4);
  });

  it("keeps a health fact first of all", () => {
    const { pinned, fact } = open();
    fact("The owner lives in Antwerp.", { predicate: "lives_in", object: { literal: "Antwerp" } });
    fact("The owner is allergic to penicillin.", { predicate: "allergic_to", object: { literal: "penicillin" }, sensitivity: "health" });
    const session = pinned.sessionCore({ ...LEAD, key: "bot-1/thread-m5h/engine-1" });
    expect(session.text).toMatch(/^owner \[ent:\d+\]: allergic to penicillin; lives in Antwerp$/m);
  });
});

describe("the memory index: one short line per topic, full facts on demand (memory eval fix M9)", () => {
  function people() {
    const { hdb, store, pinned, fact } = open();
    const owner = (hdb.db.prepare("SELECT id FROM entity WHERE canonical_name = 'owner'").get() as { id: number }).id;
    const ravi = store.addEntity({ kind: "person", name: "Ravi", scope: "personal:owner" }, "system:test");
    const antwerp = store.addEntity({ kind: "place", name: "Antwerp", scope: "personal:owner" }, "system:test");
    const about = (subject: number, predicate: string, object: { literal: string } | { entityId: number }, statement: string, extra: Partial<NewFact> = {}) =>
      store.addFact({ subjectEntityId: subject, predicate, object, statement, scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner", ...extra }, [], "owner");
    about(owner, "lives_in", { entityId: antwerp }, "The owner moved to Antwerp, to Zurenborg, finishing the move on 28 November 2026.");
    about(owner, "allergic_to", { literal: "penicillin" }, "The owner is allergic to penicillin, it is in their medical file.", { sensitivity: "health" });
    about(ravi, "partner_of", { entityId: owner }, "Ravi is the owner's husband; they met in Ghent in 2019.");
    about(ravi, "has_role", { literal: "architect" }, "Ravi works as an architect, and his office is a ten minute walk from the new flat.");
    fact("The owner keeps a long running note about the garden shed and the paint they chose.");
    return { hdb, store, pinned, owner, ravi };
  }

  it("lists each topic once with short items, most important first, without dates, scopes or whole statements", () => {
    const { pinned, owner, ravi } = people();
    const core = pinned.sessionCore(LEAD);
    expect(core.text.startsWith("\n\nMemory index (frozen for this session;")).toBe(true);
    const lines = core.text.trim().split("\n").slice(1);
    // The owner's line first: the health fact, then the key fact, then the note.
    expect(lines[0]).toBe(`owner [ent:${owner}]: allergic to penicillin; lives in Antwerp; The owner keeps a long running note about the garden...`);
    expect(lines[1]).toBe(`Ravi [ent:${ravi}]: partner of owner; has role architect`);
    expect(lines).toHaveLength(2);
    expect(core.text).not.toMatch(/\d{4}-\d{2}-\d{2}|personal:owner|ten minute walk|\[f\d+\]/);
    expect(core.served).toBe(5);
  });

  it("is a fraction of the full facts' size, and the same bytes for the same data", () => {
    const { hdb, pinned } = people();
    const core = pinned.sessionCore(LEAD);
    const full = createKnowledgeTools(hdb.db, createKnowledgeStore(hdb.db), { now: () => NOW }).get("bot-1", "thread-1", "pinned");
    expect(full.ok && core.tokens * 2 < full.text.length / 4).toBe(true);
    const other = pinned.sessionCore({ ...LEAD, key: "bot-2/thread-9/engine-1", botId: "bot-2" });
    expect(other.text).toBe(core.text);
  });

  it("leaves the full facts to the on-demand reads: search gives them in full, and a topic read gives its facts and links", () => {
    const { hdb, store, pinned, ravi } = people();
    pinned.sessionCore(LEAD);
    const tools = createKnowledgeTools(hdb.db, store, { now: () => NOW });
    const found = tools.search("bot-1", "thread-1", "Where is Ravi's office?");
    expect(found.ok && found.text).toContain("Ravi works as an architect, and his office is a ten minute walk from the new flat.");
    expect(found.ok && found.text).not.toContain("already in context");
    const topic = tools.get("bot-1", "thread-1", `ent:${ravi}`);
    expect(topic.ok && topic.text).toContain("Ravi is the owner's husband; they met in Ghent in 2019.");
    expect(topic.ok && topic.text).toMatch(/^links: owner ent:\d+$/m);
  });
});
