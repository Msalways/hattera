// A hand-made hattera.db for the report's durability and workspace figures
// (P2-25): rows in every table those figures read (runs and transitions,
// run_processes, timers, outbox, workspaces, workspace_lease_events,
// evidence), most in DURABILITY_WINDOW and a few before it, which never
// count. EXPECTED_DURABILITY is the table every figure must match, counted
// by hand from the lists below (the comments carry the count).
//
// The routing figures' fixture (routing-report-fixture.ts) has no phase 2
// rows: over its window, the durability section is emptyDurability().
import { openHdb } from "../hdb/open.ts";
import { createRunStore, type InterruptReason, type Run } from "../routing/runs.ts";
import { REPORT_DURABILITY_GAPS, type ReportDurability } from "../../shared/routing.ts";

export const DURABILITY_WINDOW = { since: Date.parse("2026-12-01T00:00:00.000Z"), until: Date.parse("2026-12-15T00:00:00.000Z") };
const FIRST_BOOT = Date.parse("2026-11-01T00:00:00.000Z");
const LEAD = "lead-bot";

const at = (text: string) => Date.parse(text);
const MIN = 60_000;
const HOUR = 60 * MIN;

/** Delegated runs and how they end. `parent` names another run here. */
type RunEnd =
  | { to: "interrupted"; reason: InterruptReason; requester: boolean }
  | { to: "cancelled"; reason: string }
  | { to: "running" };
const RUNS: Array<{ name: string; role: string; at: string; end: RunEnd; parent?: string }> = [
  // Before the window: interrupted, its lead woken, and a rerun; none count.
  { name: "P01", role: "builder", at: "2026-11-20T09:00:00.000Z", end: { to: "interrupted", reason: "crash", requester: true } },
  { name: "P02", role: "builder", at: "2026-11-20T10:00:00.000Z", end: { to: "running" } },
  // Interrupted in the window: crash and upgrade with the lead woken, and a
  // workspace gone missing under a run nobody asked for.
  { name: "D01", role: "builder", at: "2026-12-02T09:00:00.000Z", end: { to: "interrupted", reason: "crash", requester: true } },
  { name: "D02", role: "builder", at: "2026-12-03T09:00:00.000Z", end: { to: "interrupted", reason: "upgrade", requester: true } },
  { name: "D03", role: "verifier", at: "2026-12-04T09:00:00.000Z", end: { to: "interrupted", reason: "workspace_missing", requester: false } },
  // Cut without a tool call: handed back once (its rerun timer below).
  { name: "D04", role: "builder", at: "2026-12-05T09:00:00.000Z", end: { to: "running" } },
  // A cascade: D05 cancelled by the owner, D06 and D07 under it.
  { name: "D05", role: "builder", at: "2026-12-06T09:00:00.000Z", end: { to: "cancelled", reason: "the owner stopped it" } },
  { name: "D06", role: "builder", at: "2026-12-06T09:01:00.000Z", end: { to: "cancelled", reason: "parent_cancelled" }, parent: "D05" },
  { name: "D07", role: "verifier", at: "2026-12-06T09:02:00.000Z", end: { to: "cancelled", reason: "parent_cancelled" }, parent: "D05" },
  // A stopped conversation: its one run cancelled through it.
  { name: "D08", role: "builder", at: "2026-12-07T09:00:00.000Z", end: { to: "cancelled", reason: "parent_cancelled" } },
];

export interface DurabilityFixture {
  /** Run ids by name. */
  ids: Record<string, string>;
}

export function buildDurabilityFixture(dataDir: string): DurabilityFixture {
  let clock = FIRST_BOOT;
  const hdb = openHdb({ dataDir, appVersion: "9.9.9", now: () => new Date(FIRST_BOOT) });
  try {
    const { db } = hdb;
    db.prepare("UPDATE boots SET started_at = ?").run(FIRST_BOOT);
    const bootId = (db.prepare("SELECT id FROM boots").get() as { id: string }).id;

    const runs = createRunStore(hdb, () => clock++);
    const ids: Record<string, string> = {};
    for (const spec of RUNS) {
      clock = at(spec.at);
      const run: Run = runs.create({
        kind: "delegation", requested: { instanceId: "inst-a", model: "model-a1" }, selectionSource: "router_top", botId: `${spec.role}-1`, roleId: spec.role,
        threadId: `thread-${spec.name}`, ...(spec.parent ? { parentRunId: ids[spec.parent] } : {}),
        ...(spec.end.to === "interrupted" && !spec.end.requester ? {} : { requester: { botId: LEAD, threadId: "lead-thread" } }),
      });
      ids[spec.name] = run.id;
      if (spec.end.to === "cancelled") {
        runs.transition(run.id, "cancelled", { reason: spec.end.reason });
        continue;
      }
      runs.transition(run.id, "running", { reason: "dispatched" });
      if (spec.end.to === "interrupted") runs.transition(run.id, "interrupted", { reason: "restart", interruptReason: spec.end.reason });
    }

    // Engine processes ended by the boot sweep (reaped, gone), by their own
    // exit (never counted), or still live.
    const process = db.prepare("INSERT INTO run_processes (id, pid, pgid, boot_id, state, started_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const PROCESSES: Array<[string, string, string | null]> = [
      ["pr-0", "reaped", "2026-11-20T09:00:00.000Z"], // before the window
      ["pr-1", "reaped", "2026-12-02T08:00:00.000Z"],
      ["pr-2", "reaped", "2026-12-03T08:00:00.000Z"],
      ["pr-3", "gone", "2026-12-03T08:00:00.000Z"],
      ["pr-4", "exited", "2026-12-04T08:00:00.000Z"],
      ["pr-5", "exited", "2026-12-05T08:00:00.000Z"],
      ["pr-6", "exited", "2026-12-06T08:00:00.000Z"],
      ["pr-7", "live", null],
    ];
    PROCESSES.forEach(([id, state, ended], index) => process.run(id, 1000 + index, 1000 + index, bootId, state, at("2026-11-02T00:00:00.000Z"), ended === null ? null : at(ended)));

    // Timers: [id, kind, ref, due, fired (null: not fired), state, created, payload].
    const timer = db.prepare("INSERT INTO timers (id, kind, ref, due_at, fired_at, state, created_at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const rerun = JSON.stringify({ rerun: true });
    const TIMERS: Array<[string, string, string, number, number | null, string, number, string | null]> = [
      // Before the window: an hour late, and a rerun of P02.
      ["t-0", "backup", "daily", at("2026-11-20T00:00:00.000Z"), at("2026-11-20T01:00:00.000Z"), "fired", at("2026-11-19T00:00:00.000Z"), null],
      ["t-0r", "run_resume", ids.P02!, at("2026-11-20T11:00:00.000Z"), at("2026-11-20T11:00:01.000Z"), "fired", at("2026-11-20T11:00:00.000Z"), rerun],
      // D04's rerun, due at once, fired two seconds later: on time.
      ["t-1", "run_resume", ids.D04!, at("2026-12-05T10:00:00.000Z"), at("2026-12-05T10:00:02.000Z"), "fired", at("2026-12-05T10:00:00.000Z"), rerun],
      // A quota wait's resume, 30 minutes late (the machine slept).
      ["t-2", "run_resume", "quota-run", at("2026-12-07T10:00:00.000Z"), at("2026-12-07T10:30:00.000Z"), "fired", at("2026-12-07T09:00:00.000Z"), null],
      // 30 seconds after due: on time.
      ["t-3", "lease_expiry", "ws-9", at("2026-12-08T09:00:00.000Z"), at("2026-12-08T09:00:30.000Z"), "fired", at("2026-12-08T07:00:00.000Z"), null],
      // Two hours late (Hattera was not running).
      ["t-4", "outbox_retry", "o-5", at("2026-12-09T00:00:00.000Z"), at("2026-12-09T02:00:00.000Z"), "fired", at("2026-12-08T23:59:00.000Z"), null],
      // One millisecond past the minute: late; exactly a minute: not.
      ["t-5", "backup", "daily", at("2026-12-10T00:00:00.000Z"), at("2026-12-10T00:01:00.001Z"), "fired", at("2026-12-09T00:00:00.000Z"), null],
      ["t-6", "backup", "daily", at("2026-12-11T00:00:00.000Z"), at("2026-12-11T00:01:00.000Z"), "fired", at("2026-12-10T00:00:00.000Z"), null],
      // Not fired: never counted.
      ["t-7", "run_resume", "waiting-run", at("2026-12-20T00:00:00.000Z"), null, "pending", at("2026-12-12T00:00:00.000Z"), null],
      ["t-8", "capacity_recheck", "queued-run", at("2026-12-12T00:00:00.000Z"), null, "cancelled", at("2026-12-11T00:00:00.000Z"), null],
    ];
    for (const row of TIMERS) timer.run(...row);

    // Outbox: [id, kind, target, payload, created, delivered, attempts].
    const outbox = db.prepare("INSERT INTO outbox (id, key, kind, target, payload_json, created_at, delivered_at, attempts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const interrupted = (name: string, reason: InterruptReason) => ({ kind: "interrupted", runId: ids[name], threadId: `thread-${name}`, reason });
    const cancelled = (runId: string | null, stopped: string[]) => ({ kind: "cancelled", runId, threadId: "lead-thread", stopped, by: "owner", reason: "stop", wake: runId !== null });
    const OUTBOX: Array<[string, string, string, unknown, string, string | null, number]> = [
      ["o-0", "wake_requester", LEAD, interrupted("P01", "crash"), "2026-11-20T09:30:00.000Z", "2026-11-20T09:30:01.000Z", 1], // before
      ["o-1", "wake_requester", LEAD, interrupted("D01", "crash"), "2026-12-02T09:30:00.000Z", "2026-12-02T09:30:01.000Z", 1],
      ["o-2", "wake_requester", LEAD, interrupted("D02", "upgrade"), "2026-12-03T09:30:00.000Z", null, 2],
      ["o-3", "wake_requester", LEAD, cancelled(ids.D05!, [ids.D05!, ids.D06!, ids.D07!]), "2026-12-06T09:30:00.000Z", "2026-12-06T09:30:01.000Z", 1],
      ["o-4", "wake_requester", LEAD, cancelled(null, [ids.D08!]), "2026-12-07T09:30:00.000Z", null, 0],
      ["o-5", "notify_owner", "owner", { text: "workspace missing" }, "2026-12-08T09:00:00.000Z", "2026-12-09T02:00:00.000Z", 3],
      ["o-6", "post_thread", "thread-x", { text: "done" }, "2026-12-09T09:00:00.000Z", "2026-12-09T09:00:01.000Z", 1],
    ];
    for (const [id, kind, target, payload, created, delivered, attempts] of OUTBOX) {
      outbox.run(id, `key-${id}`, kind, target, JSON.stringify(payload), at(created), delivered === null ? null : at(delivered), attempts);
    }

    // Workspaces of one project component, by where they stand now.
    db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('proj', 'proj', 1)").run();
    db.prepare(`INSERT INTO project_components (project_id, component_id, git_dir_name, default_branch, commands_json, created_at, updated_at)
      VALUES ('proj', 'app', '.git', 'main', '[]', 1, 1)`).run();
    const workspace = db.prepare(`INSERT INTO workspaces (id, project_id, component_id, kind, purpose, branch, state, state_reason, path_rel, place_id, created_at, updated_at)
      VALUES (?, 'proj', 'app', 'git-worktree', ?, ?, ?, ?, ?, 'host', ?, ?)`);
    const WORKSPACES: Array<[string, string, string | null, string, string | null, string]> = [
      ["ws-0", "slice", "b0", "kept", "uncommitted changes", "2026-11-20T00:00:00.000Z"], // before
      ["ws-1", "slice", "b1", "removed", null, "2026-12-01T09:00:00.000Z"], // merged, then removed
      ["ws-2", "integration", "b2", "merged", null, "2026-12-01T10:00:00.000Z"],
      ["ws-3", "slice", "b3", "kept", "uncommitted changes", "2026-12-02T09:00:00.000Z"],
      ["ws-4", "slice", "b4", "kept", "unmerged: 2 commit(s) on b4 are not on main", "2026-12-02T10:00:00.000Z"],
      ["ws-5", "review", null, "removed", null, "2026-12-03T09:00:00.000Z"],
      ["ws-6", "slice", "b6", "archived", "worktree removed; branch b6 kept", "2026-12-03T10:00:00.000Z"],
      ["ws-7", "slice", "b7", "failed", "workspace missing", "2026-12-04T09:00:00.000Z"],
      ["ws-8", "slice", "b8", "setup-failed", "install failed", "2026-12-04T10:00:00.000Z"],
      ["ws-9", "slice", "b9", "active", null, "2026-12-05T09:00:00.000Z"],
      ["ws-10", "scratch", "hattera/chat-x", "ready", null, "2026-12-05T10:00:00.000Z"],
    ];
    for (const [id, purpose, branch, state, reason, created] of WORKSPACES) workspace.run(id, purpose, branch, state, reason, `ws/${id}`, at(created), at(created));

    // Lease events, in order: [workspace, event, holder, at].
    const lease = db.prepare("INSERT INTO workspace_lease_events (workspace_id, event, holder, reason, at) VALUES (?, ?, ?, NULL, ?)");
    const LEASE: Array<[string, string, string, string]> = [
      // Before the window: a wait that never counts.
      ["ws-0", "granted", "run:old-a", "2026-11-20T09:00:00.000Z"],
      ["ws-0", "queued", "run:old-b", "2026-11-20T09:05:00.000Z"],
      ["ws-0", "released", "run:old-a", "2026-11-20T09:10:00.000Z"],
      ["ws-0", "granted", "run:old-b", "2026-11-20T09:10:00.000Z"],
      // ws-9: two runs wait behind a third, 30 and 40 minutes; the owner
      // taking the lease is no wait.
      ["ws-9", "granted", "run:a", "2026-12-05T09:00:00.000Z"],
      ["ws-9", "queued", "run:b", "2026-12-05T09:10:00.000Z"],
      ["ws-9", "queued", "run:c", "2026-12-05T09:20:00.000Z"],
      ["ws-9", "renewed", "run:a", "2026-12-05T09:30:00.000Z"],
      ["ws-9", "released", "run:a", "2026-12-05T09:40:00.000Z"],
      ["ws-9", "granted", "run:b", "2026-12-05T09:40:00.000Z"],
      ["ws-9", "released", "run:b", "2026-12-05T10:00:00.000Z"],
      ["ws-9", "granted", "run:c", "2026-12-05T10:00:00.000Z"],
      ["ws-9", "owner_took", "owner", "2026-12-05T10:30:00.000Z"],
      ["ws-9", "owner_released", "owner", "2026-12-05T10:40:00.000Z"],
      // ws-1: a run leaves the line when its run ends.
      ["ws-1", "granted", "run:d", "2026-12-01T09:00:00.000Z"],
      ["ws-1", "queued", "run:e", "2026-12-01T09:05:00.000Z"],
      ["ws-1", "left_queue", "run:e", "2026-12-01T09:15:00.000Z"],
      // ws-3: still in line when the window ends (granted after it).
      ["ws-3", "granted", "run:f", "2026-12-14T22:00:00.000Z"],
      ["ws-3", "queued", "run:g", "2026-12-14T23:00:00.000Z"],
      ["ws-3", "released", "run:f", "2026-12-15T01:00:00.000Z"],
      ["ws-3", "granted", "run:g", "2026-12-15T01:00:00.000Z"],
    ];
    for (const [id, event, holder, when] of LEASE) lease.run(id, event, holder, at(when));

    // run_checks evidence: [run (null: none), exit code, timed out, created].
    db.prepare("INSERT INTO blobs (sha256, size, created_at) VALUES (?, 10, 1)").run("a".repeat(64));
    const evidence = db.prepare(`INSERT INTO evidence (id, run_id, workspace_id, project_id, sha, kind, command_kind, exit_code, timed_out, duration_ms, blob_sha, created_at)
      VALUES (?, ?, 'ws-9', 'proj', NULL, 'command', 'test', ?, ?, 1000, ?, ?)`);
    // Not run, for want of a changed file: no check run, passed or failed.
    db.prepare(`INSERT INTO evidence (id, run_id, workspace_id, project_id, sha, kind, command_kind, exit_code, timed_out, ran, duration_ms, blob_sha, created_at)
      VALUES ('e-not-run', ?, 'ws-9', 'proj', NULL, 'command', 'test', NULL, 0, 0, 0, ?, ?)`).run(ids.D04!, "a".repeat(64), at("2026-12-05T09:15:00.000Z"));
    const EVIDENCE: Array<[string, string | null, number | null, number, string]> = [
      ["e-0", ids.D01!, 0, 0, "2026-11-20T09:00:00.000Z"], // before
      ["e-1", ids.D04!, 0, 0, "2026-12-05T09:10:00.000Z"],
      ["e-2", ids.D04!, 1, 0, "2026-12-05T09:20:00.000Z"],
      ["e-3", ids.D01!, 0, 0, "2026-12-02T09:10:00.000Z"],
      ["e-4", ids.D03!, 0, 0, "2026-12-04T09:10:00.000Z"],
      ["e-5", ids.D03!, null, 1, "2026-12-04T09:20:00.000Z"], // timed out
      ["e-6", null, 0, 0, "2026-12-08T09:00:00.000Z"], // the owner's, no run
      ["e-7", "run-not-in-this-db", 2, 0, "2026-12-08T10:00:00.000Z"],
    ];
    for (const [id, runId, exit, timedOut, created] of EVIDENCE) evidence.run(id, runId, exit, timedOut, "a".repeat(64), at(created));
    return { ids };
  } finally {
    hdb.close();
  }
}

/** The durability section over DURABILITY_WINDOW, counted by hand. */
export const EXPECTED_DURABILITY: ReportDurability = {
  missingTables: [],
  // D01 (crash), D02 (upgrade), D03 (workspace_missing); D01's and D02's
  // lead was woken (o-1, o-2), only o-1 delivered. Rerun once: D04 (t-1).
  interrupted: {
    runs: 3,
    byReason: [{ reason: "crash", runs: 1 }, { reason: "upgrade", runs: 1 }, { reason: "workspace_missing", runs: 1 }],
    rerunOnce: 1, reportedToLead: 2, reportDelivered: 1,
  },
  // pr-1, pr-2 reaped; pr-3 gone. Exited and live ones are no orphans.
  orphanProcesses: { reaped: 2, gone: 1 },
  // t-1 to t-6 fired. Late: t-2 (30 min), t-4 (2 h), t-5 (one minute and a
  // millisecond): 60,001 1,800,000 7,200,000, ranks 2 and 3.
  timers: {
    lateAfterMs: 60_000, fired: 6, late: 3, lateBy: { median: 30 * MIN, p90: 2 * HOUR, max: 2 * HOUR },
    byKind: [
      { kind: "backup", fired: 2, late: 1, maxLateMs: MIN + 1 },
      { kind: "lease_expiry", fired: 1, late: 0, maxLateMs: null },
      { kind: "outbox_retry", fired: 1, late: 1, maxLateMs: 2 * HOUR },
      { kind: "run_resume", fired: 2, late: 1, maxLateMs: 30 * MIN },
    ],
  },
  // o-1 to o-6. Delivered o-1 o-3 o-5 o-6; first try o-1 o-3 o-6. Failed
  // tries: o-2 two (not delivered), o-5 two (delivered on the third).
  outbox: { rows: 6, delivered: 4, firstTry: 3, retried: 2, failedTries: 4, undelivered: 2 },
  // run:b (30 min) and run:c (40 min) granted, run:e left, run:g still in
  // line at the window's end.
  leaseWaits: { waits: 4, granted: 2, left: 1, waiting: 1, waited: { median: 30 * MIN, p90: 40 * MIN, max: 40 * MIN } },
  // ws-1 to ws-10: merged ws-1 ws-2; kept dirty ws-3, other ws-4; removed
  // ws-5 ws-6; failed ws-7 ws-8; open ws-9 ws-10.
  workspaces: { created: 10, merged: 2, keptDirty: 1, keptOther: 1, removed: 2, failed: 2, open: 2 },
  // e-1 to e-7: passed e-1 e-3 e-4 e-6.
  checks: {
    runs: 7, passed: 4, noVerdict: 0, rate: 4 / 7,
    byRole: [
      { roleId: "builder", runs: 3, passed: 2, noVerdict: 0, rate: 2 / 3 }, // e-1 e-2 e-3
      { roleId: "verifier", runs: 2, passed: 1, noVerdict: 0, rate: 1 / 2 }, // e-4 e-5
      { roleId: null, runs: 2, passed: 1, noVerdict: 0, rate: 1 / 2 }, // e-6 e-7
    ],
  },
  // o-3 (D05 D06 D07) and o-4 (D08); D06 D07 D08 cancelled through a parent.
  cascades: { stops: 2, runsStopped: 4, throughParent: 3 },
  gaps: [...REPORT_DURABILITY_GAPS],
};

/** The durability section of a window with no phase 2 record. */
export function emptyDurability(): ReportDurability {
  return {
    missingTables: [],
    interrupted: { runs: 0, byReason: [], rerunOnce: 0, reportedToLead: 0, reportDelivered: 0 },
    orphanProcesses: { reaped: 0, gone: 0 },
    timers: { lateAfterMs: 60_000, fired: 0, late: 0, lateBy: null, byKind: [] },
    outbox: { rows: 0, delivered: 0, firstTry: 0, retried: 0, failedTries: 0, undelivered: 0 },
    leaseWaits: { waits: 0, granted: 0, left: 0, waiting: 0, waited: null },
    workspaces: { created: 0, merged: 0, keptDirty: 0, keptOther: 0, removed: 0, failed: 0, open: 0 },
    checks: { runs: 0, passed: 0, noVerdict: 0, rate: null, byRole: [] },
    cascades: { stops: 0, runsStopped: 0, throughParent: 0 },
    gaps: [...REPORT_DURABILITY_GAPS],
  };
}
