// K-11 done check, end to end: a server booted with the routing spine,
// knowledge and the owner's switch (features.knowledgeMemory) on shows a
// bot's pinned core in its prompt inspector, with its size in tokens, in
// place of "About the user" and MEMORY.md. The fact is synthetic and written
// through the store before the server starts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openHdb } from "../hdb/open.ts";
import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { createKnowledgeStore } from "./store.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

let h: SpineHarness;

beforeAll(async () => {
  h = await startSpineHarness({
    prefix: "omb-knowledge-pinned-",
    instances: () => ({}),
    seededInstances: 1,
    features: { knowledge: true, knowledgeMemory: true },
    // Nothing here runs a model turn.
    enforcementChecks: [],
    prepare: (dir) => {
      const hdb = openHdb({ dataDir: dir, appVersion: "0.0.0-e2e" });
      try {
        const store = createKnowledgeStore(hdb.db);
        const owner = store.addEntity({ kind: "principal", name: "owner", scope: "personal:owner" }, "system:e2e");
        store.addFact({
          subjectEntityId: owner, predicate: "prefers", object: { literal: "short answers" }, statement: "The owner prefers short answers.",
          scope: "work_prefs:owner", audience: ["owner"], status: "active", confidence: 0.9, trust: "owner",
        }, [], "owner");
      } finally {
        hdb.close();
      }
    },
  });
}, 60_000);

afterAll(async () => {
  await h?.stop();
});

posixOnly("pinned core in the prompt inspector (K-11)", () => {
  it("shows the core and its tokens where About the user and MEMORY.md were", async () => {
    expect(h.query("SELECT number FROM migrations WHERE number = 54")).toEqual([{ number: 54 }]);
    const model = (await h.pool()).entries.find((entry: { instanceId: string }) => entry.instanceId === "gated").model;
    const bot = await h.createBot("Pinned friend", "gated", model);
    const preview = await h.api("GET", `/api/bots/${bot.id}/system-prompt`);
    expect(preview.status).toBe(200);
    const sections = preview.body.sections as { id: string; label: string; text: string }[];
    const pinned = sections.find((section) => section.id === "pinned-memory");
    expect(pinned?.label).toMatch(/^Pinned memory \(\d+ tokens\)$/);
    expect(pinned?.text).toMatch(/\[f1\] \d{4}-\d{2}-\d{2} work_prefs:owner: The owner prefers short answers\./);
    expect(sections.some((section) => section.id === "user-profile" || section.id === "memory")).toBe(false);
  }, 60_000);
});
