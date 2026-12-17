// K-03: the knowledge job queue over a real hattera.db in a temporary data
// folder, on a test clock: one job per batch, a restart queues a job left
// running and it runs once, three attempts then failed, and the daily cap on
// paid tokens holds a job until the next local day. No model is called; the
// extractor is a script.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createKnowledgeJobs, KnowledgeCapWait, MAX_ATTEMPTS, nextLocalDay, type ExtractContext, type Extractor, type KnowledgeJobsDeps } from "./jobs.ts";
import { createKnowledgeStore } from "./store.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function open(): Hdb {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-knowledge-jobs-")), appVersion: "9.9.9" });
  opened.push(hdb);
  return hdb;
}

/** A test clock: 10:00 local on a fixed day. */
function clock() {
  let at = new Date(2026, 11, 15, 10, 0, 0).getTime();
  return { now: () => at, advance: (ms: number) => { at += ms; }, set: (value: number) => { at = value; } };
}

function episodes(hdb: Hdb, count: number): number[] {
  const store = createKnowledgeStore(hdb.db);
  return Array.from({ length: count }, (_, index) => store.addEpisode({
    kind: "message", kindData: { source: "chat:bot-a:thread-1" }, principal: "owner", trust: "owner", scope: "personal:owner",
    occurredAt: index + 1, text: `line ${index}`, audience: ["owner"],
  }, "system:test"));
}

const jobsOn = (hdb: Hdb, time: ReturnType<typeof clock>, extractor: Extractor | null, cap = 1_000, extra: Partial<KnowledgeJobsDeps> = {}) =>
  createKnowledgeJobs({ db: hdb.db, extractor, dailyTokenCap: () => cap, now: time.now, ...extra });

describe("the knowledge job queue (K-03)", () => {
  it("queues the same batch once, by its idempotency key, and moves the source's watermark past it", () => {
    const hdb = open();
    const jobs = jobsOn(hdb, clock(), null);
    const ids = episodes(hdb, 3);
    const first = jobs.queue({ sourceId: "chat:bot-a:thread-1", episodeIds: ids });
    const again = jobs.queue({ sourceId: "chat:bot-a:thread-1", episodeIds: ids });
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, job: { id: first.job.id } });
    expect(hdb.db.prepare("SELECT count(*) AS n FROM knowledge_job").get()).toEqual({ n: 1 });
    expect(first.job).toMatchObject({ kind: "extract", status: "queued", episodeIds: ids, attempts: 0 });
    expect(jobs.watermark("chat:bot-a:thread-1")).toBe(ids.at(-1));
    expect(jobs.watermark("chat:other")).toBe(0);
  });

  it("writes a gated batch as skipped, with its reason", () => {
    const hdb = open();
    const jobs = jobsOn(hdb, clock(), null);
    const { job } = jobs.queue({ sourceId: "chat:bot-a:thread-1", episodeIds: episodes(hdb, 1), skipReason: "only acknowledgements" });
    expect(job).toMatchObject({ status: "skipped", skipReason: "only acknowledgements" });
    expect(jobs.status().jobs).toMatchObject({ skipped: 1, queued: 0 });
  });

  it("without an extractor, jobs stay queued and the status says nothing extracts yet", async () => {
    const hdb = open();
    const jobs = jobsOn(hdb, clock(), null);
    jobs.queue({ sourceId: "chat:bot-a:thread-1", episodeIds: episodes(hdb, 1) });
    expect(await jobs.runNext()).toBeNull();
    expect(jobs.status()).toMatchObject({ jobs: { queued: 1 }, extracting: false });
  });

  it("a job left running by a stopped server is queued again at the next start and runs once", async () => {
    const hdb = open();
    const time = clock();
    let release: () => void = () => {};
    const hung = jobsOn(hdb, time, () => new Promise<void>((resolve) => { release = resolve; }));
    const { job } = hung.queue({ sourceId: "chat:bot-a:thread-1", episodeIds: episodes(hdb, 2) });
    void hung.runNext();
    expect(hung.get(job.id)?.status).toBe("running");
    // The server stops here: nothing settles the job.
    hung.stop();
    let runs = 0;
    const next = jobsOn(hdb, time, async () => { runs += 1; });
    next.start();
    expect(next.get(job.id)).toMatchObject({ status: "queued", attempts: 1 });
    expect(await next.runNext()).toMatchObject({ id: job.id, status: "done", attempts: 2 });
    expect(await next.runNext()).toBeNull();
    expect(runs).toBe(1);
    next.stop();
    release();
  });

  it("tries a failing job three times, waiting between attempts, then fails it with the reason", async () => {
    const hdb = open();
    const time = clock();
    const jobs = jobsOn(hdb, time, async () => { throw new Error("the model answered nothing"); });
    const { job } = jobs.queue({ sourceId: "chat:bot-a:thread-1", episodeIds: episodes(hdb, 1) });
    for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
      expect(await jobs.runNext()).toMatchObject({ status: "queued", attempts: attempt, failure: "the model answered nothing" });
      // Not due again until its wait is over.
      expect(await jobs.runNext()).toBeNull();
      time.advance(60 * 60_000);
    }
    expect(await jobs.runNext()).toMatchObject({ id: job.id, status: "failed", attempts: MAX_ATTEMPTS, failure: "the model answered nothing" });
  });

  it("books each call's tokens on the job, with the route decision", async () => {
    const hdb = open();
    const jobs = jobsOn(hdb, clock(), async (context) => {
      context.spent({ input: 100, output: 20, paid: false, routeDecisionId: "decision-1" });
    });
    const { job } = jobs.queue({ sourceId: "chat:bot-a:thread-1", episodeIds: episodes(hdb, 1) });
    expect(await jobs.runNext()).toMatchObject({ id: job.id, status: "done", inputTokens: 100, outputTokens: 20, paid: false, routeDecisionId: "decision-1" });
  });

  it("over the daily cap on paid tokens, a paid job waits for the next local day and runs then; a free one is never held", async () => {
    const hdb = open();
    const time = clock();
    const sent: number[] = [];
    // A paid model: admitted under the cap, then 150 tokens.
    const paid: Extractor = async (context: ExtractContext) => {
      context.admitPaid();
      sent.push(context.job.id);
      context.spent({ input: 120, output: 30, paid: true, routeDecisionId: `decision-${context.job.id}` });
    };
    const jobs = jobsOn(hdb, time, paid, 100);
    const [a, b] = episodes(hdb, 2);
    const first = jobs.queue({ sourceId: "chat:bot-a:thread-1", episodeIds: [a!] }).job;
    const second = jobs.queue({ sourceId: "chat:bot-a:thread-1", episodeIds: [b!] }).job;
    expect(await jobs.runNext()).toMatchObject({ id: first.id, status: "done", paid: true });
    // 150 paid tokens today, over the cap of 100: nothing is sent, the attempt does not count.
    expect(await jobs.runNext()).toMatchObject({ id: second.id, status: "queued", attempts: 0, notBefore: nextLocalDay(time.now()) });
    expect(sent).toEqual([first.id]);
    expect(jobs.status()).toMatchObject({ capReached: true, paidTokensToday: 150, dailyTokenCap: 100, waiting: 1, nextRunAt: nextLocalDay(time.now()), jobs: { queued: 1, done: 1 } });
    expect(await jobs.runNext()).toBeNull();
    // The next day it runs.
    time.set(nextLocalDay(time.now()) + 60_000);
    expect(jobs.status()).toMatchObject({ capReached: false, paidTokensToday: 0 });
    expect(await jobs.runNext()).toMatchObject({ id: second.id, status: "done", attempts: 1 });
    expect(sent).toEqual([first.id, second.id]);

    // A free model is not counted and not held, whatever was paid today.
    const free = jobsOn(hdb, time, async (context) => { context.spent({ input: 500, output: 500, paid: false, routeDecisionId: "free" }); }, 0);
    const [c] = episodes(hdb, 1);
    const third = free.queue({ sourceId: "chat:bot-a:thread-1", episodeIds: [c!] }).job;
    expect(await free.runNext()).toMatchObject({ id: third.id, status: "done" });
    expect(free.status()).toMatchObject({ paidTokensToday: 150, capReached: true });
  });

  it("KnowledgeCapWait from an extractor never counts as a failure", async () => {
    const hdb = open();
    const jobs = jobsOn(hdb, clock(), async () => { throw new KnowledgeCapWait(); });
    jobs.queue({ sourceId: "chat:bot-a:thread-1", episodeIds: episodes(hdb, 1) });
    expect(await jobs.runNext()).toMatchObject({ status: "queued", attempts: 0, failure: null });
  });
});
