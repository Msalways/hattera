// K-11: the pinned core, frozen per session. Every test opens hattera.db in
// its own temporary data folder and writes synthetic facts through the store.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { TEAM_MEMORY_PROMPT, type PromptPart } from "../system-prompt.ts";
import { conversationRole, createPinnedMemory, pinnedBudget, withPinnedCore, type PinSession } from "./pinned.ts";
import { createKnowledgeStore, type NewFact } from "./store.ts";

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
    expect(core.text.startsWith("\n\nPinned memory (frozen for this session;")).toBe(true);
    expect(core.text).toContain("] 2026-12-14 work_prefs:owner: The owner prefers short answers.");
    expect(core.text).toContain("personal:owner: The owner's accountant is Sam Okafor.");
    expect(core.text).not.toContain("Harbor");
    expect(core.text).not.toContain("Porto");
    expect(core.text).toMatch(/^\[f1\] /m);
    expect(core.text).toMatch(/^\[f2\] /m);
    expect(core.served).toBe(2);
    expect(core.cut).toBe(0);
    const served = hdb.db.prepare("SELECT fact_id, moment, short_id FROM session_served WHERE session_id = ? ORDER BY short_id").all(core.sessionId) as { fact_id: number }[];
    expect(served.map((row) => row.fact_id).sort()).toEqual([a, b].sort());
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
    expect(change.line).toMatch(/^memory_changed: 3 pinned facts \(2 new, 1 no longer current\) since this session started; call knowledge_get pinned to see them\./);
    expect(change.line).toContain("Health and safety, in full: [f2] 2026-12-14 personal:owner: The owner is allergic to penicillin.");
    expect(change.line).not.toContain("jazz");
    expect(change.named).toEqual([{ factId: allergy, shortId: 2 }]);

    pinned.announce(change);
    expect(pinned.pendingChange(core.sessionId)).toBeNull();
    expect(hdb.db.prepare("SELECT fact_id, moment, short_id FROM session_served WHERE session_id = ? AND moment = 'delta'").all(core.sessionId))
      .toEqual([{ fact_id: allergy, moment: "delta", short_id: 2 }]);
    expect(pinned.sessionCore(LEAD).text).toBe(core.text);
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

  it("gives a peer's lead no personal pin, only work preferences shared with the peer", () => {
    const { pinned, fact } = open();
    fact("The owner's home address is 1 Canary Lane.", { audience: ["owner", "peer:p1"] });
    fact("The owner reviews pull requests in the morning.", { scope: "work_prefs:owner", audience: ["owner", "peer:p1"] });
    fact("The owner prefers tabs.", { scope: "work_prefs:owner", audience: ["owner"] });

    for (const audience of [["peer:p1"], ["owner", "peer:p1"]]) {
      const core = pinned.sessionCore({ key: `bot-1/peer-thread/${audience.length}`, botId: "bot-1", fresh: false, role: "lead", audience });
      expect(core.text).not.toContain("Canary");
      expect(core.text).not.toContain("tabs");
      expect(core.text).toContain("The owner reviews pull requests in the morning.");
      expect(core.budget).toBe(300);
    }
  });

  it("pins nothing for a dev role", () => {
    const { pinned, fact } = open();
    fact("The owner prefers short answers.", { scope: "work_prefs:owner" });
    const core = pinned.sessionCore({ key: "builder/thread/engine", botId: "builder", fresh: false, role: "builder", audience: ["owner"] });
    expect(core).toMatchObject({ text: "", tokens: 0, budget: 0, served: 0 });
    expect(pinnedBudget("builder", ["owner"])).toBe(0);
  });

  it("respects the budget and marks the cut", () => {
    const { pinned, fact } = open();
    for (let index = 0; index < 120; index += 1) fact(`The owner keeps note number ${index} about a long running household matter.`);
    const core = pinned.sessionCore(LEAD);
    expect(core.tokens).toBeLessThanOrEqual(1_200);
    expect(core.cut).toBeGreaterThan(0);
    expect(core.served + core.cut).toBe(120);
    expect(core.text).toContain(`[more] ${core.cut} more pinned facts left out for the 1200-token budget: knowledge_search finds them`);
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

  it("refuses to change a frozen core", () => {
    const { hdb, pinned, fact } = open();
    fact("The owner prefers short answers.");
    const core = pinned.sessionCore(LEAD);
    expect(() => hdb.db.prepare("UPDATE knowledge_session SET core_text = 'other' WHERE id = ?").run(core.sessionId)).toThrow(/frozen/);
    expect(() => hdb.db.prepare("DELETE FROM session_served").run()).toThrow(/append-only/);
  });

  it("runs a bot's own conversation as the lead only when it holds the lead role", () => {
    const { hdb } = open();
    expect(conversationRole(hdb.db, "bot-1")).toBe("general");
    hdb.db.prepare("INSERT INTO bot_roles (role_id, bot_id, added_at) VALUES ('lead', 'bot-1', 1)").run();
    expect(conversationRole(hdb.db, "bot-1")).toBe("lead");
  });
});

describe("withPinnedCore and the hidden v1 tools (K-13)", () => {
  it("stops naming session_search and propose_team_memory once their tools are hidden", () => {
    const core = { sessionId: "s#1", text: "", tokens: 0, budget: 0, served: 0, cut: 0 };
    const next = withPinnedCore([
      { id: "recall", label: "Recall", text: " Use session_search." },
      { id: "team-memory", label: "Team memory", text: `Team notes.${TEAM_MEMORY_PROMPT}` },
    ], core);
    expect(next).toEqual([{ id: "recall", label: "Recall", text: "" }, { id: "team-memory", label: "Team memory", text: "Team notes." }]);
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
    const next = withPinnedCore(parts, { sessionId: "s#1", text: "\n\nPinned memory (...):\n[f1] x\n", tokens: 3, budget: 1_200, served: 1, cut: 0 });
    expect(next).toEqual([
      { id: "pinned-memory", label: "Pinned memory (3 tokens)", text: "\n\nPinned memory (...):\n[f1] x\n" },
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
      fact("The owner lives in Antwerp, in Zurenborg.", { predicate: "lives_in" }),
      fact("The owner works at Brightloom as a product engineer.", { predicate: "works_at" }),
      fact("The owner's husband is Ravi.", { predicate: "partner_of" }),
      fact("The owner wants to be called Noor.", { predicate: "preferred_name" }),
    ];
    tick(30 * DAY);
    // Since then: many small everyday facts, newer than every key fact.
    for (let index = 0; index < 60; index += 1) fact(`The owner mentioned everyday detail number ${index} about coffee, books and errands this week.`, { predicate: "likes" });
    const session = pinned.sessionCore({ ...LEAD, key: "bot-1/thread-m5/engine-1" });
    expect(session.cut).toBeGreaterThan(0);
    for (const statement of ["lives in Antwerp", "works at Brightloom", "husband is Ravi", "called Noor"]) expect(session.text).toContain(statement);
    // The everyday facts follow the key ones, in the room left.
    expect(session.text.indexOf("everyday detail number 0 about")).toBeGreaterThan(Math.max(...["Antwerp", "Brightloom", "Ravi", "Noor"].map((word) => session.text.indexOf(word))));
    expect(core).toHaveLength(4);
  });

  it("keeps a health fact first of all", () => {
    const { pinned, fact } = open();
    fact("The owner lives in Antwerp.", { predicate: "lives_in" });
    fact("The owner is allergic to penicillin.", { predicate: "allergic_to", sensitivity: "health" });
    const session = pinned.sessionCore({ ...LEAD, key: "bot-1/thread-m5h/engine-1" });
    expect(session.text).toMatch(/^\[f1\] .*allergic to penicillin/m);
  });
});
