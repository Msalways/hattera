// The routing report's phase 2 part (P2-25): did runs survive restarts, and
// did builders stay out of each other's way. Read from hattera.db only: the
// runs and their transitions, run_processes (P2-09), timers (P2-10), the
// outbox (P2-11), the cancel cascade's notices (P2-13), workspaces and their
// lease events (P2-18), and run_checks evidence (P2-22). report.ts calls it;
// GET /api/routing/report and scripts/measure-routing.ts show it.
//
// A hattera.db from before a phase 2 migration lacks its table: the report
// names the table as missing and counts nothing from it, never guesses.
import type { DatabaseSync } from "node:sqlite";

import { REPORT_DURABILITY_GAPS, type ReportChecks, type ReportDurability, type ReportDurations, type ReportWindow } from "../../shared/routing.ts";
import { PARENT_CANCELLED, type CancelledWake } from "./cancel.ts";
import { isRerun, type InterruptedWake } from "./reconcile.ts";
import type { Run } from "./runs.ts";

/** A timer that fires more than this after it was due is late: the
 * scheduler wakes within a second of a due time, so a minute means the
 * process was not running (a restart) or the machine slept. */
export const TIMER_LATE_AFTER_MS = 60_000;

/** The phase 2 tables the figures read, by the migration that made them. */
const PHASE_2_TABLES = ["run_processes", "timers", "outbox", "workspaces", "workspace_lease_events", "evidence"] as const;
type Phase2Table = (typeof PHASE_2_TABLES)[number];

export interface DurabilityRecords {
  missingTables: Phase2Table[];
  /** Transitions into `interrupted` or `cancelled`. */
  endings: Array<{ runId: string; to: "interrupted" | "cancelled"; reason: string | null; at: number }>;
  processes: Array<{ state: string; endedAt: number | null }>;
  timers: Array<{ kind: string; dueAt: number; firedAt: number | null; createdAt: number; rerun: boolean }>;
  outbox: Array<{ kind: string; createdAt: number; deliveredAt: number | null; attempts: number; payload: unknown }>;
  leaseEvents: Array<{ id: number; workspaceId: string; event: string; holder: string; at: number }>;
  workspaces: Array<{ branch: string | null; state: string; stateReason: string | null; createdAt: number }>;
  evidence: Array<{ runId: string | null; exitCode: number | null; timedOut: boolean; ran: boolean; noVerdict: boolean; createdAt: number }>;
}

/** Reads only. */
export function readDurabilityRecords(db: DatabaseSync): DurabilityRecords {
  const present = new Set((db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${PHASE_2_TABLES.map(() => "?").join(", ")})`)
    .all(...PHASE_2_TABLES) as Array<{ name: string }>).map((row) => row.name));
  const rows = <T>(table: Phase2Table, sql: string): T[] => (present.has(table) ? db.prepare(sql).all() as T[] : []);
  // Before 0098 nobody looked.
  const saysOwn = db.prepare("SELECT 1 FROM pragma_table_info('evidence') WHERE name = 'no_verdict'").get() !== undefined;
  // Before 0093 every row was a command that ran.
  const saysRan = db.prepare("SELECT 1 FROM pragma_table_info('evidence') WHERE name = 'ran'").get() !== undefined;
  return {
    missingTables: PHASE_2_TABLES.filter((table) => !present.has(table)),
    endings: (db.prepare("SELECT run_id, to_status, reason, at FROM run_transitions WHERE to_status IN ('interrupted', 'cancelled') ORDER BY id").all() as Array<{ run_id: string; to_status: "interrupted" | "cancelled"; reason: string | null; at: number }>)
      .map((row) => ({ runId: row.run_id, to: row.to_status, reason: row.reason, at: Number(row.at) })),
    processes: rows<{ state: string; ended_at: number | null }>("run_processes", "SELECT state, ended_at FROM run_processes")
      .map((row) => ({ state: row.state, endedAt: row.ended_at === null ? null : Number(row.ended_at) })),
    timers: rows<{ kind: string; due_at: number; fired_at: number | null; created_at: number; payload_json: string | null }>("timers", "SELECT kind, due_at, fired_at, created_at, payload_json FROM timers")
      .map((row) => ({
        kind: row.kind, dueAt: Number(row.due_at), firedAt: row.fired_at === null ? null : Number(row.fired_at), createdAt: Number(row.created_at),
        rerun: row.kind === "run_resume" && row.payload_json !== null && isRerun(JSON.parse(row.payload_json)),
      })),
    outbox: rows<{ kind: string; created_at: number; delivered_at: number | null; attempts: number; payload_json: string }>("outbox", "SELECT kind, created_at, delivered_at, attempts, payload_json FROM outbox")
      .map((row) => ({
        kind: row.kind, createdAt: Number(row.created_at), deliveredAt: row.delivered_at === null ? null : Number(row.delivered_at), attempts: Number(row.attempts),
        payload: JSON.parse(row.payload_json) as unknown,
      })),
    leaseEvents: rows<{ id: number; workspace_id: string; event: string; holder: string; at: number }>("workspace_lease_events", "SELECT id, workspace_id, event, holder, at FROM workspace_lease_events ORDER BY id")
      .map((row) => ({ id: Number(row.id), workspaceId: row.workspace_id, event: row.event, holder: row.holder, at: Number(row.at) })),
    workspaces: rows<{ branch: string | null; state: string; state_reason: string | null; created_at: number }>("workspaces", "SELECT branch, state, state_reason, created_at FROM workspaces")
      .map((row) => ({ branch: row.branch, state: row.state, stateReason: row.state_reason, createdAt: Number(row.created_at) })),
    evidence: rows<{ run_id: string | null; exit_code: number | null; timed_out: number; ran: number; no_verdict: string | null; rerun: number; created_at: number }>("evidence", `SELECT run_id, exit_code, timed_out, ${saysRan ? "ran" : "1 AS ran"}, ${saysOwn ? "CASE WHEN v.verdict = 'passed' THEN NULL ELSE COALESCE(v.verdict, no_verdict) END AS no_verdict, rerun" : "NULL AS no_verdict, 0 AS rerun"}, evidence.created_at FROM evidence${saysOwn ? " LEFT JOIN evidence_verdicts v ON v.evidence_id = evidence.id" : ""}`)
      // A second run is of work the first has a row for.
      .filter((row) => Number(row.rerun) === 0)
      .map((row) => ({ runId: row.run_id, exitCode: row.exit_code === null ? null : Number(row.exit_code), timedOut: Number(row.timed_out) === 1, ran: Number(row.ran) === 1, noVerdict: row.no_verdict !== null, createdAt: Number(row.created_at) })),
  };
}

export const emptyDurabilityRecords = (): DurabilityRecords => ({
  missingTables: [], endings: [], processes: [], timers: [], outbox: [], leaseEvents: [], workspaces: [], evidence: [],
});

/** Nearest rank, as the room turn bytes (report.ts). */
function durations(values: readonly number[]): ReportDurations | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = (fraction: number) => sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)]!;
  return { median: rank(0.5), p90: rank(0.9), max: sorted.at(-1)! };
}

const wakeKind = (payload: unknown): string | null => {
  const kind = (payload as { kind?: unknown } | null)?.kind;
  return typeof kind === "string" ? kind : null;
};

/** Being set up, in use, or on its way to a merge. */
const OPEN_STATES = new Set(["creating", "setting-up", "ready", "active", "idle", "queued-for-merge", "merging"]);
const FAILED_STATES = new Set(["failed", "setup-failed"]);
const DIRTY = "uncommitted changes";
const LEASE_ENDS = new Set(["granted", "left_queue"]);

const byRoleName = (a: string | null, b: string | null) => (a === null ? 1 : 0) - (b === null ? 1 : 0) || (a ?? "").localeCompare(b ?? "");

function checks(rows: readonly DurabilityRecords["evidence"][number][]): ReportChecks {
  const told = rows.filter((row) => !row.noVerdict);
  const passed = told.filter((row) => row.exitCode === 0 && !row.timedOut).length;
  return { runs: told.length, passed, noVerdict: rows.length - told.length, rate: told.length ? passed / told.length : null };
}

export function computeDurability(records: DurabilityRecords, runs: readonly Run[], window: ReportWindow): ReportDurability {
  const within = (at: number | null) => at !== null && (window.since === null || at >= window.since) && at <= window.until;
  const runsById = new Map(runs.map((run) => [run.id, run]));

  // Interrupted runs: a run ends interrupted once (it is terminal).
  const interruptedIds = new Set(records.endings.filter((row) => row.to === "interrupted" && within(row.at)).map((row) => row.runId));
  const reasons = new Map<string, number>();
  for (const id of interruptedIds) {
    const reason = runsById.get(id)?.interruptReason ?? "unknown";
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }
  const outbox = records.outbox.filter((row) => within(row.createdAt));
  const interruptWakes = outbox.filter((row) => row.kind === "wake_requester" && wakeKind(row.payload) === "interrupted"
    && interruptedIds.has((row.payload as InterruptedWake).runId));
  const cancelWakes = outbox.filter((row) => row.kind === "wake_requester" && wakeKind(row.payload) === "cancelled");

  const fired = records.timers.filter((timer) => within(timer.firedAt));
  const lateness = (timer: { dueAt: number; firedAt: number | null }) => timer.firedAt! - timer.dueAt;
  const isLate = (timer: { dueAt: number; firedAt: number | null }) => lateness(timer) > TIMER_LATE_AFTER_MS;
  const timerKinds = [...new Set(fired.map((timer) => timer.kind))].sort();

  // Lease waits: each `queued` event, to the same run's next grant or
  // leaving on that workspace, as hattera.db stood at the window's end.
  const events = records.leaseEvents.filter((event) => event.at <= window.until);
  const waits = events.filter((event) => event.event === "queued" && within(event.at)).map((queued) => ({
    queued, end: events.find((event) => event.id > queued.id && event.workspaceId === queued.workspaceId && event.holder === queued.holder && LEASE_ENDS.has(event.event)) ?? null,
  }));
  const granted = waits.filter((wait) => wait.end?.event === "granted");

  const workspaces = records.workspaces.filter((workspace) => within(workspace.createdAt));
  const count = (test: (workspace: DurabilityRecords["workspaces"][number]) => boolean) => workspaces.filter(test).length;

  // A command with no file to run on was not run: it neither passed nor failed.
  const evidence = records.evidence.filter((row) => row.ran && within(row.createdAt));
  const evidenceByRole = new Map<string | null, DurabilityRecords["evidence"][number][]>();
  for (const row of evidence) {
    const role = (row.runId ? runsById.get(row.runId)?.roleId : null) ?? null;
    evidenceByRole.set(role, [...(evidenceByRole.get(role) ?? []), row]);
  }

  return {
    missingTables: [...records.missingTables],
    interrupted: {
      runs: interruptedIds.size,
      byReason: [...reasons].sort(([a], [b]) => a.localeCompare(b)).map(([reason, total]) => ({ reason, runs: total })),
      rerunOnce: records.timers.filter((timer) => timer.rerun && within(timer.createdAt)).length,
      reportedToLead: interruptWakes.length,
      reportDelivered: interruptWakes.filter((row) => row.deliveredAt !== null).length,
    },
    orphanProcesses: {
      reaped: records.processes.filter((row) => row.state === "reaped" && within(row.endedAt)).length,
      gone: records.processes.filter((row) => row.state === "gone" && within(row.endedAt)).length,
    },
    timers: {
      lateAfterMs: TIMER_LATE_AFTER_MS,
      fired: fired.length,
      late: fired.filter(isLate).length,
      lateBy: durations(fired.filter(isLate).map(lateness)),
      byKind: timerKinds.map((kind) => {
        const ofKind = fired.filter((timer) => timer.kind === kind);
        const late = ofKind.filter(isLate).map(lateness);
        return { kind, fired: ofKind.length, late: late.length, maxLateMs: late.length ? Math.max(...late) : null };
      }),
    },
    outbox: {
      rows: outbox.length,
      delivered: outbox.filter((row) => row.deliveredAt !== null).length,
      firstTry: outbox.filter((row) => row.deliveredAt !== null && row.attempts === 1).length,
      retried: outbox.filter((row) => failedTries(row) > 0).length,
      failedTries: outbox.reduce((total, row) => total + failedTries(row), 0),
      undelivered: outbox.filter((row) => row.deliveredAt === null).length,
    },
    leaseWaits: {
      waits: waits.length,
      granted: granted.length,
      left: waits.filter((wait) => wait.end?.event === "left_queue").length,
      waiting: waits.filter((wait) => wait.end === null).length,
      waited: durations(granted.map((wait) => wait.end!.at - wait.queued.at)),
    },
    workspaces: {
      created: workspaces.length,
      merged: count((workspace) => workspace.state === "merged" || (workspace.state === "removed" && workspace.branch !== null)),
      keptDirty: count((workspace) => workspace.state === "kept" && workspace.stateReason === DIRTY),
      keptOther: count((workspace) => workspace.state === "kept" && workspace.stateReason !== DIRTY),
      removed: count((workspace) => (workspace.state === "removed" && workspace.branch === null) || workspace.state === "archived"),
      failed: count((workspace) => FAILED_STATES.has(workspace.state)),
      open: count((workspace) => OPEN_STATES.has(workspace.state)),
    },
    checks: {
      ...checks(evidence),
      byRole: [...evidenceByRole].sort(([a], [b]) => byRoleName(a, b)).map(([roleId, rows]) => ({ roleId, ...checks(rows) })),
    },
    cascades: {
      stops: cancelWakes.length,
      runsStopped: cancelWakes.reduce((total, row) => total + (row.payload as CancelledWake).stopped.length, 0),
      throughParent: records.endings.filter((row) => row.to === "cancelled" && row.reason === PARENT_CANCELLED && within(row.at)).length,
    },
    gaps: [...REPORT_DURABILITY_GAPS],
  };
}

/** A delivered row's last try worked; every other try failed. */
const failedTries = (row: { deliveredAt: number | null; attempts: number }) => Math.max(0, row.attempts - (row.deliveredAt === null ? 0 : 1));
