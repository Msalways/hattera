// The routing report (P1-25): what the routing spine did over a window, from
// hattera.db's runs, route decisions, quota observations and room thread
// kinds plus the usage ledger; room turn prompt size is milestone M1b-C, and
// phase 2's durability and workspace figures are durability-report.ts
// (P2-25), and assurance routing's spend per step, findings, risk shares,
// escapes and low-risk sample are assurance-report.ts. One computation for both readers: GET /api/routing/report reads
// the live database, and scripts/measure-routing.ts reads a copy of a data
// folder. The baseline's shared maths (turn and token shares, the lead's
// stable prompt bytes, weeks) live here too, so the before and after
// numbers come from the same code.
//
// Nothing here names an engine, vendor or model: tiers are the pool's own
// labels (cheapest first, so "premium" is the pool's highest tier), and a
// vendor is what the catalog recorded for the entry, or unknown. A vendor is
// never guessed from an engine's name.
import { LEVELS } from "../../shared/routing.ts";
import type { DatabaseSync } from "node:sqlite";

import type { TerminalReason } from "../drivers/retry.ts";
import type { UsageRow } from "../usage-ledger.ts";
import {
  ROOM_THREAD_KINDS,
  type ReportBytes, type ReportOutcome, type ReportOverride, type ReportPremiumRun, type ReportPrefixReuse, type ReportRoleTier, type ReportRoomTurns,
  type ReportSelection, type ReportSuccess, type ReportWindow, type RoomThreadKind, type RoutingReportResponse, type ShareFigures,
} from "../../shared/routing.ts";
import { independentlyReviewed } from "./makers.ts";
import { computeAssurance, readAssuranceRecords, type AssuranceRecords } from "./assurance-report.ts";
import { computeDurability, readDurabilityRecords, type DurabilityRecords } from "./durability-report.ts";
import { isUnsettled } from "../../shared/check-state.ts";
import type { DelegatedResult } from "./delegate.ts";
import { LEAD_ROLE, createRoleStore } from "./roles.ts";
import { matchRecord, modelRecord, readMatchFacts, type MatchFacts } from "./match-record.ts";
import { toDecision, type DecisionRow, type RouteDecision } from "./route-decisions.ts";
import { createRunStore, toRun, type Run, type RunRow } from "./runs.ts";

// ── Shared maths (the baseline uses these too) ─────────────────────────

export const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);
export const tokensOf = (row: Pick<UsageRow, "input" | "output">) => row.input + row.output;

/** Turns and tokens per group, largest by turns first (ties by name). */
export function shares<K extends string | null>(rows: readonly UsageRow[], keyOf: (row: UsageRow) => K): Array<{ key: K } & ShareFigures> {
  const groups = new Map<K, UsageRow[]>();
  for (const row of rows) {
    const key = keyOf(row);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const allTokens = sum(rows.map(tokensOf));
  return [...groups].map(([key, groupRows]) => {
    const tokens = sum(groupRows.map(tokensOf));
    return {
      key,
      turns: groupRows.length,
      input: sum(groupRows.map((row) => row.input)),
      output: sum(groupRows.map((row) => row.output)),
      cachedInput: sum(groupRows.map((row) => row.cachedInput ?? 0)),
      tokens,
      turnShare: groupRows.length / rows.length,
      tokenShare: allTokens ? tokens / allTokens : 0,
    };
  }).sort((a, b) => b.turns - a.turns || (a.key ?? "").localeCompare(b.key ?? ""));
}

/** Metric 1 without the factory reading: the lead turns' stable prompt
 * bytes, and a rough token figure (bytes / 4). Turns with no prompt bytes
 * recorded are left out of the mean. */
export function leadPrefixFigures(leadRows: readonly UsageRow[]) {
  const withBytes = leadRows.filter((row) => row.promptBytes);
  const stableBytesTotal = sum(withBytes.map((row) => row.promptBytes!.stable));
  const meanStableBytes = withBytes.length ? stableBytesTotal / withBytes.length : null;
  return {
    leadTurns: leadRows.length,
    turnsWithPromptBytes: withBytes.length,
    stableBytesTotal,
    volatileBytesTotal: sum(withBytes.map((row) => row.promptBytes!.volatile)),
    meanStableBytes,
    meanStableTokens: meanStableBytes === null ? null : meanStableBytes / 4,
  };
}

/** The Monday (UTC) that starts the week of a moment, as YYYY-MM-DD. */
export function weekOf(at: number): string {
  const day = new Date(at);
  const monday = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return new Date(monday).toISOString().slice(0, 10);
}

export const inWindow = (at: number, window: ReportWindow) => (window.since === null || at >= window.since) && at <= window.until;

/** A window bound as given by a person: milliseconds since the epoch, or a
 * date or time Date.parse reads ("2026-12-01", "2026-12-01T09:00:00Z").
 * Null when it is neither. */
export function parseReportTime(value: string): number | null {
  const text = value.trim();
  if (!text) return null;
  const at = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
  return Number.isFinite(at) ? at : null;
}

/** The window a report covers: the given start, else hattera.db's first
 * boot (the routing spine's first day), else every record. */
export function reportWindow(given: { since?: number; until?: number }, firstBootAt: number | null, now: number): ReportWindow {
  const until = given.until ?? now;
  if (given.since !== undefined) return { since: given.since, until, sinceSource: "given" };
  return firstBootAt === null ? { since: null, until, sinceSource: "none" } : { since: firstBootAt, until, sinceSource: "first_boot" };
}

// ── Reading hattera.db ─────────────────────────────────────────────────

interface PoolFacts {
  instanceId: string;
  model: string;
  variant: string;
  vendor: string | null;
  tier: string;
}

/** Everything the report reads from hattera.db, all of it: the window is
 * applied by the computation, so a usage row in the window still finds a
 * run created just before it. */
export interface HdbRecords {
  firstBootAt: number | null;
  /** The pool's tiers, cheapest first. */
  tiers: string[];
  /** The owner's target share of premium runs, or null. */
  premiumTargetShare: number | null;
  pool: PoolFacts[];
  runs: Run[];
  /** The runs whose work passed an independent review. */
  independentlyReviewed: ReadonlySet<string>;
  /** Each run's first transition reason: why it was asked for. */
  firstReasons: Map<string, string | null>;
  decisions: Map<string, RouteDecision>;
  /** When each limit error was observed (quota_observations). */
  limitErrors: number[];
  /** The roles the owner bound each bot to. */
  botRoles: Map<string, string[]>;
  /** The bots serving the lead role (the Chief of Staff until the owner
   * binds it). */
  leadBots: string[];
  /** Each room thread's kind as room_threads records it. A thread with no
   * row is an overview (migration 0009). */
  threadKinds: Map<string, RoomThreadKind>;
  /** Phase 2's durability and workspace records (P2-25). */
  durability: DurabilityRecords;
  /** Review chains, findings, projects and the sampling rate (assurance
   * routing, section 7). */
  assurance: AssuranceRecords;
  /** What the match record reads beyond the runs (match-record.ts). */
  match: MatchFacts;
}

/** Reads only: nothing here writes, and the role store's writer is refused. */
export function readHdbRecords(db: DatabaseSync, context: { chiefBotIds: readonly string[] }): HdbRecords {
  const firstBoot = db.prepare("SELECT min(started_at) AS at FROM boots").get() as { at: number | null };
  const meta = db.prepare("SELECT * FROM pool_meta WHERE id = 1").get() as { tiers_json: string; premium_target_share?: number | null } | undefined;
  const pool = (db.prepare("SELECT instance_id, model, variant, vendor, tier FROM pool_entries").all() as Array<{ instance_id: string; model: string; variant: string; vendor: string | null; tier: string }>)
    .map((row) => ({ instanceId: row.instance_id, model: row.model, variant: row.variant, vendor: row.vendor, tier: row.tier }));
  const runs = (db.prepare("SELECT * FROM runs ORDER BY created_at, id").all() as unknown as RunRow[]).map(toRun);
  const store = createRunStore({ db, bootId: "read" });
  const firstReasons = new Map((db.prepare("SELECT run_id, reason FROM run_transitions WHERE from_status IS NULL").all() as Array<{ run_id: string; reason: string | null }>)
    .map((row) => [row.run_id, row.reason]));
  const decisions = new Map((db.prepare("SELECT * FROM route_decisions").all() as unknown as DecisionRow[]).map((row) => [row.id, toDecision(row)]));
  const limitErrors = (db.prepare("SELECT observed_at FROM quota_observations WHERE source = 'limit_error' ORDER BY observed_at").all() as Array<{ observed_at: number }>)
    .map((row) => Number(row.observed_at));
  const botRoles = new Map<string, string[]>();
  for (const row of db.prepare("SELECT bot_id, role_id FROM bot_roles ORDER BY role_id").all() as Array<{ bot_id: string; role_id: string }>) {
    botRoles.set(row.bot_id, [...(botRoles.get(row.bot_id) ?? []), row.role_id]);
  }
  const roles = createRoleStore({ db }, { append: () => { throw new Error("The routing report only reads hattera.db."); } });
  // A hattera.db from before phase 1b (migration 0009) has no room_threads:
  // every thread in it is an overview, as a thread with no row is.
  const hasRoomThreads = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'room_threads'").get() !== undefined;
  const threadKinds = new Map(hasRoomThreads
    ? (db.prepare("SELECT thread_id, kind FROM room_threads").all() as Array<{ thread_id: string; kind: RoomThreadKind }>).map((row) => [row.thread_id, row.kind])
    : []);
  return {
    firstBootAt: firstBoot.at === null ? null : Number(firstBoot.at),
    tiers: meta ? JSON.parse(meta.tiers_json) as string[] : [],
    // A hattera.db from before 0031 has no target.
    premiumTargetShare: meta?.premium_target_share ?? null,
    pool,
    runs,
    independentlyReviewed: new Set(runs.filter((run) => run.reviewState === "passed" && independentlyReviewed(db, store, run)).map((run) => run.id)),
    firstReasons,
    decisions,
    limitErrors,
    botRoles,
    leadBots: roles.get(LEAD_ROLE, context)?.bots ?? [],
    threadKinds,
    durability: readDurabilityRecords(db),
    assurance: readAssuranceRecords(db),
    match: readMatchFacts(db),
  };
}

// ── Room turn prompt size (milestone M1b-C) ────────────────────────────

/** Nearest rank: the smallest value that at least `fraction` of the values
 * do not exceed. `sorted` is ascending and not empty. */
function nearestRank(sorted: readonly number[], fraction: number): number {
  return sorted[Math.max(0, Math.ceil(fraction * sorted.length) - 1)]!;
}

function bytesOf(values: readonly number[]): ReportBytes | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return { median: nearestRank(sorted, 0.5), p90: nearestRank(sorted, 0.9) };
}

interface RoomTurn {
  row: UsageRow;
  threadId: string;
  kind: RoomThreadKind;
}

/** Consecutive turns of one bot in one thread, each against the one before. */
function prefixReuse(turns: readonly RoomTurn[]): ReportPrefixReuse {
  const last = new Map<string, RoomTurn>();
  let pairs = 0;
  let sameStable = 0;
  let notMeasured = 0;
  for (const turn of turns) {
    const key = JSON.stringify([turn.threadId, turn.row.botId]);
    const previous = last.get(key);
    last.set(key, turn);
    if (!previous) continue;
    const before = previous.row.promptBytes?.stableHash;
    const after = turn.row.promptBytes?.stableHash;
    if (before === undefined || after === undefined) {
      notMeasured += 1;
      continue;
    }
    pairs += 1;
    if (before === after) sameStable += 1;
  }
  return { pairs, sameStable, share: pairs ? sameStable / pairs : null, notMeasured };
}

/**
 * Room turns' prompt bytes over the rows given (already in the window). A
 * row is a room turn when its run is a room_turn run, or when it recorded
 * the turn text's bytes, which only a room turn writes (1b-06). A room turn
 * whose row has neither (spine off, written before 1b-06) cannot be told
 * from a direct turn and is not counted. Its thread's kind is room_threads'
 * record, an overview without one.
 */
export function roomTurnPromptSize(rows: readonly UsageRow[], runsById: ReadonlyMap<string, Run>, threadKinds: ReadonlyMap<string, RoomThreadKind>): ReportRoomTurns {
  const turns: RoomTurn[] = [];
  for (const row of rows) {
    const run = row.runId ? runsById.get(row.runId) : undefined;
    const roomRun = run?.kind === "room_turn" ? run : undefined;
    if (!roomRun && row.promptBytes?.turn === undefined) continue;
    const threadId = roomRun?.threadId ?? row.threadId;
    turns.push({ row, threadId, kind: threadKinds.get(threadId) ?? "overview" });
  }
  // By when each was booked; the ledger's order breaks ties.
  const ordered = turns.map((turn, index) => ({ turn, index, at: Date.parse(turn.row.at) }))
    .sort((a, b) => a.at - b.at || a.index - b.index).map(({ turn }) => turn);
  const counts = (group: readonly RoomTurn[]) => {
    const measured = group.filter((turn) => turn.row.promptBytes?.turn !== undefined).length;
    return { turns: group.length, measured, notMeasured: group.length - measured };
  };
  return {
    ...counts(ordered),
    byKind: ROOM_THREAD_KINDS.map((kind) => {
      const group = ordered.filter((turn) => turn.kind === kind);
      const measured = group.flatMap(({ row }) => (row.promptBytes?.turn === undefined ? [] : [row.promptBytes]));
      return {
        kind,
        ...counts(group),
        totalBytes: bytesOf(measured.map((bytes) => bytes.stable + bytes.volatile + bytes.turn!)),
        turnBytes: bytesOf(measured.map((bytes) => bytes.turn!)),
        reuse: prefixReuse(group),
      };
    }),
    reuse: prefixReuse(ordered),
  };
}

// ── The report ─────────────────────────────────────────────────────────

/** retry.ts's class for a used-up subscription window. */
const QUOTA_CLASS: Extract<TerminalReason, "quota"> = "quota";
const ENDED = new Set<Run["status"]>(["succeeded", "failed", "cancelled", "interrupted"]);

function resultStatusOf(run: Run): string | null {
  const status = (run.result as { status?: unknown } | null)?.status;
  return typeof status === "string" ? status : null;
}

const outcomeOf = (run: Run): ReportOutcome => ({ status: run.status, failureClass: run.failureClass, resultStatus: resultStatusOf(run) });
/** Its work changed what judges it, did not pass what it started with, and no independent review passed since:
 * nothing says whether it is good. */
const untoldIn = (reviewed: ReadonlySet<string>) => (run: Run) => run.status === "succeeded" && !(run.reviewState === "passed" && reviewed.has(run.id)) && isUnsettled((run.result as DelegatedResult | null)?.checkState);

function success(firstTries: readonly Run[], noVerdict: (run: Run) => boolean): ReportSuccess {
  const firstTryDone = (run: Run) => run.status === "succeeded" && resultStatusOf(run) === "done" && !noVerdict(run);
  const finished = firstTries.filter((run) => ENDED.has(run.status));
  const done = finished.filter(firstTryDone).length;
  const untold = finished.filter(noVerdict).length;
  const told = finished.length - untold;
  return { briefs: firstTries.length, finished: finished.length, firstTryDone: done, noVerdict: untold, rate: told ? done / told : null };
}

const byRoleName = (a: string | null, b: string | null) => (a === null ? 1 : 0) - (b === null ? 1 : 0) || (a ?? "").localeCompare(b ?? "");

/**
 * The report over `window`. `usage` may hold rows outside it; they are left
 * out here. `leadBots` replaces the lead role's bots (the script's
 * --lead-bot).
 */
export function computeRoutingReport(records: HdbRecords, usage: readonly UsageRow[], window: ReportWindow, options: { leadBots?: readonly string[] } = {}): RoutingReportResponse {
  const { tiers } = records;
  const noVerdict = untoldIn(records.independentlyReviewed);
  const premiumTier = tiers.at(-1) ?? null;
  const leadBots = [...(options.leadBots ?? records.leadBots)];
  const leadIds = new Set(leadBots);
  const runsById = new Map(records.runs.map((run) => [run.id, run]));

  /** Tier and vendor as the run's decision recorded them, else as the pool
   * has them now; null when neither knows. */
  const facts = (run: Run): { tier: string | null; vendor: string | null } => {
    const decision = run.routeDecisionId ? records.decisions.get(run.routeDecisionId) : undefined;
    if (decision) return { tier: decision.chosen.tier ?? decision.chosen.level, vendor: decision.chosen.vendor };
    const entry = records.pool.find((item) => item.instanceId === run.requested.instanceId && item.model === run.requested.model && item.variant === (run.requested.variant ?? ""));
    return { tier: entry?.tier ?? null, vendor: entry?.vendor ?? null };
  };
  const selectionOf = (run: Run): ReportSelection => ({ instanceId: run.requested.instanceId, model: run.requested.model, variant: run.requested.variant ?? "", tier: facts(run).tier });

  /** A usage row's role: its run's, else the lead's for a lead bot, else the
   * one role the owner bound the bot to; null otherwise. */
  const roleOfRow = (row: UsageRow): string | null => {
    const run = row.runId ? runsById.get(row.runId) : undefined;
    if (run) return run.roleId;
    if (leadIds.has(row.botId)) return LEAD_ROLE;
    const bound = records.botRoles.get(row.botId) ?? [];
    return bound.length === 1 ? bound[0]! : null;
  };
  /** A usage row's vendor: its run's, else the pool's for the model on that
   * engine instance when every entry of it agrees; null (unknown) otherwise. */
  const vendorOfRow = (row: UsageRow): string | null => {
    const run = row.runId ? runsById.get(row.runId) : undefined;
    if (run) return facts(run).vendor;
    const vendors = new Set(records.pool.filter((entry) => entry.instanceId === row.instanceId && entry.model === row.model).map((entry) => entry.vendor));
    return vendors.size === 1 ? [...vendors][0]! : null;
  };

  const rows = usage.filter((row) => inWindow(Date.parse(row.at), window));
  const runs = records.runs.filter((run) => inWindow(run.createdAt, window));
  const delegations = runs.filter((run) => run.kind === "delegation");
  const firstTries = delegations.filter((run) => run.id === run.rootRunId);

  // Metric 4, exact.
  const weeks = new Map<string, { week: string; quotaLimitErrors: number; quotaFailedRuns: number }>();
  const week = (at: number) => {
    const key = weekOf(at);
    if (!weeks.has(key)) weeks.set(key, { week: key, quotaLimitErrors: 0, quotaFailedRuns: 0 });
    return weeks.get(key)!;
  };
  for (const at of records.limitErrors) if (inWindow(at, window)) week(at).quotaLimitErrors += 1;
  for (const run of records.runs) if (run.failureClass === QUOTA_CLASS && inWindow(run.updatedAt, window)) week(run.updatedAt).quotaFailedRuns += 1;

  // Runs per role per tier.
  const cells = new Map<string, ReportRoleTier>();
  for (const run of runs) {
    const tier = facts(run).tier;
    const key = JSON.stringify([run.roleId, tier]);
    const cell = cells.get(key) ?? { roleId: run.roleId, tier, runs: 0, succeeded: 0, noVerdict: 0, failed: 0, other: 0 };
    cell.runs += 1;
    if (noVerdict(run)) cell.noVerdict += 1;
    else if (run.status === "succeeded") cell.succeeded += 1;
    else if (run.status === "failed") cell.failed += 1;
    else cell.other += 1;
    cells.set(key, cell);
  }
  // Runs from before levels by their tier, then the later ones by level.
  const places: readonly string[] = [...tiers, ...LEVELS];
  const tierOrder = (tier: string | null) => (tier === null || !places.includes(tier) ? places.length : places.indexOf(tier));
  const runsByRoleTier = [...cells.values()].sort((a, b) => byRoleName(a.roleId, b.roleId) || tierOrder(a.tier) - tierOrder(b.tier) || (a.tier ?? "").localeCompare(b.tier ?? ""));

  const premiumRuns: ReportPremiumRun[] = premiumTier === null ? [] : runs.filter((run) => facts(run).tier === premiumTier).map((run) => {
    const decision = run.routeDecisionId ? records.decisions.get(run.routeDecisionId) : undefined;
    return {
      runId: run.id,
      roleId: run.roleId,
      botId: run.botId,
      selection: selectionOf(run),
      selectionSource: run.selectionSource,
      reason: decision?.reason ?? records.firstReasons.get(run.id) ?? null,
      createdAt: run.createdAt,
      ...outcomeOf(run),
    };
  });

  // The owner's target beside what happened; nothing recalibrates routing
  // from it yet (S1).
  const premiumDelegations = premiumTier === null ? 0 : delegations.filter((run) => facts(run).tier === premiumTier).length;
  const premiumShare: RoutingReportResponse["premiumShare"] = {
    target: records.premiumTargetShare, premiumRuns: premiumDelegations, runs: delegations.length,
    share: delegations.length ? premiumDelegations / delegations.length : null, recalibration: "not-built",
  };

  const decisions = [...records.decisions.values()].filter((decision) => inWindow(decision.decidedAt, window)).sort((a, b) => a.decidedAt - b.decidedAt);
  const overridden: ReportOverride[] = decisions.filter((decision) => decision.chosenBy === "lead-override").map((decision) => {
    const top = decision.candidates.find((candidate) => candidate.rank === 1);
    const run = records.runs.find((candidate) => candidate.routeDecisionId === decision.id);
    return {
      decisionId: decision.id,
      roleId: decision.roleId,
      decidedAt: decision.decidedAt,
      chosen: { instanceId: decision.chosen.instanceId, model: decision.chosen.model, variant: decision.chosen.variant, tier: decision.chosen.tier ?? decision.chosen.level },
      top: top ? { ...top.key, tier: top.tier ?? top.level } : null,
      // An override always carries one (route_decisions CHECK).
      reason: decision.reason ?? "",
      runId: run?.id ?? null,
      outcome: run ? outcomeOf(run) : null,
    };
  });

  const byRole = new Map<string | null, UsageRow[]>();
  for (const row of rows) {
    const role = roleOfRow(row);
    byRole.set(role, [...(byRole.get(role) ?? []), row]);
  }
  const vendorShare = [...byRole].sort(([roleA, rowsA], [roleB, rowsB]) => rowsB.length - rowsA.length || byRoleName(roleA, roleB))
    .map(([roleId, roleRows]) => ({
      roleId,
      total: { turns: roleRows.length, tokens: sum(roleRows.map(tokensOf)) },
      vendors: shares(roleRows, vendorOfRow).map(({ key, ...figures }) => ({ vendor: key, ...figures })),
    }));

  const firstTriesByRole = new Map<string | null, Run[]>();
  for (const run of firstTries) firstTriesByRole.set(run.roleId, [...(firstTriesByRole.get(run.roleId) ?? []), run]);

  return {
    window,
    tiers: [...tiers],
    premiumTier,
    leadBots,
    leadPrefix: (({ leadTurns, turnsWithPromptBytes, meanStableBytes, meanStableTokens }) => ({ leadTurns, turnsWithPromptBytes, meanStableBytes, meanStableTokens }))(
      leadPrefixFigures(rows.filter((row) => leadIds.has(row.botId))),
    ),
    delegations: { runs: delegations.length, briefs: firstTries.length },
    limits: [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week)),
    runsByRoleTier,
    premiumRuns,
    premiumShare,
    overrides: { decisions: decisions.length, overridden },
    vendorShare,
    workerSuccess: {
      ...success(firstTries, noVerdict),
      byRole: [...firstTriesByRole].sort(([a], [b]) => byRoleName(a, b)).map(([roleId, roleRuns]) => ({ roleId, ...success(roleRuns, noVerdict) })),
    },
    roomTurns: roomTurnPromptSize(rows, runsById, records.threadKinds),
    durability: computeDurability(records.durability, records.runs, window),
    assurance: computeAssurance(records.assurance, records.runs, rows, window),
    modelRecord: modelRecord(matchRecord(runs, records.match), records.match),
  };
}
