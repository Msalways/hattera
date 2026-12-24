// The sampled review of low-risk work (assurance-routing plan, section 7,
// L7; owner decision D6). Low risk buys no independent review (section 4.2),
// so a lead that marks risky work low would never be found out. A share of
// low-risk lasting results is reviewed anyway, as a control: findings there
// mean low risk is under-checked, and the routing report shows them apart
// from every other review.
//
// - The share is the owner's (pool_meta.low_risk_sample_rate, 0084): a
//   number from 0 (never) to 1 (every one), 1 in 10 by default.
// - The decision is taken once per run, in the transaction that settles it
//   (review-chain.ts startFor, P8), and kept on the run with the rate used:
//   a restart never draws again, and a later change of the rate never
//   changes a decision already taken.
// - It is deterministic: a stable hash of the run id against the rate. The
//   same run with the same rate is always sampled, or always not; no clock,
//   no random source.
// - A sampled review is an ordinary review chain on the normal-risk policy
//   (its rounds and diversity), marked `sampled`. It holds the lead's wake
//   and the integrate gate like any chain: a defect it finds is not shipped
//   knowingly.
import type { DatabaseSync } from "node:sqlite";

/** The rate a fresh install starts with: 1 in 10 (D6). */
export const DEFAULT_SAMPLE_RATE = 0.1;

/** A run id's place in [0, 1): FNV-1a (32 bit) of its characters, over
 * 2^32. Stable across processes and platforms. */
export function samplePoint(runId: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < runId.length; index += 1) {
    hash ^= runId.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash / 2 ** 32;
}

/** Whether the run is sampled at this rate: never at 0, always at 1. */
export function sampledAt(runId: string, rate: number): boolean {
  return samplePoint(runId) < rate;
}

/** Whether a value is a rate the owner may set: a share from 0 to 1. */
export function isSampleRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** The rate in force; the default on a database from before 0084. */
export function readSampleRate(db: DatabaseSync): number {
  const hasColumn = (db.prepare("SELECT 1 FROM pragma_table_info('pool_meta') WHERE name = 'low_risk_sample_rate'").get()) !== undefined;
  if (!hasColumn) return DEFAULT_SAMPLE_RATE;
  const row = db.prepare("SELECT low_risk_sample_rate AS rate FROM pool_meta WHERE id = 1").get() as { rate: number } | undefined;
  return row ? Number(row.rate) : DEFAULT_SAMPLE_RATE;
}

/** The owner sets the rate. Throws on a value that is not a share. */
export function writeSampleRate(db: DatabaseSync, rate: number): number {
  if (!isSampleRate(rate)) throw new Error("The low-risk sampling rate is a share from 0 (never) to 1 (every one).");
  db.prepare("UPDATE pool_meta SET low_risk_sample_rate = ? WHERE id = 1").run(rate);
  return readSampleRate(db);
}

/** A rate as a sentence reads it before a plural noun: "1 in 10", "all",
 * "none of the", or a percent ("12.5% of") when it is not one in a whole
 * number. */
export function rateText(rate: number): string {
  if (rate <= 0) return "none of the";
  if (rate >= 1) return "all";
  const every = 1 / rate;
  return Math.abs(every - Math.round(every)) < 1e-9 ? `1 in ${Math.round(every)}` : `${Number((rate * 100).toFixed(1))}% of`;
}
