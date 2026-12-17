// The quota ledger (P1-12, model-routing summary 6): what each account has
// left, from the allowance data the engines already report (plan-usage's
// loadPlanUsage) and from limit errors, plus one reservation per running run.
// The router reads it through `headroom`.
//
// An account is an engine instance id. Unknown stays unknown (invariant 6):
// no reading, a failed read or a stale one is `unknown`, never `ok`, and a
// limit error that names no reset leaves the account limited with no end
// time rather than an invented one. Such a limit lifts only on evidence: a
// later vendor read, or a run started there afterwards that succeeds
// (migration 0005's trigger).
//
// Reservations are kept by triggers on the runs table (migration 0005), so
// every path that ends a run releases its reservation.
import type { DatabaseSync } from "node:sqlite";

import { classifyError } from "../drivers/retry.ts";
import type { PlanProviderRow, PlanUsageReport, PlanWindow } from "../plan-usage.ts";
import type { Headroom as RouterHeadroom, QuotaHeadroom } from "./router.ts";
import { inTransaction } from "./transaction.ts";

/** The account-wide vendor windows the ledger keeps. Per-model slices are
 * not routed on in phase 1. */
export type VendorWindow = "five_hour" | "weekly";
/** The window a limit error is filed under: which vendor window ran out is
 * not known in general. */
export const LIMIT_WINDOW = "limit";
export type QuotaSource = "vendor_read" | "limit_error";

/** Owner-editable thresholds (phase-1-slices section 7, point 3). */
export interface QuotaPolicy {
  /** A worker run avoids an account above this share of its 5-hour window
   * (question 22). */
  avoidAbovePercent: number;
  /** A limited account whose reset is this close is worth waiting for
   * rather than falling back (question 21). */
  waitWithinMinutes: number;
  /** The last part of the lead's account window that only the lead may use
   * (question 17, reserve (d)). */
  leadReservePercent: number;
}

/** The thresholds in force, with the version every edit raises (migration
 * 0071) and who set them; null author and time for the version found at
 * migration. */
export interface QuotaPolicyState {
  policy: QuotaPolicy;
  version: number;
  updatedAt: number | null;
  updatedBy: string | null;
}

/** An edit the ledger refuses: 400 for a value out of range, 409 for an
 * edit made against an older version. */
export class QuotaPolicyError extends Error {
  readonly status: 400 | 409;
  constructor(status: 400 | 409, message: string) {
    super(message);
    this.name = "QuotaPolicyError";
    this.status = status;
  }
}

/** A vendor reading older than this says nothing about now: three missed
 * scheduled reads. */
export const READING_STALE_MS = 30 * 60_000;

export interface WindowReading {
  window: VendorWindow;
  usedPercent: number | null;
  resetsAt: number | null;
  observedAt: number;
}

/** What the router needs to know about one account. `running` counts the
 * runs holding a reservation on it, so parallel runs can be spread. */
export type Headroom =
  | { status: "ok"; running: number; windows: WindowReading[] }
  | { status: "low"; reason: "avoid_threshold"; window: VendorWindow; usedPercent: number; resetsAt: number | null; running: number }
  | { status: "reserved"; reason: "lead_reserve"; window: VendorWindow; usedPercent: number; resetsAt: number | null; running: number }
  | { status: "limited"; until: number | null; waitAdvised: boolean; source: QuotaSource; running: number }
  | { status: "unknown"; reason: "no_data" | "stale"; running: number };

export interface HeadroomOptions {
  /** Who would run on the account. Workers keep clear of the avoid
   * threshold and of the lead's reserve; the lead does not. Default worker. */
  purpose?: "worker" | "lead";
  /** The accounts the lead's selection (and backups) run on, whose last
   * share is kept for the lead. */
  leadAccounts?: readonly string[];
  now?: number;
}

export interface Reservation {
  runId: string;
  account: string;
  reservedAt: number;
}

export interface QuotaLedger {
  /** One allowance read for every account that reports one. Rows that
   * failed or report no window record nothing. */
  recordVendorRead(report: PlanUsageReport): void;
  /** A turn on `account` failed with a quota-class error. `resetsAt` only
   * when the engine reported one. */
  recordLimitError(account: string, failure: { message: string; resetsAt: number | null }): void;
  headroom(account: string, options?: HeadroomOptions): Headroom;
  /** When the ledger last learned anything (a read or a limit error);
   * null when it knows nothing yet. */
  lastObservedAt(): number | null;
  reservations(account: string): Reservation[];
  policy(): QuotaPolicy;
  policyState(): QuotaPolicyState;
  /** Applies the edit and records it as a new version. `expectedVersion`,
   * when given, must be the current version (else 409). Read live by
   * `headroom`, so the router uses it from its next call. */
  setPolicy(patch: Partial<QuotaPolicy>, options?: { actor?: string; expectedVersion?: number }): QuotaPolicy;
}

interface StateRow {
  window: string;
  used_percent: number | null;
  resets_at: number | null;
  source: QuotaSource;
  observed_at: number;
  limited: number;
  limited_until: number | null;
}

/** Whether a turn's failure text is a quota failure (retry.ts's classes). */
export function isQuotaFailure(message: string): boolean {
  return classifyError({ text: message }).reason === "quota";
}

export function readPolicy(db: DatabaseSync): QuotaPolicy {
  const row = db.prepare("SELECT avoid_above_percent, wait_within_minutes, lead_reserve_percent FROM quota_policy WHERE id = 1").get() as
    { avoid_above_percent: number; wait_within_minutes: number; lead_reserve_percent: number };
  return { avoidAbovePercent: row.avoid_above_percent, waitWithinMinutes: row.wait_within_minutes, leadReservePercent: row.lead_reserve_percent };
}

export function readPolicyState(db: DatabaseSync): QuotaPolicyState {
  const row = db.prepare("SELECT version, updated_at, updated_by FROM quota_policy WHERE id = 1").get() as
    { version: number | bigint; updated_at: number | bigint | null; updated_by: string | null };
  return { policy: readPolicy(db), version: Number(row.version), updatedAt: row.updated_at === null ? null : Number(row.updated_at), updatedBy: row.updated_by };
}

const liveReservations = (db: DatabaseSync, account: string): number =>
  Number((db.prepare("SELECT count(*) AS n FROM quota_reservations WHERE account = ? AND released_at IS NULL").get(account) as { n: number | bigint }).n);

/**
 * The router's headroom check for one account (an engine instance id).
 *
 * - `limited`: a limit is in force, until a known time or (null) until
 *   evidence lifts it; `waitAdvised` when the reset is within the owner's
 *   wait threshold.
 * - `reserved`: only for a worker on one of `leadAccounts`, when the 5-hour
 *   window is past the lead's reserve. Exclude the candidate.
 * - `low`: a worker on an account above the avoid threshold. Rank it last.
 * - `unknown`: no reading, or only a stale one. Never treated as `ok`.
 * - `ok`: otherwise, with the readings it was decided on.
 */
export function headroom(hdb: { db: DatabaseSync }, account: string, options: HeadroomOptions = {}): Headroom {
  const { db } = hdb;
  const now = options.now ?? Date.now();
  const purpose = options.purpose ?? "worker";
  const policy = readPolicy(db);
  const running = liveReservations(db, account);
  const rows = db.prepare("SELECT window, used_percent, resets_at, source, observed_at, limited, limited_until FROM quota_state WHERE account = ?").all(account) as unknown as StateRow[];

  const limits = rows.filter((row) => row.limited === 1 && (row.limited_until === null || Number(row.limited_until) > now));
  if (limits.length) {
    const open = limits.find((row) => row.limited_until === null);
    const deciding = open ?? limits.reduce((latest, row) => (Number(row.limited_until) > Number(latest.limited_until) ? row : latest));
    const until = open ? null : Number(deciding.limited_until);
    return { status: "limited", until, waitAdvised: until !== null && until - now <= policy.waitWithinMinutes * 60_000, source: deciding.source, running };
  }

  const vendor = rows.filter((row) => row.window !== LIMIT_WINDOW);
  if (!vendor.length) return { status: "unknown", reason: "no_data", running };
  const fresh = vendor.filter((row) => now - Number(row.observed_at) <= READING_STALE_MS);
  if (!fresh.length) return { status: "unknown", reason: "stale", running };
  const windows: WindowReading[] = fresh.map((row) => ({
    window: row.window as VendorWindow,
    usedPercent: row.used_percent,
    resetsAt: row.resets_at === null ? null : Number(row.resets_at),
    observedAt: Number(row.observed_at),
  }));

  const fiveHour = windows.find((reading) => reading.window === "five_hour");
  if (purpose === "worker" && fiveHour?.usedPercent != null) {
    const usedPercent = fiveHour.usedPercent;
    if (options.leadAccounts?.includes(account) && usedPercent > 100 - policy.leadReservePercent) {
      return { status: "reserved", reason: "lead_reserve", window: "five_hour", usedPercent, resetsAt: fiveHour.resetsAt, running };
    }
    if (usedPercent > policy.avoidAbovePercent) {
      return { status: "low", reason: "avoid_threshold", window: "five_hour", usedPercent, resetsAt: fiveHour.resetsAt, running };
    }
  }
  return { status: "ok", running, windows };
}

const VENDOR_WINDOWS: readonly [VendorWindow, (row: PlanProviderRow) => PlanWindow][] = [
  ["five_hour", (row) => row.fiveHour],
  ["weekly", (row) => row.weekly],
];

function epochOf(iso: string | null): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function createQuotaLedger(hdb: { db: DatabaseSync }, now: () => number = Date.now): QuotaLedger {
  const { db } = hdb;

  function observe(account: string, window: string, usedPercent: number | null, resetsAt: number | null, source: QuotaSource, at: number, detail: string | null, limited: boolean, limitedUntil: number | null): void {
    db.prepare("INSERT INTO quota_observations (account, window, used_percent, resets_at, source, detail, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(account, window, usedPercent, resetsAt, source, detail, at);
    db.prepare(`INSERT INTO quota_state (account, window, used_percent, resets_at, source, observed_at, limited, limited_until)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (account, window) DO UPDATE SET used_percent = excluded.used_percent, resets_at = excluded.resets_at,
        source = excluded.source, observed_at = excluded.observed_at, limited = excluded.limited, limited_until = excluded.limited_until`)
      .run(account, window, usedPercent, resetsAt, source, at, limited ? 1 : 0, limited ? limitedUntil : null);
  }

  return {
    recordVendorRead(report) {
      const at = epochOf(report.fetchedAt) ?? now();
      inTransaction(db, () => {
        for (const row of report.providers) {
          if (!row.ok) continue;
          let read = false;
          for (const [window, pick] of VENDOR_WINDOWS) {
            const reading = pick(row);
            if (!reading.available || reading.usedPercent === null) continue;
            const resetsAt = epochOf(reading.resetsAt);
            // Some vendors report past 100% (model-routing D2 edge cases).
            observe(row.id, window, reading.usedPercent, resetsAt, "vendor_read", at, null, reading.usedPercent >= 100, resetsAt);
            read = true;
          }
          // A newer vendor read answers a limit error that named no reset:
          // an exhausted window now carries the limit, with its own reset.
          if (read) {
            db.prepare("UPDATE quota_state SET limited = 0 WHERE account = ? AND window = ? AND limited = 1 AND limited_until IS NULL AND observed_at < ?")
              .run(row.id, LIMIT_WINDOW, at);
          }
        }
      });
    },
    recordLimitError(account, failure) {
      inTransaction(db, () => observe(account, LIMIT_WINDOW, null, failure.resetsAt, "limit_error", now(), failure.message.slice(0, 300), true, failure.resetsAt));
    },
    headroom: (account, options = {}) => headroom(hdb, account, { ...options, now: options.now ?? now() }),
    lastObservedAt() {
      const row = db.prepare("SELECT max(observed_at) AS at FROM quota_state").get() as { at: number | bigint | null };
      return row.at === null ? null : Number(row.at);
    },
    reservations(account) {
      return (db.prepare("SELECT run_id, account, reserved_at FROM quota_reservations WHERE account = ? AND released_at IS NULL ORDER BY rowid").all(account) as
        { run_id: string; account: string; reserved_at: number }[]).map((row) => ({ runId: row.run_id, account: row.account, reservedAt: Number(row.reserved_at) }));
    },
    policy: () => readPolicy(db),
    policyState: () => readPolicyState(db),
    setPolicy(patch, options = {}) {
      return inTransaction(db, () => {
        const current = readPolicyState(db);
        if (options.expectedVersion !== undefined && options.expectedVersion !== current.version) {
          throw new QuotaPolicyError(409, `The quota thresholds changed since you read them (now version ${current.version}). Reload them and try again.`);
        }
        const next = { ...current.policy, ...Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)) };
        for (const key of ["avoidAbovePercent", "leadReservePercent"] as const) {
          if (!Number.isFinite(next[key]) || next[key] < 0 || next[key] > 100) throw new QuotaPolicyError(400, `${key} is a percentage from 0 to 100.`);
        }
        if (!Number.isFinite(next.waitWithinMinutes) || next.waitWithinMinutes < 0) throw new QuotaPolicyError(400, "waitWithinMinutes is a number of minutes, 0 or more.");
        const at = now();
        const version = current.version + 1;
        const actor = options.actor ?? null;
        db.prepare("UPDATE quota_policy SET avoid_above_percent = ?, wait_within_minutes = ?, lead_reserve_percent = ?, updated_at = ?, updated_by = ?, version = ? WHERE id = 1")
          .run(next.avoidAbovePercent, next.waitWithinMinutes, next.leadReservePercent, at, actor, version);
        db.prepare("INSERT INTO quota_policy_versions (version, avoid_above_percent, wait_within_minutes, lead_reserve_percent, set_at, set_by) VALUES (?, ?, ?, ?, ?, ?)")
          .run(version, next.avoidAbovePercent, next.waitWithinMinutes, next.leadReservePercent, at, actor);
        return readPolicy(db);
      });
    },
  };
}

/**
 * The router's quota seam over this ledger. The router places worker runs
 * only (the lead runs on its own constant selection), so every account is
 * read for a worker, with the lead's accounts (its selection and backups)
 * read at call time:
 *
 * - `limited`: refused with reason `limit`, until the known reset or (null)
 *   until evidence lifts it. Waiting for a reset is the failure table's
 *   call (P1-16), not the router's.
 * - `reserved`: refused with reason `lead-reserve` until the window resets.
 * - `low`: `low`, so it ranks last.
 * - `ok`: the 5-hour window's share and reset (the weekly one without it).
 * - `unknown`: every number null.
 */
export function routerHeadroom(ledger: Pick<QuotaLedger, "headroom" | "lastObservedAt">, leadAccounts: () => readonly string[]): QuotaHeadroom {
  const none: RouterHeadroom = { usedPercent: null, resetsAt: null, low: false, refusal: null, observedAt: null };
  return {
    headroom(key) {
      const found = ledger.headroom(key.instanceId, { purpose: "worker", leadAccounts: leadAccounts() });
      switch (found.status) {
        case "limited":
          return { ...none, resetsAt: found.until, refusal: { reason: "limit", until: found.until } };
        case "reserved":
          return { ...none, usedPercent: found.usedPercent, resetsAt: found.resetsAt, refusal: { reason: "lead-reserve", until: found.resetsAt } };
        case "low":
          return { ...none, usedPercent: found.usedPercent, resetsAt: found.resetsAt, low: true };
        case "ok": {
          const reading = found.windows.find((window) => window.window === "five_hour") ?? found.windows.find((window) => window.window === "weekly");
          return reading ? { ...none, usedPercent: reading.usedPercent, resetsAt: reading.resetsAt, observedAt: reading.observedAt } : none;
        }
        case "unknown":
          return none;
      }
    },
    snapshotAt: () => ledger.lastObservedAt(),
  };
}

export interface AllowanceReader {
  /** Reads now, then every interval. */
  start(): void;
  stop(): void;
  /** A read as soon as the minimum gap allows; overlapping asks share it.
   * Called after a quota-class failure. Never rejects. */
  readSoon(): Promise<void>;
}

/** Calls the vendors' allowance endpoints on a schedule and after quota
 * failures, never per turn: the endpoints are rate limited. */
export function createAllowanceReader(options: {
  ledger: QuotaLedger;
  load: () => Promise<PlanUsageReport>;
  intervalMs?: number;
  minGapMs?: number;
  now?: () => number;
}): AllowanceReader {
  const { ledger, load } = options;
  const intervalMs = options.intervalMs ?? 10 * 60_000;
  const minGapMs = options.minGapMs ?? 60_000;
  const now = options.now ?? Date.now;
  let timer: ReturnType<typeof setInterval> | null = null;
  let pending: Promise<void> | null = null;
  let lastReadAt = Number.NEGATIVE_INFINITY;
  let stopped = false;

  async function readOnce(): Promise<void> {
    if (stopped) return;
    try {
      const report = await load();
      // A read that outlived stop() has no open ledger to write to.
      if (!stopped) ledger.recordVendorRead(report);
    } catch (error) {
      console.error(`[routing-spine] could not read account allowance: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      lastReadAt = now();
    }
  }

  function readSoon(): Promise<void> {
    if (pending) return pending;
    const wait = Math.max(0, lastReadAt + minGapMs - now());
    pending = new Promise<void>((resolve) => setTimeout(resolve, wait).unref?.())
      .then(readOnce)
      .finally(() => {
        pending = null;
      });
    return pending;
  }

  return {
    start() {
      stopped = false;
      void readSoon();
      timer = setInterval(() => void readSoon(), intervalMs);
      timer.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      timer = null;
    },
    readSoon,
  };
}
