// K-03 and K-05 done checks, end to end on the fake engine (CI): with the
// routing spine and features.knowledge on, an owner's 1:1 chat that says "my
// accountant is Sam Okafor" and goes quiet leaves its lines as episodes, one
// knowledge job, and, once the job has run on the router's pick for the
// knowledge role, one fact in use, not yet reviewed, with its quoted span and its enrichment
// terms on GET /api/knowledge/status. The quiet spell is set to its minimum
// (one second); the fake engine's one-shot answer is scripted by marker
// (FAKE_CLAUDE_TEXT_ROUTES).
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir } from "../testing/cleanup.ts";
import { extractionAnswer } from "../testing/extraction-answer.ts";
import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

const ANSWER = extractionAnswer([{
  subject: { kind: "person", name: "Sam Okafor" }, predicate: "accountant_of", object: { kind: "principal", name: "owner" },
  statement: "Sam Okafor is the owner's accountant.", quote: { episode: 1, text: "My accountant is Sam Okafor" }, valid_from: null, confidence: 0.9,
  terms: ["taxes", "tax", "bookkeeper"],
}]);

posixOnly("episodes, a knowledge job and a fact in use from a quiet chat (K-03, K-05)", () => {
  let h: SpineHarness;
  let scratch: string;

  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), "omb-knowledge-routes-"));
    const routes = join(scratch, "routes.json");
    writeFileSync(routes, JSON.stringify({ "You extract durable facts": ANSWER }));
    h = await startSpineHarness({
      prefix: "omb-knowledge-episodes-",
      instances: () => ({}),
      seededInstances: 1,
      features: { knowledge: true },
      config: { memory: { captureQuietMs: 1_000 } },
      env: { FAKE_CLAUDE_TEXT_ROUTES: routes },
      enforcementChecks: [],
    });
  }, 90_000);

  afterAll(async () => {
    await h?.stop();
    if (scratch) await removeTempDir(scratch);
  });

  it("a finished 1:1 turn becomes two episodes, the quiet lane one job, and the job one fact, in use before its review", async () => {
    const model = (await h.pool()).entries.find((entry: any) => entry.instanceId === "gated").model;
    const bot = await h.createBot("Knowledge friend", "gated", model);
    const task = await h.taskOf(bot.id, bot.threadId);
    if (task?.modelRouting === "pending") {
      const pinned = await h.api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: { instanceId: "gated", model } });
      expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    }
    const sent = await h.api("POST", `/api/bots/${bot.id}/messages`, { text: "My accountant is Sam Okafor.", threadId: bot.threadId });
    expect(sent.status).toBe(202);
    h.release(bot.threadId);
    await expect.poll(async () => (await h.api("GET", "/api/knowledge/status")).body?.totals?.facts?.active, { timeout: 45_000 }).toBe(1);
    const status = (await h.api("GET", "/api/knowledge/status")).body;
    expect(status).toMatchObject({ state: "on", totals: { episodes: 2 }, queue: { extracting: true, jobs: { done: 1 } } });
    // An ordinary fact is used at once and reviewed later; only a sensitive one waits.
    expect(status.totals.facts).toMatchObject({ active: 1, proposed: 0 });
    expect(h.query("SELECT kind, status FROM memory_review")).toEqual([{ kind: "accept_fact", status: "open" }]);
    expect(h.query("SELECT principal, trust FROM episode ORDER BY id")).toEqual([{ principal: "owner", trust: "owner" }, { principal: `bot:${bot.id}`, trust: "bot" }]);
    expect(h.query("SELECT f.statement, s.quoted_span, t.terms FROM fact f JOIN fact_source s ON s.fact_id = f.id JOIN fact_terms t ON t.fact_id = f.id"))
      .toEqual([{ statement: "Sam Okafor is the owner's accountant.", quoted_span: "My accountant is Sam Okafor", terms: "taxes\ntax\nbookkeeper" }]);
    expect(h.query("SELECT d.role_id FROM knowledge_job j JOIN route_decisions d ON d.id = j.route_decision_id")).toEqual([{ role_id: "knowledge" }]);
  }, 120_000);
});
