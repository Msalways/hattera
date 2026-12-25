// K-11 turn-level check, end to end on the scripted fake engine (CI): with
// the routing spine, knowledge and the owner's switch (features.
// knowledgeMemory) on, a 1:1 conversation's turns carry the same pinned
// prefix, and a pinned fact written between two turns reaches the session
// once, as a memory_changed line in front of the next message, never in the
// prefix (KS8).
//
// The seeded fact is synthetic and written through the store before the
// server starts; the mid-session fact is written through the store on a
// second connection, as the K-03 extraction writer would.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openHdb } from "../hdb/open.ts";
import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { createKnowledgeStore } from "./store.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("pinned prefix and memory_changed across 1:1 turns (K-11)", () => {
  let h: SpineHarness;
  let data = "";
  let ownerEntity = 0;

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-knowledge-pinned-turn-",
      instances: () => ({}),
      seededInstances: 1,
      features: { knowledge: true, knowledgeMemory: true },
      enforcementChecks: [],
      prepare: (dir) => {
        data = dir;
        const hdb = openHdb({ dataDir: dir, appVersion: "0.0.0-e2e" });
        try {
          const store = createKnowledgeStore(hdb.db);
          ownerEntity = store.addEntity({ kind: "principal", name: "owner", scope: "personal:owner" }, "system:e2e");
          store.addFact({
            subjectEntityId: ownerEntity, predicate: "prefers", object: { literal: "short answers" }, statement: "The owner prefers short answers.",
            scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner",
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

  const prompts = (threadId: string): string[] => {
    const file = join(h.gates, `${threadId}.prompts.jsonl`);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : [];
  };

  async function turn(bot: { id: string; threadId: string }, text: string, count: number) {
    const sent = await h.api("POST", `/api/bots/${bot.id}/messages`, { text, threadId: bot.threadId });
    expect(sent.status, JSON.stringify(sent.body)).toBe(202);
    await expect.poll(() => prompts(bot.threadId).length, { timeout: 30_000 }).toBe(count);
    await expect.poll(async () => Boolean((await h.botState(bot.id))?.busy), { timeout: 30_000 }).toBe(false);
  }

  it("sends the same pinned prefix on every turn and reports a change once, in front of the next message", async () => {
    const model = (await h.pool()).entries.find((entry: { instanceId: string }) => entry.instanceId === "gated").model;
    const bot = await h.createBot("Pinned turns", "gated", model);
    const task = await h.taskOf(bot.id, bot.threadId);
    if (task?.modelRouting === "pending") {
      const chosen = await h.api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: { instanceId: "gated", model } });
      expect(chosen.status, JSON.stringify(chosen.body)).toBe(200);
    }
    // By default a bot of the general role reads no sensitive fact; the owner
    // lets this one read them, so a health fact reaches it, named in full.
    const access = await h.api("GET", `/api/knowledge/bots/${bot.id}/access`);
    expect(access.status, JSON.stringify(access.body)).toBe(200);
    const grants = (access.body.grants as { audience: string; scope: string; sensitive: boolean }[]);
    expect(grants.filter((grant) => grant.sensitive)).toEqual([]);
    const allowed = await h.api("PUT", `/api/knowledge/bots/${bot.id}/access`, {
      grants: grants.map((grant) => grant.audience === "owner" && grant.scope === "personal:owner" ? { ...grant, sensitive: true } : grant),
    });
    expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
    // Every turn of the gated engine finishes as soon as it starts.
    writeFileSync(join(h.gates, `${bot.threadId}.gate`), "finish");

    await turn(bot, "Hello there.", 1);
    const first = h.dumpOf(bot.threadId) as { systemPrompt?: string } | undefined;
    expect(first?.systemPrompt).toContain("Memory index (frozen for this session;");
    expect(first?.systemPrompt).toMatch(/^owner \[ent:\d+\]: prefers short answers$/m);

    const db = new DatabaseSync(join(data, "hattera.db"), { timeout: 5_000 });
    try {
      createKnowledgeStore(db).addFact({
        subjectEntityId: ownerEntity, predicate: "allergic_to", object: { literal: "penicillin" }, statement: "The owner is allergic to penicillin.",
        scope: "personal:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner", sensitivity: "health",
      }, [], "owner");
    } finally {
      db.close();
    }

    await turn(bot, "What should I know?", 2);
    await turn(bot, "Anything else?", 3);
    const [one, two, three] = prompts(bot.threadId);
    const second = h.dumpOf(bot.threadId) as { systemPrompt?: string } | undefined;
    expect(second?.systemPrompt).toBe(first?.systemPrompt);
    expect(second?.systemPrompt).not.toContain("penicillin");
    expect(second?.systemPrompt).not.toContain("memory_changed");

    expect(one).not.toContain("memory_changed");
    expect(two!.split("memory_changed: ")).toHaveLength(2);
    expect(two).toContain("memory_changed: 1 pinned fact (1 new) since this session started");
    expect(two).toContain("The owner is allergic to penicillin.");
    expect(two!.indexOf("memory_changed")).toBeLessThan(two!.indexOf("What should I know?"));
    expect(three).not.toContain("memory_changed");
    // The memory index serves no fact (M9), so the health fact is the session's first.
    expect(h.query("SELECT moment, short_id FROM session_served WHERE moment = 'delta'")).toEqual([{ moment: "delta", short_id: 1 }]);
  }, 120_000);
});
