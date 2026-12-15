// K-03: the knowledge job queue and its runner (hattera.db 0049).
//
// Knowledge work (extraction, K-05) is a background job, never part of a
// turn and never on the conversation's own engine (K-5; the model is the
// router's pick, K-04). The queue is restart-safe:
// - A batch is queued once: its idempotency key is the source, the episode
//   ids and the extractor version, unique in the table. Queueing a batch
//   also moves the source's watermark past it, in the same transaction.
// - One job runs at a time. A job found `running` when the runner starts
//   (the server stopped mid-job) is queued again and runs once more.
// - A job that throws is tried again later, three attempts in all, then
//   `failed` with the reason.
// - The daily cap (owner question 7 of the design, owner default 10 of the
//   slices): a free model's tokens are never capped; a paid model runs only
//   while today's paid tokens are under the cap. Over it, the job stays
//   `queued` until the next local day, its attempt not counted, and the
//   status says so.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import type { KnowledgeJobsStatus, KnowledgeJobStatus } from "../../shared/knowledge.ts";
import { inTransaction } from "../routing/transaction.ts";

/** The extractor a queued batch is for. A new version learns again from
 * episodes the old one already read only when a later slice says so. */
export const EXTRACTOR_VERSION = "extract-1";
export const MAX_ATTEMPTS = 3;
/** A failed attempt waits this long, times the attempts so far. */
export const RETRY_MS = 60_000;

export interface KnowledgeJob {
  id: number;
  kind: "extract";
  sourceId: string;
  episodeIds: number[];
  status: KnowledgeJobStatus;
  attempts: number;
  idempotencyKey: string;
  skipReason: string | null;
  failure: string | null;
  notBefore: number | null;
  inputTokens: number;
  outputTokens: number;
  paid: boolean;
  routeDecisionId: string | null;
  createdAt: number;
  finishedAt: number | null;
}

/** One model call's spend, as the job's extractor reports it. */
export interface JobSpend {
  input: number;
  output: number;
  /** The model was not free (a paid or unknown price). */
  paid: boolean;
  routeDecisionId: string;
  /** The engine reported no count: these are an estimate (counted all the
   * same, so the cap holds). */
  estimated?: boolean;
}

/** Thrown by `admitPaid` when today's paid tokens are spent: the job waits
 * for the next day, sending nothing. */
export class KnowledgeCapWait extends Error {
  constructor(message = "the daily knowledge token cap is spent") {
    super(message);
    this.name = "KnowledgeCapWait";
  }
}

export interface ExtractContext {
  job: KnowledgeJob;
  /** Call before a paid model call: throws KnowledgeCapWait over the cap. */
  admitPaid(): void;
  /** Book one call's tokens on the job, as soon as it is known. */
  spent(spend: JobSpend): void;
}

/** Does one job's work; throws to fail the attempt. */
export type Extractor = (context: ExtractContext) => Promise<void>;

export interface QueueBatch {
  sourceId: string;
  /** Oldest first; the last one becomes the source's watermark. */
  episodeIds: readonly number[];
  /** The salience gate's reason: the job is written `skipped`. */
  skipReason?: string;
}

export interface KnowledgeJobs {
  /** Queues a batch once (by its idempotency key) and moves the source's
   * watermark past it. `created` is false for a batch already queued. */
  queue(batch: QueueBatch): { job: KnowledgeJob; created: boolean };
  /** The last episode id already given to a job from `sourceId`, or 0. */
  watermark(sourceId: string): number;
  get(id: number): KnowledgeJob | null;
  /** Queue again any job a stopped server left running, then run due jobs
   * while an extractor is set. */
  start(): void;
  stop(): void;
  /** Run the next due job, if any; resolves with it as it ended. */
  runNext(): Promise<KnowledgeJob | null>;
  status(): KnowledgeJobsStatus;
  /** Resolves when no job is running. */
  idle(): Promise<void>;
}

export interface KnowledgeJobsDeps {
  db: DatabaseSync;
  /** Absent until extraction exists: jobs then stay queued. */
  extractor?: Extractor | null;
  dailyTokenCap: () => number;
  now?: () => number;
  /** Run due jobs on timers after start(); off in tests that step by hand. */
  schedule?: boolean;
  log?: (line: string) => void;
}

interface JobRow {
  id: number;
  kind: "extract";
  source_id: string;
  episode_ids_json: string;
  status: KnowledgeJobStatus;
  attempts: number;
  idempotency_key: string;
  skip_reason: string | null;
  failure: string | null;
  not_before: number | null;
  input_tokens: number;
  output_tokens: number;
  paid: number;
  route_decision_id: string | null;
  created_at: number;
  finished_at: number | null;
}

const toJob = (row: JobRow): KnowledgeJob => ({
  id: Number(row.id), kind: row.kind, sourceId: row.source_id, episodeIds: JSON.parse(row.episode_ids_json) as number[], status: row.status,
  attempts: Number(row.attempts), idempotencyKey: row.idempotency_key, skipReason: row.skip_reason, failure: row.failure,
  notBefore: row.not_before === null ? null : Number(row.not_before), inputTokens: Number(row.input_tokens), outputTokens: Number(row.output_tokens),
  paid: row.paid === 1, routeDecisionId: row.route_decision_id, createdAt: Number(row.created_at), finishedAt: row.finished_at === null ? null : Number(row.finished_at),
});

/** The local calendar day of `at`, as YYYY-MM-DD. */
export function localDay(at: number): string {
  const date = new Date(at);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** The start of the local day after `at`. */
export function nextLocalDay(at: number): number {
  const date = new Date(at);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1).getTime();
}

/** The idempotency key of a batch: same source, episodes and extractor, same key. */
export function batchKey(sourceId: string, episodeIds: readonly number[], extractorVersion = EXTRACTOR_VERSION): string {
  const digest = createHash("sha256").update(`${sourceId}\u0000${episodeIds.join(",")}\u0000${extractorVersion}`).digest("hex").slice(0, 32);
  return `extract:${digest}`;
}

const STATUSES: readonly KnowledgeJobStatus[] = ["queued", "running", "done", "skipped", "failed"];

export function createKnowledgeJobs(deps: KnowledgeJobsDeps): KnowledgeJobs {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});
  let started = false;
  let running: Promise<KnowledgeJob | null> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const get = (id: number) => {
    const row = db.prepare("SELECT * FROM knowledge_job WHERE id = ?").get(id) as JobRow | undefined;
    return row ? toJob(row) : null;
  };
  const paidToday = (at: number) => Number((db.prepare("SELECT coalesce(sum(input_tokens + output_tokens), 0) AS n FROM knowledge_job WHERE paid = 1 AND spend_day = ?")
    .get(localDay(at)) as { n: number }).n);

  function queue(batch: QueueBatch): { job: KnowledgeJob; created: boolean } {
    if (!batch.episodeIds.length) throw new Error("A knowledge job needs at least one episode.");
    const key = batchKey(batch.sourceId, batch.episodeIds);
    return inTransaction(db, () => {
      const found = db.prepare("SELECT id FROM knowledge_job WHERE idempotency_key = ?").get(key) as { id: number } | undefined;
      if (found) return { job: get(Number(found.id))!, created: false };
      const at = now();
      const skipped = batch.skipReason !== undefined;
      const id = Number(db.prepare(`INSERT INTO knowledge_job (kind, source_id, episode_ids_json, status, idempotency_key, skip_reason, created_at, updated_at, finished_at)
        VALUES ('extract', ?, ?, ?, ?, ?, ?, ?, ?)`).run(batch.sourceId, JSON.stringify(batch.episodeIds), skipped ? "skipped" : "queued", key,
        batch.skipReason ?? null, at, at, skipped ? at : null).lastInsertRowid);
      const last = Math.max(...batch.episodeIds);
      db.prepare(`INSERT INTO extraction_watermark (source_id, last_episode_id, extractor_version, updated_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (source_id) DO UPDATE SET last_episode_id = max(last_episode_id, excluded.last_episode_id),
        extractor_version = excluded.extractor_version, updated_at = excluded.updated_at`).run(batch.sourceId, last, EXTRACTOR_VERSION, at);
      return { job: get(id)!, created: true };
    });
  }

  function nextDue(at: number): KnowledgeJob | null {
    const row = db.prepare("SELECT * FROM knowledge_job WHERE status = 'queued' AND (not_before IS NULL OR not_before <= ?) ORDER BY id LIMIT 1").get(at) as JobRow | undefined;
    return row ? toJob(row) : null;
  }

  async function runOne(extractor: Extractor): Promise<KnowledgeJob | null> {
    const due = nextDue(now());
    if (!due) return null;
    const startedAt = now();
    db.prepare("UPDATE knowledge_job SET status = 'running', attempts = attempts + 1, started_at = ?, updated_at = ? WHERE id = ?").run(startedAt, startedAt, due.id);
    const job = get(due.id)!;
    const context: ExtractContext = {
      job,
      admitPaid() {
        const at = now();
        if (paidToday(at) >= deps.dailyTokenCap()) throw new KnowledgeCapWait();
      },
      spent(spend) {
        const at = now();
        if (spend.estimated) log(`knowledge: job ${job.id} booked an estimate of ${spend.input + spend.output} tokens; the engine reported none`);
        db.prepare(`UPDATE knowledge_job SET input_tokens = input_tokens + ?, output_tokens = output_tokens + ?, paid = max(paid, ?),
          spend_day = CASE WHEN ? = 1 THEN coalesce(spend_day, ?) ELSE spend_day END, route_decision_id = ?, updated_at = ? WHERE id = ?`)
          .run(Math.max(0, Math.round(spend.input)), Math.max(0, Math.round(spend.output)), spend.paid ? 1 : 0, spend.paid ? 1 : 0, localDay(at), spend.routeDecisionId, at, job.id);
      },
    };
    try {
      await extractor(context);
      const at = now();
      db.prepare("UPDATE knowledge_job SET status = 'done', failure = NULL, not_before = NULL, finished_at = ?, updated_at = ? WHERE id = ?").run(at, at, job.id);
    } catch (error) {
      const at = now();
      if (error instanceof KnowledgeCapWait) {
        // Nothing was sent: the attempt does not count.
        db.prepare("UPDATE knowledge_job SET status = 'queued', attempts = attempts - 1, not_before = ?, updated_at = ? WHERE id = ?").run(nextLocalDay(at), at, job.id);
      } else {
        const reason = error instanceof Error ? error.message : String(error);
        if (job.attempts >= MAX_ATTEMPTS) {
          db.prepare("UPDATE knowledge_job SET status = 'failed', failure = ?, not_before = NULL, finished_at = ?, updated_at = ? WHERE id = ?").run(reason, at, at, job.id);
          log(`knowledge: job ${job.id} failed after ${job.attempts} attempts: ${reason}`);
        } else {
          db.prepare("UPDATE knowledge_job SET status = 'queued', failure = ?, not_before = ?, updated_at = ? WHERE id = ?").run(reason, at + RETRY_MS * job.attempts, at, job.id);
        }
      }
    }
    return get(job.id);
  }

  function kick(): void {
    if (!started || !deps.schedule || !deps.extractor || running) return;
    if (timer) clearTimeout(timer);
    timer = null;
    const due = nextDue(now());
    if (due) {
      void runNext().finally(() => kick());
      return;
    }
    const next = db.prepare("SELECT min(not_before) AS at FROM knowledge_job WHERE status = 'queued'").get() as { at: number | null };
    if (next.at === null) return;
    timer = setTimeout(kick, Math.max(1_000, Number(next.at) - now()));
    timer.unref?.();
  }

  function runNext(): Promise<KnowledgeJob | null> {
    if (!deps.extractor) return Promise.resolve(null);
    if (running) return running;
    running = runOne(deps.extractor).catch((error: unknown) => {
      log(`knowledge: the job runner stopped on an error: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }).finally(() => { running = null; });
    return running;
  }

  return {
    queue(batch) {
      const queued = queue(batch);
      if (queued.created) kick();
      return queued;
    },
    watermark(sourceId) {
      const row = db.prepare("SELECT last_episode_id FROM extraction_watermark WHERE source_id = ?").get(sourceId) as { last_episode_id: number } | undefined;
      return row ? Number(row.last_episode_id) : 0;
    },
    get,
    start() {
      if (started) return;
      started = true;
      const at = now();
      const resumed = db.prepare("UPDATE knowledge_job SET status = 'queued', updated_at = ? WHERE status = 'running'").run(at).changes;
      if (resumed) log(`knowledge: ${resumed} job(s) left running by the last stop queued again`);
      kick();
    },
    stop() {
      started = false;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    runNext,
    status() {
      const at = now();
      const jobs = Object.fromEntries(STATUSES.map((status) => [status, 0])) as Record<KnowledgeJobStatus, number>;
      for (const row of db.prepare("SELECT status, count(*) AS n FROM knowledge_job GROUP BY status").all() as { status: KnowledgeJobStatus; n: number }[]) jobs[row.status] = Number(row.n);
      const cap = deps.dailyTokenCap();
      const paid = paidToday(at);
      const waiting = db.prepare("SELECT count(*) AS n, min(not_before) AS at FROM knowledge_job WHERE status = 'queued' AND not_before > ?").get(at) as { n: number; at: number | null };
      return {
        jobs,
        dailyTokenCap: cap,
        paidTokensToday: paid,
        capReached: paid >= cap,
        waiting: Number(waiting.n),
        nextRunAt: waiting.at === null ? null : Number(waiting.at),
        extracting: Boolean(deps.extractor),
      };
    },
    async idle() {
      while (running) await running;
    },
  };
}
