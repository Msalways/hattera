// K-01 and K-02 done checks, end to end: a server booted with
// features.routingSpine and features.knowledge on opens hattera.db with the
// knowledge tables, and GET /api/knowledge/status returns zero counts per
// scope and status; after a bot's v1 memory files appear, the owner's
// re-import adds them as legacy episodes, counted per bot, and leaves the
// files as they were.
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

let h: SpineHarness;
let data = "";

beforeAll(async () => {
  h = await startSpineHarness({
    prefix: "omb-knowledge-status-",
    instances: () => ({}),
    seededInstances: 1,
    features: { knowledge: true },
    // Nothing here runs a model turn.
    enforcementChecks: [],
    prepare: (dir) => {
      data = dir;
    },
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

  it("re-imports a bot's v1 memory as legacy episodes counted per bot, reading the files only", async () => {
    const model = (await h.pool()).entries.find((entry: { instanceId: string }) => entry.instanceId === "gated").model;
    const bot = await h.createBot("Keeper", "gated", model);
    const dir = join(data, "workspaces", bot.id);
    mkdirSync(join(dir, "memory", "log"), { recursive: true });
    const files = {
      [join(dir, "MEMORY.md")]: "- 2026-10-01 · The owner's accountant is Sam Okafor\n- 2026-10-02 · ~~Lives in Leeds~~\n",
      [join(dir, "memory", "travel.md")]: "Prefers window seats.\n",
      [join(dir, "memory", "log", "2026-11-01.md")]: "- 09:00 · Booked the dentist\n",
    };
    for (const [file, text] of Object.entries(files)) writeFileSync(file, text);
    const before = Object.keys(files).map((file) => [statSync(file).mtimeMs, readFileSync(file, "utf8")]);

    const imported = await h.api("POST", "/api/knowledge/legacy-import");
    expect(imported.status).toBe(200);
    expect(imported.body.added[`legacy:${bot.id}`]).toBe(4);
    const status = await h.api("GET", "/api/knowledge/status");
    expect(status.body.scopes.find((entry: { scope: string }) => entry.scope === `legacy:${bot.id}`)).toMatchObject({ episodes: 4 });
    expect(Object.keys(files).map((file) => [statSync(file).mtimeMs, readFileSync(file, "utf8")])).toEqual(before);

    const again = await h.api("POST", "/api/knowledge/legacy-import");
    expect(again.body.added[`legacy:${bot.id}`]).toBeUndefined();
  }, 60_000);
});
