// Run segments (P2-08): one row per engine turn inside a run.
//
// The run store opens a segment in the same transaction that moves a run
// into running, which happens before the turn is dispatched (write before
// act), and ends it in the transaction that moves the run out of running. A
// second turn of a run that is still running (a continuation) ends the open
// segment and opens the next. So a crash between the write and the driver
// call leaves a `running` segment of an earlier boot, which `cut()` lists
// for the boot pass, and the partial unique index on open segments makes a
// second turn beside the first impossible.
//
// `engine_ref` is written here and never read: it is the engine's opaque
// handle, for server/drivers/ only (segments.test.ts checks every file).
import type { DatabaseSync } from "node:sqlite";

import { ulid } from "../hdb/ulid.ts";
import type { ToolFacts } from "../../shared/tool-events.ts";
import type { ModelIdentity } from "../../shared/routing.ts";
import type { ActualModel } from "./actual-model.ts";
import { inTransaction } from "./transaction.ts";

export type SegmentReason = "initial" | "continuation" | "resume" | "wake" | "recovery" | "rerun_after_restart";
export type SegmentStatus = "running" | "ended" | "interrupted";

export interface Segment {
  id: string;
  runId: string;
  seq: number;
  reason: SegmentReason;
  instanceId: string;
  accountRef: string | null;
  modelRequested: string;
  modelActual: string | null;
  actualSource: ActualModel["actualSource"];
  toolCalls: number;
  /** A tool call's count could not be written (P2-11): `toolCalls` may be
   * low, so the turn is never taken for one without calls. */
  toolCallsUnsure: boolean;
  filesTouched: number;
  status: SegmentStatus;
  stopReason: string | null;
  startedAt: number;
  endedAt: number | null;
  bootId: string;
}

/** What a segment copies from its run's frozen selection. */
export interface SegmentRun {
  id: string;
  requested: { instanceId: string; model: string };
}

export interface SegmentStore {
  /** The run's running segment, if any. */
  open(runId: string): Segment | null;
  /** The run's segments in order. */
  list(runId: string): Segment[];
  /** Opens the run's next segment. Refused while one is running: end it, or
   * use `next`. */
  begin(run: SegmentRun, reason: SegmentReason): Segment;
  /** The run starts another turn while it is still running: ends the open
   * segment (stop reason `continued`) and opens the next with `reason`. */
  next(run: SegmentRun, reason: SegmentReason): Segment;
  /** Ends the run's running segment, if any. */
  end(runId: string, status: Exclude<SegmentStatus, "running">, stopReason: string): Segment | null;
  /** What the engine said the open segment runs on, and which model that is
   * (0101). */
  noteActual(runId: string, actual: ActualModel, identity?: ModelIdentity): void;
  /** The engine's own handle for the open segment's session. */
  noteEngineRef(runId: string, engineRef: string): void;
  /** One tool call in the open segment; each file it writes counts once per
   * segment. Best effort: the files seen are kept in process, so a restart
   * counts a file again in a segment it already counted. */
  noteToolCall(runId: string, writtenFiles?: readonly string[]): void;
  /** A tool call of the open segment could not be counted. */
  markToolCallsUnsure(runId: string): void;
  /** Segments an earlier boot left running: turns a crash cut (P2-11). */
  cut(): Segment[];
}

interface SegmentRow {
  id: string;
  run_id: string;
  seq: number;
  reason: SegmentReason;
  instance_id: string;
  account_ref: string | null;
  model_requested: string;
  model_actual: string | null;
  actual_source: ActualModel["actualSource"];
  tool_calls: number;
  tool_calls_unsure: number;
  files_touched: number;
  status: SegmentStatus;
  stop_reason: string | null;
  started_at: number;
  ended_at: number | null;
  boot_id: string;
}

/** Every column but engine_ref, which only drivers read. */
const COLUMNS = "id, run_id, seq, reason, instance_id, account_ref, model_requested, model_actual, actual_source, tool_calls, tool_calls_unsure, files_touched, status, stop_reason, started_at, ended_at, boot_id";

function toSegment(row: SegmentRow): Segment {
  return {
    id: row.id,
    runId: row.run_id,
    seq: Number(row.seq),
    reason: row.reason,
    instanceId: row.instance_id,
    accountRef: row.account_ref,
    modelRequested: row.model_requested,
    modelActual: row.model_actual,
    actualSource: row.actual_source,
    toolCalls: Number(row.tool_calls),
    toolCallsUnsure: Number(row.tool_calls_unsure) === 1,
    filesTouched: Number(row.files_touched),
    status: row.status,
    stopReason: row.stop_reason,
    startedAt: Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    bootId: row.boot_id,
  };
}

export function createSegmentStore(hdb: { db: DatabaseSync; bootId: string }, now: () => number = Date.now): SegmentStore {
  const { db, bootId } = hdb;
  // Files already counted, per open segment id (best effort, see noteToolCall).
  const files = new Map<string, Set<string>>();

  function open(runId: string): Segment | null {
    const row = db.prepare(`SELECT ${COLUMNS} FROM run_segments WHERE run_id = ? AND status = 'running'`).get(runId) as SegmentRow | undefined;
    return row ? toSegment(row) : null;
  }

  function begin(run: SegmentRun, reason: SegmentReason): Segment {
    return inTransaction(db, () => {
      const running = open(run.id);
      if (running) throw new Error(`Run ${run.id} already has running segment ${running.seq}; a run runs one turn at a time.`);
      const at = now();
      const id = ulid(at);
      const { seq } = db.prepare("SELECT coalesce(max(seq), 0) + 1 AS seq FROM run_segments WHERE run_id = ?").get(run.id) as { seq: number };
      db.prepare(`INSERT INTO run_segments (id, run_id, seq, reason, instance_id, account_ref, model_requested, status, started_at, boot_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`).run(id, run.id, seq, reason, run.requested.instanceId, run.requested.instanceId, run.requested.model, at, bootId);
      return open(run.id)!;
    });
  }

  function end(runId: string, status: Exclude<SegmentStatus, "running">, stopReason: string): Segment | null {
    return inTransaction(db, () => {
      const running = open(runId);
      if (!running) return null;
      db.prepare("UPDATE run_segments SET status = ?, stop_reason = ?, ended_at = ? WHERE id = ?").run(status, stopReason, now(), running.id);
      files.delete(running.id);
      const row = db.prepare(`SELECT ${COLUMNS} FROM run_segments WHERE id = ?`).get(running.id) as unknown as SegmentRow;
      return toSegment(row);
    });
  }

  return {
    open,
    list(runId) {
      return (db.prepare(`SELECT ${COLUMNS} FROM run_segments WHERE run_id = ? ORDER BY seq`).all(runId) as unknown as SegmentRow[]).map(toSegment);
    },
    begin,
    next(run, reason) {
      return inTransaction(db, () => {
        end(run.id, "ended", "continued");
        return begin(run, reason);
      });
    },
    end,
    noteActual(runId, actual, identity) {
      db.prepare("UPDATE run_segments SET model_actual = ?, actual_source = ?, model_identity_json = ? WHERE run_id = ? AND status = 'running'")
        .run(actual.actualModel, actual.actualSource, identity ? JSON.stringify(identity) : null, runId);
    },
    noteEngineRef(runId, engineRef) {
      db.prepare("UPDATE run_segments SET engine_ref = ? WHERE run_id = ? AND status = 'running'").run(engineRef, runId);
    },
    noteToolCall(runId, writtenFiles = []) {
      const running = open(runId);
      if (!running) return;
      let seen = files.get(running.id);
      if (!seen) files.set(running.id, (seen = new Set()));
      let added = 0;
      for (const path of writtenFiles) {
        if (!path || seen.has(path)) continue;
        seen.add(path);
        added += 1;
      }
      db.prepare("UPDATE run_segments SET tool_calls = tool_calls + 1, files_touched = files_touched + ? WHERE id = ?").run(added, running.id);
    },
    markToolCallsUnsure(runId) {
      db.prepare("UPDATE run_segments SET tool_calls_unsure = 1 WHERE run_id = ? AND status = 'running'").run(runId);
    },
    cut() {
      return (db.prepare(`SELECT ${COLUMNS} FROM run_segments WHERE status = 'running' AND boot_id != ? ORDER BY started_at, id`).all(bootId) as unknown as SegmentRow[]).map(toSegment);
    },
  };
}

/** The files a tool call writes, from the facts its driver mapped (SV-02).
 * Best effort: a call no driver maps, or a shell command that writes, adds
 * none. */
export function writtenFilesOf(facts: ToolFacts | undefined): string[] {
  if (facts?.type === "edit") return [facts.path, ...(facts.otherPaths ?? [])];
  if (facts?.type === "file_saved") return [facts.path];
  return [];
}
