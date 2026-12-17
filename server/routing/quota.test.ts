// P1-12 acceptance tests: the quota ledger built from the allowance data the
// engines already report, limit errors, reservations and headroom. Each test
// opens hattera.db in its own temporary data folder.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import type { PlanProviderRow, PlanUsageReport, PlanWindow } from "../plan-usage.ts";
import { createAllowanceReader, createQuotaLedger, headroom, isQuotaFailure, type QuotaLedger } from "./quota.ts";
import { createRunStore, type RunStore } from "./runs.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = Date.parse("2026-12-07T10:00:00.000Z");

function setup(start = T0): { hdb: Hdb; ledger: QuotaLedger; runs: RunStore; clock: { now: number } } {
  const clock = { now: start };
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-quota-")), appVersion: "9.9.9", now: () => new Date(clock.now) });
  opened.push(hdb);
  return { hdb, ledger: createQuotaLedger(hdb, () => clock.now), runs: createRunStore(hdb, () => clock.now), clock };
}

// Neutral placeholders: routing code and its tests name no real engine.
const closed: PlanWindow = { available: false, remainingPercent: null, usedPercent: null, resetsAt: null };
const window = (usedPercent: number, resetsAt: number | null): PlanWindow => ({
  available: true, usedPercent, remainingPercent: 100 - usedPercent, resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(),
});
function row(account: string, fiveHour: PlanWindow, weekly: PlanWindow = closed): PlanProviderRow {
  return { id: account, name: account, driver: "driver-a", plan: null, ok: true, error: null, fiveHour, weekly, extra: [], models: [] };
}
const report = (at: number, ...providers: PlanProviderRow[]): PlanUsageReport => ({ fetchedAt: new Date(at).toISOString(), providers });

describe("quota ledger (P1-12)", () => {
  it("reads 85% used with a reset in 2 hours as low headroom for a worker", () => {
    const { hdb, ledger, clock } = setup();
    ledger.recordVendorRead(report(clock.now, row("account-a", window(85, clock.now + 2 * HOUR))));
    expect(headroom(hdb, "account-a", { now: clock.now })).toMatchObject({ status: "low", reason: "avoid_threshold", window: "five_hour", usedPercent: 85, resetsAt: clock.now + 2 * HOUR });
    // Under the threshold is ok.
    ledger.recordVendorRead(report(clock.now, row("account-b", window(40, clock.now + 2 * HOUR), window(10, clock.now + 48 * HOUR))));
    expect(headroom(hdb, "account-b", { now: clock.now })).toMatchObject({ status: "ok" });
    const observations = hdb.db.prepare("SELECT account, window, used_percent, resets_at, source FROM quota_observations ORDER BY id").all();
    expect(observations).toEqual([
      { account: "account-a", window: "five_hour", used_percent: 85, resets_at: clock.now + 2 * HOUR, source: "vendor_read" },
      { account: "account-b", window: "five_hour", used_percent: 40, resets_at: clock.now + 2 * HOUR, source: "vendor_read" },
      { account: "account-b", window: "weekly", used_percent: 10, resets_at: clock.now + 48 * HOUR, source: "vendor_read" },
    ]);
  });

  it("marks the account limited until the reported reset when a turn fails with a quota error", () => {
    const { hdb, ledger, clock } = setup();
    const failure = "You've hit your usage limit for this session. Try again at 7pm.";
    expect(isQuotaFailure(failure)).toBe(true);
    ledger.recordLimitError("account-a", { message: failure, resetsAt: clock.now + 3 * HOUR });
    expect(headroom(hdb, "account-a", { now: clock.now })).toMatchObject({ status: "limited", until: clock.now + 3 * HOUR, waitAdvised: false });
    clock.now += 3 * HOUR;
    expect(headroom(hdb, "account-a", { now: clock.now }).status).toBe("unknown");
  });

  it("never makes up a reset: a quota error without one leaves the account limited until unknown", () => {
    const { hdb, ledger, clock } = setup();
    ledger.recordLimitError("account-a", { message: "You're out of usage credits.", resetsAt: null });
    expect(headroom(hdb, "account-a", { now: clock.now })).toMatchObject({ status: "limited", until: null, waitAdvised: false });
    clock.now += 48 * HOUR;
    expect(headroom(hdb, "account-a", { now: clock.now })).toMatchObject({ status: "limited", until: null });
    const [observation] = hdb.db.prepare("SELECT window, used_percent, resets_at, source FROM quota_observations").all();
    expect(observation).toEqual({ window: "limit", used_percent: null, resets_at: null, source: "limit_error" });
  });

  it("lifts a limit with no known reset only on later evidence: a vendor read with room, or a run that succeeds", () => {
    const { hdb, ledger, runs, clock } = setup();
    ledger.recordLimitError("account-a", { message: "usage limit reached", resetsAt: null });
    // A read that still shows an exhausted window keeps it limited, now with that window's reset.
    clock.now += MINUTE;
    ledger.recordVendorRead(report(clock.now, row("account-a", window(100, clock.now + 4 * HOUR))));
    expect(headroom(hdb, "account-a", { now: clock.now })).toMatchObject({ status: "limited", until: clock.now + 4 * HOUR });
    clock.now += 4 * HOUR + MINUTE;
    ledger.recordVendorRead(report(clock.now, row("account-a", window(3, clock.now + 5 * HOUR))));
    expect(headroom(hdb, "account-a", { now: clock.now }).status).toBe("ok");

    ledger.recordLimitError("account-c", { message: "usage limit reached", resetsAt: null });
    clock.now += MINUTE;
    const run = runs.create({ kind: "delegation", requested: { instanceId: "account-c", model: "model-y" }, selectionSource: "lead", botId: "bot-1" });
    runs.transition(run.id, "running");
    runs.transition(run.id, "succeeded", { result: { ok: true } });
    expect(headroom(hdb, "account-c", { now: clock.now }).status).toBe("unknown");
  });

  it("advises waiting when the reset is within the wait threshold (15 minutes by default)", () => {
    const { hdb, ledger, clock } = setup();
    ledger.recordLimitError("account-a", { message: "usage limit reached", resetsAt: clock.now + 14 * MINUTE });
    expect(headroom(hdb, "account-a", { now: clock.now })).toMatchObject({ status: "limited", waitAdvised: true });
    ledger.recordLimitError("account-b", { message: "usage limit reached", resetsAt: clock.now + 16 * MINUTE });
    expect(headroom(hdb, "account-b", { now: clock.now })).toMatchObject({ status: "limited", waitAdvised: false });
  });

  it("reports unknown, not ok, for an account with no allowance support or a failed read", () => {
    const { hdb, ledger, clock } = setup();
    expect(headroom(hdb, "account-without-allowance", { now: clock.now })).toEqual({ status: "unknown", reason: "no_data", running: 0 });
    ledger.recordVendorRead(report(clock.now, { ...row("account-a", closed), ok: false, error: "Sign in again" }));
    expect(headroom(hdb, "account-a", { now: clock.now })).toMatchObject({ status: "unknown", reason: "no_data" });
    expect(hdb.db.prepare("SELECT count(*) AS n FROM quota_observations").get()).toEqual({ n: 0 });
    // A reading that has gone stale says nothing about now.
    ledger.recordVendorRead(report(clock.now, row("account-b", window(10, clock.now + 5 * HOUR))));
    clock.now += 31 * MINUTE;
    expect(headroom(hdb, "account-b", { now: clock.now })).toMatchObject({ status: "unknown", reason: "stale" });
  });

  it("reserves an account for each running run and releases it when the run ends in any terminal status", () => {
    const { hdb, ledger, runs, clock } = setup();
    const ends = ["succeeded", "failed", "cancelled", "interrupted"] as const;
    const started = ends.map((_, index) => {
      const run = runs.create({ kind: "delegation", requested: { instanceId: "account-a", model: "model-y" }, selectionSource: "lead", botId: `bot-${index}` });
      return runs.transition(run.id, "running");
    });
    expect(ledger.reservations("account-a").map((reservation) => reservation.runId)).toEqual(started.map((run) => run.id));
    expect(headroom(hdb, "account-a", { now: clock.now }).running).toBe(4);
    ends.forEach((status, index) => runs.transition(started[index].id, status));
    expect(ledger.reservations("account-a")).toEqual([]);
    expect(headroom(hdb, "account-a", { now: clock.now }).running).toBe(0);
    const released = hdb.db.prepare("SELECT end_status FROM quota_reservations ORDER BY run_id").all().map((reservation) => reservation.end_status);
    expect(released.sort()).toEqual([...ends].sort());
  });

  it("releases the reservation while a run waits for quota and takes it again when it resumes", () => {
    const { ledger, runs } = setup();
    const run = runs.transition(runs.create({ kind: "delegation", requested: { instanceId: "account-a", model: "model-y" }, selectionSource: "lead" }).id, "running");
    runs.transition(run.id, "waiting", { waitKind: "quota" });
    expect(ledger.reservations("account-a")).toEqual([]);
    runs.transition(run.id, "running");
    expect(ledger.reservations("account-a").map((reservation) => reservation.runId)).toEqual([run.id]);
  });

  it("keeps the last 20% of the lead's account window for the lead: workers are excluded at 82%, the lead is not", () => {
    const { hdb, ledger, clock } = setup();
    ledger.recordVendorRead(report(clock.now, row("lead-account", window(82, clock.now + HOUR))));
    expect(headroom(hdb, "lead-account", { purpose: "worker", leadAccounts: ["lead-account"], now: clock.now })).toMatchObject({ status: "reserved", reason: "lead_reserve", usedPercent: 82 });
    expect(headroom(hdb, "lead-account", { purpose: "lead", leadAccounts: ["lead-account"], now: clock.now }).status).not.toBe("reserved");
    // Below the reserve, a worker may use the lead's account.
    ledger.recordVendorRead(report(clock.now, row("lead-account", window(70, clock.now + HOUR))));
    expect(headroom(hdb, "lead-account", { purpose: "worker", leadAccounts: ["lead-account"], now: clock.now }).status).toBe("ok");
  });

  it("lets the owner edit the thresholds, and refuses values outside 0 to 100", () => {
    const { hdb, ledger, clock } = setup();
    expect(ledger.policy()).toEqual({ avoidAbovePercent: 80, waitWithinMinutes: 15, leadReservePercent: 20 });
    ledger.recordVendorRead(report(clock.now, row("account-a", window(85, clock.now + HOUR))));
    expect(ledger.setPolicy({ avoidAbovePercent: 90 })).toEqual({ avoidAbovePercent: 90, waitWithinMinutes: 15, leadReservePercent: 20 });
    expect(headroom(hdb, "account-a", { now: clock.now }).status).toBe("ok");
    expect(() => ledger.setPolicy({ avoidAbovePercent: 120 })).toThrow(/0 to 100/);
    expect(() => ledger.setPolicy({ waitWithinMinutes: -1 })).toThrow(/minutes/);
  });

  it("versions every edit of the thresholds, refuses a stale one, and keeps each version (P2-06)", () => {
    const { hdb, ledger, clock } = setup();
    expect(ledger.policyState()).toEqual({ policy: { avoidAbovePercent: 80, waitWithinMinutes: 15, leadReservePercent: 20 }, version: 1, updatedAt: null, updatedBy: null });
    clock.now += MINUTE;
    ledger.setPolicy({ avoidAbovePercent: 70, waitWithinMinutes: 30 }, { actor: "person", expectedVersion: 1 });
    expect(ledger.policyState()).toEqual({ policy: { avoidAbovePercent: 70, waitWithinMinutes: 30, leadReservePercent: 20 }, version: 2, updatedAt: clock.now, updatedBy: "person" });
    // An edit made against version 1 is refused and changes nothing.
    expect(() => ledger.setPolicy({ leadReservePercent: 10 }, { expectedVersion: 1 })).toThrow(expect.objectContaining({ name: "QuotaPolicyError", status: 409 }));
    // A value out of range is refused and changes nothing either.
    expect(() => ledger.setPolicy({ leadReservePercent: -1 })).toThrow(expect.objectContaining({ status: 400 }));
    expect(ledger.policyState().version).toBe(2);
    // A threshold left out keeps its value.
    expect(ledger.setPolicy({ leadReservePercent: undefined })).toEqual({ avoidAbovePercent: 70, waitWithinMinutes: 30, leadReservePercent: 20 });
    expect(hdb.db.prepare("SELECT version, avoid_above_percent, wait_within_minutes, set_at, set_by FROM quota_policy_versions ORDER BY version").all()).toEqual([
      { version: 1, avoid_above_percent: 80, wait_within_minutes: 15, set_at: null, set_by: null },
      { version: 2, avoid_above_percent: 70, wait_within_minutes: 30, set_at: clock.now, set_by: "person" },
      { version: 3, avoid_above_percent: 70, wait_within_minutes: 30, set_at: clock.now, set_by: null },
    ]);
    expect(() => hdb.db.prepare("UPDATE quota_policy_versions SET set_by = 'x'").run()).toThrow(/append-only/);
    expect(() => hdb.db.prepare("DELETE FROM quota_policy_versions").run()).toThrow(/append-only/);
  });

  it("applies new thresholds from the router's next check: 70% avoids a 75% account, 30 minutes waits for a reset in 25", () => {
    const { hdb, ledger, clock } = setup();
    ledger.recordVendorRead(report(clock.now, row("account-a", window(75, clock.now + HOUR))));
    ledger.recordLimitError("account-b", { message: "usage limit reached", resetsAt: clock.now + 25 * MINUTE });
    expect(headroom(hdb, "account-a", { now: clock.now }).status).toBe("ok");
    expect(headroom(hdb, "account-b", { now: clock.now })).toMatchObject({ status: "limited", waitAdvised: false });
    ledger.setPolicy({ avoidAbovePercent: 70, waitWithinMinutes: 30 });
    expect(headroom(hdb, "account-a", { now: clock.now })).toMatchObject({ status: "low", reason: "avoid_threshold" });
    expect(headroom(hdb, "account-b", { now: clock.now })).toMatchObject({ status: "limited", waitAdvised: true });
  });

  it("keeps observations append-only", () => {
    const { hdb, ledger, clock } = setup();
    ledger.recordVendorRead(report(clock.now, row("account-a", window(5, null))));
    expect(() => hdb.db.prepare("DELETE FROM quota_observations").run()).toThrow(/append-only/);
  });
});

describe("allowance reader (P1-12)", () => {
  it("reads on start and on schedule, coalesces overlapping asks, and never fails its caller", async () => {
    vi.useFakeTimers();
    try {
      const { ledger, clock } = setup();
      let reads = 0;
      let fail = false;
      const load = vi.fn(async () => {
        reads += 1;
        if (fail) throw new Error("vendor down");
        return report(clock.now, row("account-a", window(10 * reads, clock.now + HOUR)));
      });
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const reader = createAllowanceReader({ ledger, load, intervalMs: 10 * MINUTE, minGapMs: MINUTE, now: () => clock.now });
      reader.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(load).toHaveBeenCalledTimes(1);
      // Two asks right after a read wait for the minimum gap and share one read.
      await Promise.all([reader.readSoon(), reader.readSoon(), vi.advanceTimersByTimeAsync(MINUTE)]);
      expect(load).toHaveBeenCalledTimes(2);
      clock.now += 10 * MINUTE;
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(load).toHaveBeenCalledTimes(3);
      fail = true;
      clock.now += 10 * MINUTE;
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining("vendor down"));
      reader.stop();
      await vi.advanceTimersByTimeAsync(60 * MINUTE);
      expect(load).toHaveBeenCalledTimes(4);
      errors.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});
