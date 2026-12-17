// K-19: the owner's switch for the vector search add-on, the backfill, and
// the query vectors search uses (rnd/knowledge-slices.md K-19,
// rnd/finish-plan.md section 1.6). Off by default; search never depends on
// it (invariant K-11): every failure here leaves the keyword path as it was.
//
// On: refused, with the reason, while any component is not pinned (D1) or
// not downloaded; then one probe embed proves the runtime and names the
// model, the switch is recorded in embedding_state, the index opens (vec0
// when its downloaded library loads, else brute force with a notice) and a
// background backfill starts.
// Backfill: every proposed or active fact without a vector of the current
// model, oldest first, in small batches with a pause between them, so the
// server keeps serving. Progress is counted from fact_embedding, so a
// restart resumes where it stopped. New facts are picked up the same way
// (poke() after a write, and a slow sweep). Until a fact has its vector,
// keyword search covers it.
// Off: the backfill stops, every vector goes (fact_embedding rows, the vec0
// table and its file), the switch is recorded, and on request all three
// components are deleted.
import type { DatabaseSync } from "node:sqlite";

import { inTransaction } from "../routing/transaction.ts";
import type { EmbedMode } from "./embedder/protocol.ts";
import { normaliseName } from "./store.ts";
import type { QueryVector } from "./retrieve.ts";
import type { VectorIndex } from "./vector-index.ts";

/** Facts embedded per batch. */
export const BACKFILL_BATCH = 32;
/** Pause between batches, so the backfill never hogs the machine. */
export const BACKFILL_PAUSE_MS = 250;
/** How often facts written since are looked for while the add-on is on. */
export const SWEEP_MS = 60_000;
/** How long search waits for a query vector before going on without it. */
export const QUERY_TIMEOUT_MS = 1_500;
const NAME_CACHE_LIMIT = 5_000;

/** The embedder, as the service needs it (embedder/client.ts). */
export interface EmbeddingsEmbedder {
  embed(texts: readonly string[], mode: EmbedMode): Promise<Float32Array[]>;
  /** The model of the running child, after it answered once. */
  modelId(): string | null;
  status(): { state: string; reason?: string };
  reset(): void;
  stop(): void;
}

/** The downloaded components, as the switch needs them (components/download.ts). */
export interface EmbeddingsComponents {
  /** Why the add-on cannot be turned on yet: unpinned, unsupported or not downloaded. */
  blockers(): string[];
  /** Deletes all three; returns the kinds removed. */
  remove(actor: string): string[];
}

export interface EmbeddingsStatus {
  enabled: boolean;
  modelId: string | null;
  /** Facts search can see (proposed or active). */
  facts: number;
  /** Of those, how many have a vector of the current model. */
  embedded: number;
  backfilling: boolean;
  index: VectorIndex["kind"] | null;
  /** Why the index is not vec0, when it is not. */
  notice: string | null;
  embedder: { state: string; reason?: string };
  /** The last backfill problem, when it stopped on one. */
  error: string | null;
  /** Why turning it on is refused now, when it is. */
  blockers: string[];
}

export class EmbeddingsRefusal extends Error {
  readonly status: 409;
  constructor(message: string) {
    super(message);
    this.name = "EmbeddingsRefusal";
    this.status = 409;
  }
}

export interface Embeddings {
  status(): EmbeddingsStatus;
  turnOn(actor: string): Promise<EmbeddingsStatus>;
  turnOff(actor: string, options?: { deleteComponents?: boolean }): EmbeddingsStatus & { removed: string[] };
  /** The query's vector for retrieve(), or null (off, or the embedder did
   * not answer in time): search then runs on keywords alone. */
  queryVector(query: string, timeoutMs?: number): Promise<QueryVector | null>;
  /** K-19 resolution tier: vectors of entity names, by normalised name, or
   * null when the add-on is off or the embedder fails. */
  nameVectors(names: readonly string[]): Promise<ReadonlyMap<string, Float32Array> | null>;
  /** Facts were written: embed them soon. */
  poke(): void;
  /** Facts were deleted for privacy: forget their vectors in the index too. */
  forget(factIds: readonly number[]): void;
  /** Resumes after a restart when the add-on is on. */
  start(): void;
  /** Stops the backfill and the sweep (shutdown, tests). */
  close(): Promise<void>;
  /** Settles when the current backfill run ends (tests). */
  idle(): Promise<void>;
}

export interface EmbeddingsDeps {
  db: DatabaseSync;
  embedder: EmbeddingsEmbedder;
  components: EmbeddingsComponents;
  openIndex(modelId: string): VectorIndex;
  now?: () => number;
  batchSize?: number;
  pauseMs?: number;
  sweepMs?: number;
}

/** What a fact is embedded as (A1): its statement, its subject's aliases
 * and its scope's label. */
export function factText(row: { statement: string; aliases: string; scope: string }): string {
  return [row.statement, row.aliases.trim(), `(${row.scope.replace(/[:_]+/g, " ").trim()})`].filter(Boolean).join(" ");
}

/** Embeds every fact still without a vector of `modelId`, at once, with a
 * synchronous embedder: for fixtures (the canary suite's vector path, the
 * eval) where the fake embedder runs in process. The service's backfill is
 * the one the add-on uses. Returns how many were embedded. */
export function backfillWith(db: DatabaseSync, index: VectorIndex, modelId: string, embed: (texts: string[]) => Float32Array[], now: () => number = Date.now): number {
  const rows = pendingFacts(db, modelId, Number.MAX_SAFE_INTEGER);
  if (rows.length === 0) return 0;
  const vectors = embed(rows.map(factText));
  inTransaction(db, () => index.upsert(rows.map((row, at) => ({ factId: Number(row.id), scope: row.scope, vector: vectors[at]! })), modelId, now()));
  return rows.length;
}

/** As backfillWith, with an embedder that answers later (the eval's
 * "plus vectors" arm). */
export async function backfillAll(db: DatabaseSync, index: VectorIndex, modelId: string, embed: (texts: string[]) => Promise<Float32Array[]>, now: () => number = Date.now): Promise<number> {
  const rows = pendingFacts(db, modelId, Number.MAX_SAFE_INTEGER);
  if (rows.length === 0) return 0;
  const vectors = await embed(rows.map(factText));
  inTransaction(db, () => index.upsert(rows.map((row, at) => ({ factId: Number(row.id), scope: row.scope, vector: vectors[at]! })), modelId, now()));
  return rows.length;
}

/** Proposed and active facts without a vector of `model`, oldest first. */
function pendingFacts(db: DatabaseSync, model: string, limit: number) {
  return db.prepare(`
    SELECT s.id AS id, f.scope AS scope, s.statement AS statement, s.aliases AS aliases
    FROM fact_fts_source s JOIN fact f ON f.id = s.id
    WHERE NOT EXISTS (SELECT 1 FROM fact_embedding fe WHERE fe.fact_id = s.id AND fe.model_id = ?)
    ORDER BY s.id LIMIT ?`).all(model, limit) as { id: number; scope: string; statement: string; aliases: string }[];
}

const sleep = (ms: number) => new Promise<void>((done) => { const timer = setTimeout(done, ms); timer.unref?.(); });

export function createEmbeddings(deps: EmbeddingsDeps): Embeddings {
  const { db, embedder } = deps;
  const now = deps.now ?? Date.now;
  const batchSize = deps.batchSize ?? BACKFILL_BATCH;
  const pauseMs = deps.pauseMs ?? BACKFILL_PAUSE_MS;
  const sweepMs = deps.sweepMs ?? SWEEP_MS;

  let index: VectorIndex | null = null;
  let running: Promise<void> | null = null;
  let again = false;
  /** Bumped on every switch: a batch from before it is dropped. */
  let generation = 0;
  let lastError: string | null = null;
  let sweep: ReturnType<typeof setInterval> | null = null;
  const names = new Map<string, Float32Array>();

  const state = () => db.prepare("SELECT enabled, model_id FROM embedding_state WHERE id = 1").get() as { enabled: number; model_id: string | null };
  const enabledModel = (): string | null => {
    const row = state();
    return row.enabled === 1 ? row.model_id : null;
  };

  const counts = (model: string | null) => {
    const facts = Number((db.prepare("SELECT count(*) AS n FROM fact WHERE status IN ('proposed', 'active')").get() as { n: number }).n);
    const embedded = model === null ? 0 : Number((db.prepare(`SELECT count(*) AS n FROM fact f JOIN fact_embedding fe ON fe.fact_id = f.id
      WHERE f.status IN ('proposed', 'active') AND fe.model_id = ?`).get(model) as { n: number }).n);
    return { facts, embedded };
  };

  const pending = (model: string, limit: number) => pendingFacts(db, model, limit);

  async function backfill(): Promise<void> {
    const mine = generation;
    for (;;) {
      const model = enabledModel();
      if (model === null || mine !== generation || !index) return;
      const rows = pending(model, batchSize);
      if (rows.length === 0) {
        if (!again) return;
        again = false;
        continue;
      }
      let vectors: Float32Array[];
      try {
        vectors = await embedder.embed(rows.map(factText), "document");
      } catch (error) {
        const code = (error as { code?: string }).code;
        lastError = error instanceof Error ? error.message : String(error);
        // A crash restarts with backoff: try again later. Degraded or
        // unavailable: stop until the owner resets it by turning off and on.
        if (code === "crashed" || code === "backoff") {
          await sleep(Math.max(pauseMs, 1_000));
          continue;
        }
        return;
      }
      if (mine !== generation || enabledModel() !== model || !index) return;
      if (embedder.modelId() !== null && embedder.modelId() !== model) {
        lastError = `The embedder now answers with ${embedder.modelId()}, not ${model}; turn the add-on off and on to re-embed.`;
        return;
      }
      const current = index;
      inTransaction(db, () => current.upsert(rows.map((row, at) => ({ factId: Number(row.id), scope: row.scope, vector: vectors[at]! })), model, now()));
      lastError = null;
      await sleep(pauseMs);
    }
  }

  function poke(): void {
    if (enabledModel() === null || !index) return;
    if (running) {
      again = true;
      return;
    }
    again = false;
    running = backfill().finally(() => { running = null; });
  }

  function startSweep(): void {
    if (sweep) return;
    sweep = setInterval(poke, sweepMs);
    sweep.unref?.();
  }

  function stopSweep(): void {
    if (sweep) clearInterval(sweep);
    sweep = null;
  }

  function status(): EmbeddingsStatus {
    const model = enabledModel();
    return {
      enabled: model !== null, modelId: model, ...counts(model), backfilling: running !== null,
      index: model !== null && index ? index.kind : null, notice: model !== null && index ? index.notice : null,
      embedder: embedder.status(), error: lastError, blockers: model === null ? deps.components.blockers() : [],
    };
  }

  const timeout = <T>(promise: Promise<T>, ms: number) => Promise.race([promise, sleep(ms).then(() => null)]);

  return {
    status,

    async turnOn(actor) {
      if (enabledModel() !== null) return status();
      const blockers = deps.components.blockers();
      if (blockers.length) throw new EmbeddingsRefusal(`Vector search cannot be turned on yet: ${blockers.join("; ")}.`);
      embedder.reset();
      try {
        await embedder.embed(["hattera"], "query");
      } catch (error) {
        throw new EmbeddingsRefusal(`Vector search cannot be turned on: the embedder did not start (${error instanceof Error ? error.message : String(error)}).`);
      }
      const model = embedder.modelId();
      if (!model) throw new EmbeddingsRefusal("Vector search cannot be turned on: the embedder named no model.");
      generation += 1;
      lastError = null;
      names.clear();
      db.prepare("UPDATE embedding_state SET enabled = 1, model_id = ?, changed_at = ?, changed_by = ? WHERE id = 1").run(model, now(), actor);
      index = deps.openIndex(model);
      startSweep();
      poke();
      return status();
    },

    turnOff(actor, options = {}) {
      generation += 1;
      stopSweep();
      // The switch first: a stop between the two leaves it off, and start()
      // then removes what is left.
      const model = state().model_id;
      db.prepare("UPDATE embedding_state SET enabled = 0, model_id = NULL, changed_at = ?, changed_by = ? WHERE id = 1").run(now(), actor);
      // Opened even when it was not, so a vec0 file left by an earlier run
      // goes too. Not in a transaction: vec0's DETACH refuses one.
      (index ?? deps.openIndex(model ?? "none")).clear();
      index = null;
      names.clear();
      lastError = null;
      embedder.stop();
      const removed = options.deleteComponents ? deps.components.remove(actor) : [];
      return { ...status(), removed };
    },

    async queryVector(query, timeoutMs = QUERY_TIMEOUT_MS) {
      const model = enabledModel();
      const current = index;
      if (model === null || !current || !query.trim()) return null;
      try {
        const vectors = await timeout(embedder.embed([query], "query"), timeoutMs);
        if (!vectors?.[0] || embedder.modelId() !== model || index !== current) return null;
        return { index: current, vector: vectors[0], modelId: model };
      } catch {
        // Search goes on with keywords alone; the status shows the embedder's state.
        return null;
      }
    },

    async nameVectors(list) {
      const model = enabledModel();
      if (model === null) return null;
      const wanted = [...new Set(list.map(normaliseName).filter(Boolean))];
      const missing = wanted.filter((name) => !names.has(`${model}\u0000${name}`));
      try {
        const vectors = missing.length ? await embedder.embed(missing, "document") : [];
        if (embedder.modelId() !== null && embedder.modelId() !== model) return null;
        if (names.size + missing.length > NAME_CACHE_LIMIT) names.clear();
        missing.forEach((name, at) => names.set(`${model}\u0000${name}`, vectors[at]!));
      } catch {
        return null;
      }
      return new Map(wanted.flatMap((name) => {
        const vector = names.get(`${model}\u0000${name}`);
        return vector ? [[name, vector] as const] : [];
      }));
    },

    poke,

    forget(factIds) {
      if (index && factIds.length) index.remove(factIds);
    },

    start() {
      const model = enabledModel();
      if (model === null) {
        // Turned off, but stopped before its vectors were gone.
        if (db.prepare("SELECT 1 FROM fact_embedding LIMIT 1").get()) deps.openIndex("none").clear();
        return;
      }
      index ??= deps.openIndex(model);
      startSweep();
      poke();
    },

    async close() {
      generation += 1;
      stopSweep();
      await running;
    },

    idle: async () => {
      while (running) await running;
    },
  };
}
