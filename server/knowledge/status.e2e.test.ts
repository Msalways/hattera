// K-01 done check, end to end: a server booted with features.routingSpine and
// features.knowledge on opens hattera.db with the knowledge tables, and
// GET /api/knowledge/status returns zero counts per scope and status.
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

let h: SpineHarness;

beforeAll(async () => {
  h = await startSpineHarness({
    prefix: "omb-knowledge-status-",
    instances: () => ({}),
    seededInstances: 1,
    features: { knowledge: true },
    // Nothing here runs a model turn.
    enforcementChecks: [],
  });
}, 60_000);

afterAll(async () => {
  await h?.stop();
});

posixOnly("knowledge status with both flags on (K-01)", () => {
  it("opens the knowledge tables and reports zero counts", async () => {
    expect(h.query("SELECT number FROM migrations WHERE number = 47")).toEqual([{ number: 47 }]);
    expect(h.query("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('episode', 'fact', 'fact_fts', 'knowledge_ledger')")).toEqual([{ n: 4 }]);
    const status = await h.api("GET", "/api/knowledge/status");
    expect(status.status).toBe(200);
    expect(status.body).toEqual({
      state: "on", scopes: [],
      totals: { episodes: 0, facts: { proposed: 0, active: 0, superseded: 0, retracted: 0, stale: 0, orphaned: 0 } },
      // K-03: the job queue, empty.
      queue: { jobs: { queued: 0, running: 0, done: 0, skipped: 0, failed: 0 }, dailyTokenCap: 200_000, paidTokensToday: 0, capReached: false,
        waiting: 0, nextRunAt: null, extracting: false },
    });
  }, 60_000);
});
