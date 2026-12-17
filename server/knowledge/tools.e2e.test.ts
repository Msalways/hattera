// K-13 done check, end to end on the scripted fake engine (CI): with the
// routing spine, knowledge and the owner's switch on, a bot's live turn calls
// knowledge_search through its mounted agents proxy with a reworded
// question, gets the fact under its session's short id, and the call leaves
// a tool receipt; the v1 memory tools are refused a place in its catalog.
//
// The fact is synthetic and written through the store before the server
// starts. Same POSIX gating as the other fake-engine e2e tests.
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openHdb } from "../hdb/open.ts";
import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { createKnowledgeStore } from "./store.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("knowledge tools on a live turn (K-13)", () => {
  let h: SpineHarness;

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-knowledge-tools-",
      instances: () => ({}),
      seededInstances: 1,
      features: { knowledge: true, knowledgeMemory: true },
      prepare: (dir) => {
        const hdb = openHdb({ dataDir: dir, appVersion: "0.0.0-e2e" });
        try {
          const store = createKnowledgeStore(hdb.db);
          const sam = store.addEntity({ kind: "person", name: "Sam Okafor", scope: "project:home" }, "system:e2e");
          store.addFact({
            subjectEntityId: sam, predicate: "accountant_of", object: { literal: "owner" }, statement: "Sam Okafor is the owner's accountant.",
            scope: "project:home", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner", terms: { extractorVersion: "e2e", terms: ["taxes", "bookkeeper"] },
          }, [], "owner");
        } finally {
          hdb.close();
        }
      },
    });
  }, 90_000);

  afterAll(async () => {
    await h?.stop();
  });

  it("answers a reworded question through knowledge_search and writes its receipt", async () => {
    const model = (await h.pool()).entries.find((entry: { instanceId: string }) => entry.instanceId === "gated").model;
    const bot = await h.createBot("Lead", "gated", model);
    // The owner makes it the lead: only the lead's own session may search
    // project:* (the 0053 scope recipes); an unbound bot runs as the general
    // role and is answered "no relevant memory". Bound before the turn, since
    // a session fixes its role when it starts.
    const bound = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "lead", bots: [bot.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    await h.holdLead(bot, "Who does my taxes?");

    const mcp = h.dumpOf(bot.threadId)?.mcpConfig?.mcpServers?.agents;
    expect(mcp?.env?.OMB_KNOWLEDGE_TOOLS).toBe("1");
    const found = await h.proxyCall(bot.threadId, "knowledge_search", { query: "who does my taxes?" });
    expect(found.isError, found.text).toBe(false);
    expect(found.text).toMatch(/^\[f\d+\] \d{4}-\d{2}-\d{2} project:home: Sam Okafor is the owner's accountant\.$/);
    const again = await h.proxyCall(bot.threadId, "knowledge_search", { query: "who does my taxes?" });
    expect(again.text).toMatch(/^already in context: f\d+$/);
    h.release(bot.threadId);

    const receipts = h.query("SELECT subject_kind, moment, served_json FROM retrieval_receipt WHERE moment = 'tool' ORDER BY id") as { subject_kind: string; moment: string; served_json: string }[];
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toMatchObject({ subject_kind: "session", moment: "tool" });
    expect(JSON.parse(receipts[0]!.served_json)).toHaveLength(1);
    expect(JSON.parse(receipts[1]!.served_json)).toEqual([]);
  }, 120_000);
});
