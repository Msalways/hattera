#!/usr/bin/env -S node --experimental-strip-types
// Routing measurement for Hattera v2 phase 1: the four numbers the owner
// asked to compare before and after the routing spine (P1-00, the baseline),
// and, when the folder has a hattera.db, the routing report over a window
// (P1-25: exact quota limit hits, runs per role and tier, premium runs,
// lead overrides, vendor share per role, first-try done per brief, how models did, room
// turn prompt size per thread kind; P2-25: restarts and workspaces). The
// report's maths is
// server/routing/report.ts, which GET /api/routing/report uses as well.
//
//   pnpm measure:routing <data folder> [--factory <software-factory>] [--lead-bot <id or name>]... [--since <date>] [--until <date>] [--json]
//
// Strictly read-only. It is meant to run on a COPY of a data folder, and it
// never writes into the folder it is given: usage JSONL and bots.json are
// read with readFileSync, and messages.db and hattera.db are copied (with
// their -wal files) to a temporary folder elsewhere and opened there,
// because SQLite may write a -shm or -wal file beside any database it opens,
// even read-only.
//
// What each metric is, and where its limits are, is printed with the report.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, posix, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import {
  computeRoutingReport, leadPrefixFigures, parseReportTime, readHdbRecords, reportWindow, shares, sum, tokensOf, weekOf,
} from "../server/routing/report.ts";
import { readUsage, type UsageRow } from "../server/usage-ledger.ts";
import { failedTurnCause } from "../shared/failed-turn.ts";
import type {
  ReportAssurance, ReportBytes, ReportChainEnds, ReportDurability, ReportDurabilityGap, ReportDurations, ReportFindings, ReportModelRecord, ReportPrefixReuse, ReportRiskShare, ReportRoomTurns,
  ReportSelection, ReportSpend, ReportWindow, RoutingReportResponse,
} from "../shared/routing.ts";

export class MeasureRoutingError extends Error {}

export interface MeasureOptions {
  dataDir: string;
  /** A software-factory checkout; its lead's required reading is measured. */
  factoryDir?: string;
  /** Ids or names of the bots to treat as the lead. */
  leadBots?: string[];
  /** Window bounds, ms since the epoch, inclusive. Without them the
   * baseline metrics read every record, and the routing report starts at
   * hattera.db's first boot. */
  since?: number;
  until?: number;
}

interface BotRecord {
  id: string;
  name: string;
  title?: string;
  threadId?: string;
  chiefOfStaff?: boolean;
  installedPackage?: { agentKey?: string };
  tasks?: Array<{ threadId?: string }>;
}

export interface EngineShare {
  driverKind: string;
  turns: number;
  input: number;
  output: number;
  cachedInput: number;
  tokens: number;
  turnShare: number;
  tokenShare: number;
}

export interface FactoryReading {
  leadFile: string;
  files: Array<{ path: string; bytes: number }>;
  missing: string[];
  totalBytes: number;
}

export interface WeekLimits {
  week: string;
  harnessCompactions: number;
  engineCompactions: number;
  contextFailures: number;
  quotaFailures: number;
}

export interface RoutingReport {
  dataDir: string;
  /** The window the baseline metrics were read over; null when they read
   * every record. */
  window: { since: number | null; until: number | null } | null;
  lead: { source: "flag" | "chiefOfStaff"; bots: Array<{ id: string; name: string }> };
  usage: { rows: number; months: string[]; first: string | null; last: string | null };
  leadPrefix: {
    leadTurns: number;
    turnsWithPromptBytes: number;
    stableBytesTotal: number;
    volatileBytesTotal: number;
    meanStableBytes: number | null;
    meanStableTokens: number | null;
    factory: FactoryReading | null;
    factoryTokens: number | null;
    prefixTokens: number | null;
  };
  dispatch: {
    transcripts: boolean;
    toolNames: string[];
    leadTurns: number;
    leadTokens: number;
    dispatches: number;
    unbookedDispatches: number;
    attributedTokens: number;
    tokensAfterLastDispatch: number;
    perDispatch: number[];
    meanTokensPerDispatch: number | null;
    medianTokensPerDispatch: number | null;
  };
  vendorShare: {
    byBot: Array<{ botId: string; botName: string; role: string; engines: EngineShare[] }>;
    byRole: Array<{ role: string; engines: EngineShare[] }>;
  };
  limits: { transcripts: boolean; approximate: true; weeks: WeekLimits[] };
  /** The routing report (P1-25), when the folder has a hattera.db. */
  routing: RoutingReportResponse | null;
}

/** The tools that hand work to another bot or thread
 * (server/drivers/agents-catalog.ts): v1's four and v2's `delegate`. ask_bot
 * is a consultation, and its raw tool row is not even stored
 * (server/runtime.ts, item.started). */
export const DISPATCH_TOOLS = ["delegate_bot", "coordinate_bots", "send_to_bot", "start_thread", "delegate"] as const;
// Claude names an MCP tool mcp__<server>__<tool>, Codex stores the bare
// tool name, ACP agents vary; a separator or the start must precede it.
const DISPATCH_PATTERN = new RegExp(`(?:^|[_./:\\s])(?:${DISPATCH_TOOLS.join("|")})$`);

// Failure rows carry free text only (v1 stores no failure class), so these
// are matched against the cause of "error:" rows. Context is tested first:
// "context limit" must not read as a quota.
const CONTEXT_FAILURE = /prompt is too long|context (?:window|length|limit)|maximum context|too many tokens|input is too long|token limit/i;
const QUOTA_FAILURE = /usage limit|rate.?limit|quota|reached its|too many requests|\b429\b|credit balance|insufficient credits|out of credits/i;
const ENGINE_COMPACTION = /^context compaction started\b/;

export function measureRouting(options: MeasureOptions): RoutingReport {
  const dataDir = resolve(options.dataDir);
  if (!existsSync(dataDir)) throw new MeasureRoutingError(`The data folder ${dataDir} does not exist. Point the script at a copy of your data folder.`);
  if (!statSync(dataDir).isDirectory()) throw new MeasureRoutingError(`${dataDir} is not a folder.`);

  if (options.since !== undefined && options.until !== undefined && options.since > options.until) {
    throw new MeasureRoutingError("--since is after --until.");
  }

  const bots = readBots(dataDir);
  const lead = resolveLead(bots, options.leadBots ?? []);
  const leadIds = new Set(lead.bots.map((bot) => bot.id));
  const { rows: allRows, months } = readAllUsage(dataDir);
  const allTranscripts = readTranscripts(dataDir);
  const windowed = options.since !== undefined || options.until !== undefined;
  const within = (at: number) => (options.since === undefined || at >= options.since) && (options.until === undefined || at <= options.until);
  const rows = windowed ? allRows.filter((row) => within(Date.parse(row.at))) : allRows;
  const transcripts = windowed && allTranscripts ? allTranscripts.filter((row) => within(row.at)) : allTranscripts;
  const leadRows = rows.filter((row) => leadIds.has(row.botId));

  return {
    dataDir,
    window: windowed ? { since: options.since ?? null, until: options.until ?? null } : null,
    lead,
    usage: { rows: rows.length, months, first: rows[0]?.at ?? null, last: rows.at(-1)?.at ?? null },
    leadPrefix: leadPrefix(leadRows, options.factoryDir),
    dispatch: dispatchCost(leadRows, leadIds, threadOwners(bots, rows), transcripts),
    vendorShare: vendorShare(rows, bots, leadIds),
    limits: { transcripts: transcripts !== null, approximate: true, weeks: limitHits(transcripts ?? []) },
    routing: routingReport(dataDir, allRows, bots, lead, options),
  };
}

/** The routing report from a copy of hattera.db, or null when the folder
 * has none. A lead named with --lead-bot replaces the lead role's bots. */
function routingReport(dataDir: string, rows: UsageRow[], bots: BotRecord[], lead: RoutingReport["lead"], options: MeasureOptions): RoutingReportResponse | null {
  return withDatabaseCopy(join(dataDir, "hattera.db"), (db) => {
    const records = readHdbRecords(db, { chiefBotIds: bots.filter((bot) => bot.chiefOfStaff === true).map((bot) => bot.id) });
    const window = reportWindow({ since: options.since, until: options.until }, records.firstBootAt, Date.now());
    return computeRoutingReport(records, rows, window, lead.source === "flag" ? { leadBots: lead.bots.map((bot) => bot.id) } : {});
  });
}

function readBots(dataDir: string): BotRecord[] {
  const file = join(dataDir, "bots.json");
  if (!existsSync(file)) return [];
  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(parsed)) throw new MeasureRoutingError(`${file} is not a list of bots.`);
  return parsed.filter((bot): bot is BotRecord => typeof bot?.id === "string" && typeof bot?.name === "string");
}

/** v1 marks a team's coordinator with chiefOfStaff (shared/wire.ts WireBot);
 * there is one per sidebar section, so several can be leads at once. */
function resolveLead(bots: BotRecord[], named: string[]): RoutingReport["lead"] {
  const pick = (bot: BotRecord) => ({ id: bot.id, name: bot.name });
  if (named.length) {
    return {
      source: "flag",
      bots: named.map((wanted) => {
        const bot = bots.find((candidate) => candidate.id === wanted) ??
          bots.find((candidate) => candidate.name.toLowerCase() === wanted.toLowerCase());
        if (!bot) throw new MeasureRoutingError(`No bot with id or name "${wanted}" in bots.json. Bots: ${botList(bots)}.`);
        return pick(bot);
      }),
    };
  }
  const chiefs = bots.filter((bot) => bot.chiefOfStaff === true);
  if (!chiefs.length) {
    throw new MeasureRoutingError(`No bot is marked Chief of Staff, so the lead is unknown. Name it with --lead-bot <id or name>. Bots: ${botList(bots)}.`);
  }
  return { source: "chiefOfStaff", bots: chiefs.map(pick) };
}

const botList = (bots: BotRecord[]) => bots.map((bot) => `${bot.name} (${bot.id})`).join(", ") || "none";

/** Every usage row in every month file, oldest first, through the app's own
 * reader (server/usage-ledger.ts readUsage). */
function readAllUsage(dataDir: string): { rows: UsageRow[]; months: string[] } {
  const dir = join(dataDir, "usage");
  if (!existsSync(dir)) return { rows: [], months: [] };
  const months = readdirSync(dir).map((name) => /^(\d{4})-(\d{2})\.jsonl$/.exec(name)).filter((match) => match !== null)
    .map((match) => match[0].slice(0, 7)).sort();
  if (!months.length) return { rows: [], months };
  const [firstYear, firstMonth] = months[0].split("-").map(Number);
  const [lastYear, lastMonth] = months.at(-1)!.split("-").map(Number);
  const rows = readUsage(dataDir, {
    from: new Date(Date.UTC(firstYear, firstMonth - 1, 1)),
    to: new Date(Date.UTC(lastYear, lastMonth, 1) - 1),
  });
  return { rows: rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)), months };
}

interface TranscriptRow {
  threadId: string;
  at: number;
  kind: string;
  role: string;
  toolName?: string;
  fromBotId?: string;
  compactionBy?: string;
}

/** Opens a copy of a SQLite database in a temporary folder elsewhere, so
 * nothing is ever written beside the original. Null when it does not exist. */
function withDatabaseCopy<T>(source: string, read: (db: DatabaseSync) => T): T | null {
  if (!existsSync(source)) return null;
  const scratch = mkdtempSync(join(tmpdir(), "measure-routing-"));
  try {
    const copy = join(scratch, basename(source));
    copyFileSync(source, copy);
    // Rows not yet checkpointed live in the -wal file; SQLite replays it
    // when it opens the copy. The -shm index is rebuilt, never copied.
    if (existsSync(`${source}-wal`)) copyFileSync(`${source}-wal`, `${copy}-wal`);
    const db = new DatabaseSync(copy);
    try {
      return read(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The activity and compaction rows of messages.db, every branch included
 * (a rewound branch still spent its tokens). Null when there is no database. */
function readTranscripts(dataDir: string): TranscriptRow[] | null {
  return withDatabaseCopy(join(dataDir, "messages.db"), (db) => {
    const rows = db.prepare("SELECT thread_id, at, kind, role, json FROM messages WHERE kind IN ('activity', 'compaction') ORDER BY at")
      .all() as Array<{ thread_id: string; at: number; kind: string; role: string; json: string }>;
    return rows.map((row) => {
      const message = JSON.parse(row.json) as { tool?: { name?: unknown }; from?: { botId?: unknown }; compaction?: { by?: unknown } };
      return {
        threadId: row.thread_id,
        at: row.at,
        kind: row.kind,
        role: row.role,
        ...(typeof message.tool?.name === "string" ? { toolName: message.tool.name } : {}),
        ...(typeof message.from?.botId === "string" ? { fromBotId: message.from.botId } : {}),
        ...(typeof message.compaction?.by === "string" ? { compactionBy: message.compaction.by } : {}),
      };
    });
  });
}

function leadPrefix(leadRows: UsageRow[], factoryDir: string | undefined): RoutingReport["leadPrefix"] {
  const figures = leadPrefixFigures(leadRows);
  const { meanStableTokens } = figures;
  const factory = factoryDir ? factoryReading(factoryDir) : null;
  const factoryTokens = factory ? factory.totalBytes / 4 : null;
  return {
    ...figures,
    factory,
    factoryTokens,
    prefixTokens: meanStableTokens === null && factoryTokens === null ? null : (meanStableTokens ?? 0) + (factoryTokens ?? 0),
  };
}

/** The factory lead's required reading: hattera/agents/lead.md plus every
 * file its "Read ..." sentence names. A bare file name sits in the folder
 * of the last named path (lead.md says "Read shared/standards/x.md first,
 * then y.md, ..."); paths are relative to the factory root. */
export function factoryReading(factoryDir: string): FactoryReading {
  const root = resolve(factoryDir);
  const leadFile = "hattera/agents/lead.md";
  const leadPath = join(root, leadFile);
  if (!existsSync(leadPath)) throw new MeasureRoutingError(`${leadPath} does not exist. Point --factory at a software-factory checkout.`);
  const sentence = /\bRead\s+(.+?\.)(?=\s+[A-Z]|\s*$)/m.exec(readFileSync(leadPath, "utf8"))?.[1];
  if (!sentence) throw new MeasureRoutingError(`${leadPath} has no "Read ..." sentence naming the lead's required reading.`);
  const named: string[] = [];
  let folder = "";
  for (const [token] of sentence.matchAll(/[\w./-]+\.md\b/g)) {
    const path = token.includes("/") ? posix.normalize(token) : posix.join(folder, token);
    folder = posix.dirname(path);
    if (!named.includes(path)) named.push(path);
  }
  const files: FactoryReading["files"] = [];
  const missing: string[] = [];
  for (const path of [leadFile, ...named]) {
    const full = join(root, ...path.split("/"));
    if (existsSync(full)) files.push({ path, bytes: statSync(full).size });
    else missing.push(path);
  }
  return { leadFile, files, missing, totalBytes: sum(files.map((file) => file.bytes)) };
}

/** Which bot a transcript row belongs to: its speaker in a room, else the
 * bot whose thread it is (bots.json, or the only bot with usage there). */
function threadOwners(bots: BotRecord[], rows: UsageRow[]): Map<string, string> {
  const owners = new Map<string, string>();
  for (const bot of bots) {
    for (const threadId of [bot.threadId, ...(bot.tasks ?? []).map((task) => task.threadId)]) {
      if (threadId) owners.set(threadId, bot.id);
    }
  }
  const usageBots = new Map<string, Set<string>>();
  for (const row of rows) usageBots.set(row.threadId, (usageBots.get(row.threadId) ?? new Set()).add(row.botId));
  for (const [threadId, ids] of usageBots) if (!owners.has(threadId) && ids.size === 1) owners.set(threadId, [...ids][0]);
  return owners;
}

/** Usage is booked per settled turn and a turn carries no tool list, so a
 * dispatch is placed in the lead turn of its thread that settled next after
 * it. Walking each lead thread in order, the turns since the previous
 * dispatching turn, up to and including this one, are split evenly over
 * the dispatches in it. Turn-granular, not call-granular. */
function dispatchCost(leadRows: UsageRow[], leadIds: Set<string>, owners: Map<string, string>, transcripts: TranscriptRow[] | null): RoutingReport["dispatch"] {
  const calls = (transcripts ?? []).filter((row) =>
    row.kind === "activity" && row.toolName !== undefined && DISPATCH_PATTERN.test(row.toolName) &&
    leadIds.has(row.fromBotId ?? owners.get(row.threadId) ?? ""));
  const perDispatch: number[] = [];
  let unbooked = 0;
  let afterLast = 0;
  const threads = new Map<string, UsageRow[]>();
  for (const row of leadRows) threads.set(`${row.botId}|${row.threadId}`, [...(threads.get(`${row.botId}|${row.threadId}`) ?? []), row]);
  const callsByThread = new Map<string, number[]>();
  for (const call of calls) {
    const key = `${call.fromBotId ?? owners.get(call.threadId)}|${call.threadId}`;
    callsByThread.set(key, [...(callsByThread.get(key) ?? []), call.at]);
  }
  for (const [key, callTimes] of callsByThread) if (!threads.has(key)) unbooked += callTimes.length;
  for (const [key, turns] of threads) {
    const callTimes = callsByThread.get(key) ?? [];
    let pending = 0;
    let previous = Number.NEGATIVE_INFINITY;
    for (const turn of turns) {
      const settled = Date.parse(turn.at);
      const inTurn = callTimes.filter((time) => time > previous && time <= settled).length;
      pending += tokensOf(turn);
      if (inTurn) {
        for (let index = 0; index < inTurn; index += 1) perDispatch.push(pending / inTurn);
        pending = 0;
      }
      previous = settled;
    }
    afterLast += pending;
    unbooked += callTimes.filter((time) => time > previous).length;
  }
  const sorted = [...perDispatch].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return {
    transcripts: transcripts !== null,
    toolNames: [...DISPATCH_TOOLS],
    leadTurns: leadRows.length,
    leadTokens: sum(leadRows.map(tokensOf)),
    dispatches: perDispatch.length,
    unbookedDispatches: unbooked,
    attributedTokens: sum(perDispatch),
    tokensAfterLastDispatch: afterLast,
    perDispatch,
    meanTokensPerDispatch: perDispatch.length ? sum(perDispatch) / perDispatch.length : null,
    medianTokensPerDispatch: !sorted.length ? null : sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
  };
}

/** v1 has no role records. A lead is "lead"; otherwise the bot's key in
 * the package it came from, else its free-text title. */
function roleOf(bot: BotRecord | undefined, leadIds: Set<string>): string {
  if (!bot) return "(bot not in bots.json)";
  if (leadIds.has(bot.id)) return "lead";
  return bot.installedPackage?.agentKey || bot.title?.trim() || "(no role)";
}

function engineShares(rows: UsageRow[]): EngineShare[] {
  return shares(rows, (row) => row.driverKind).map(({ key, ...figures }) => ({ driverKind: key, ...figures }));
}

function vendorShare(rows: UsageRow[], bots: BotRecord[], leadIds: Set<string>): RoutingReport["vendorShare"] {
  const botsById = new Map(bots.map((bot) => [bot.id, bot]));
  const byBot = new Map<string, UsageRow[]>();
  for (const row of rows) byBot.set(row.botId, [...(byBot.get(row.botId) ?? []), row]);
  const perBot = [...byBot].map(([botId, botRows]) => ({
    botId,
    botName: botsById.get(botId)?.name ?? botRows.at(-1)!.botName,
    role: roleOf(botsById.get(botId), leadIds),
    engines: engineShares(botRows),
    rows: botRows,
  })).sort((a, b) => b.rows.length - a.rows.length || a.botId.localeCompare(b.botId));
  const byRole = new Map<string, UsageRow[]>();
  for (const bot of perBot) byRole.set(bot.role, [...(byRole.get(bot.role) ?? []), ...bot.rows]);
  return {
    byBot: perBot.map(({ rows: _rows, ...bot }) => bot),
    byRole: [...byRole].sort(([roleA, rowsA], [roleB, rowsB]) => rowsB.length - rowsA.length || roleA.localeCompare(roleB))
      .map(([role, roleRows]) => ({ role, engines: engineShares(roleRows) })),
  };
}

/** Bot-side rows only: a person writing "usage limit" is not a hit. */
function limitHits(transcripts: TranscriptRow[]): WeekLimits[] {
  const weeks = new Map<string, WeekLimits>();
  const week = (at: number) => {
    const key = weekOf(at);
    if (!weeks.has(key)) weeks.set(key, { week: key, harnessCompactions: 0, engineCompactions: 0, contextFailures: 0, quotaFailures: 0 });
    return weeks.get(key)!;
  };
  for (const row of transcripts) {
    if (row.role !== "bot") continue;
    if (row.kind === "compaction") {
      week(row.at).harnessCompactions += 1;
      continue;
    }
    if (!row.toolName) continue;
    if (ENGINE_COMPACTION.test(row.toolName)) {
      week(row.at).engineCompactions += 1;
      continue;
    }
    const cause = failedTurnCause(row.toolName);
    if (cause === null) continue;
    if (CONTEXT_FAILURE.test(cause)) week(row.at).contextFailures += 1;
    else if (QUOTA_FAILURE.test(cause)) week(row.at).quotaFailures += 1;
  }
  return [...weeks.values()].sort((a, b) => a.week.localeCompare(b.week));
}

const integer = (value: number | null) => value === null ? "n/a" : Math.round(value).toLocaleString("en-US");
const percent = (value: number) => `${(value * 100).toFixed(1)}%`;

function engineTable(engines: EngineShare[]): string[] {
  return engines.map((engine) =>
    `| ${engine.driverKind} | ${engine.turns} | ${percent(engine.turnShare)} | ${integer(engine.input)} | ${integer(engine.output)} | ${integer(engine.cachedInput)} | ${percent(engine.tokenShare)} |`);
}

export function renderMarkdown(report: RoutingReport): string {
  const { leadPrefix: prefix, dispatch, vendorShare: share, limits } = report;
  const lines: string[] = [
    report.window || report.routing ? "# Hattera routing measurement" : "# Hattera routing baseline",
    "",
    `Data folder: \`${report.dataDir}\``,
    ...(report.window ? [`Window for metrics 1 to 4: ${moment(report.window.since) ?? "the first record"} to ${moment(report.window.until) ?? "the last record"} (--since, --until).`] : []),
    `Usage rows: ${report.usage.rows} (${report.usage.first ?? "none"} to ${report.usage.last ?? "none"}; months ${report.usage.months.join(", ") || "none"})`,
    `Lead: ${report.lead.bots.map((bot) => `${bot.name} (${bot.id})`).join(", ")}, ${report.lead.source === "flag" ? "named with --lead-bot" : "every bot marked Chief of Staff in bots.json"}.`,
    "",
    "## 1. Lead prefix tokens",
    "",
    `- Lead turns: ${prefix.leadTurns}; with prompt bytes recorded: ${prefix.turnsWithPromptBytes}`,
    `- Stable prompt bytes per lead turn (mean): ${integer(prefix.meanStableBytes)}, about ${integer(prefix.meanStableTokens)} tokens (bytes / 4)`,
    `- Volatile prompt bytes, all lead turns: ${integer(prefix.volatileBytesTotal)}`,
  ];
  if (prefix.factory) {
    lines.push(`- Factory lead required reading: ${integer(prefix.factory.totalBytes)} bytes, about ${integer(prefix.factoryTokens)} tokens`);
    for (const file of prefix.factory.files) lines.push(`  - \`${file.path}\`: ${integer(file.bytes)} bytes`);
    for (const path of prefix.factory.missing) lines.push(`  - \`${path}\`: MISSING, not counted`);
  } else {
    lines.push("- Factory lead required reading: not measured (no --factory given)");
  }
  lines.push(
    `- **Lead prefix tokens: ${integer(prefix.prefixTokens)}** (mean stable prompt tokens plus factory reading tokens)`,
    "",
    "Limits: prompt bytes are recorded only on turns where the server assembled a split prompt; other turns are left out of the mean. Bytes / 4 is a rough token estimate. The factory reading is what lead.md tells the lead to read, not proof it read it.",
    "",
    "## 2. Tokens per dispatch",
    "",
  );
  if (!dispatch.transcripts) lines.push("messages.db was not found, so no dispatch could be counted.", "");
  lines.push(
    `- Dispatch tools counted: ${dispatch.toolNames.map((name) => `\`${name}\``).join(", ")}`,
    `- Lead turns: ${dispatch.leadTurns}; lead tokens (input + output): ${integer(dispatch.leadTokens)}`,
    `- Dispatches inside a booked lead turn: ${dispatch.dispatches}; after the thread's last booked turn (not attributed): ${dispatch.unbookedDispatches}`,
    `- **Tokens per dispatch: mean ${integer(dispatch.meanTokensPerDispatch)}, median ${integer(dispatch.medianTokensPerDispatch)}**`,
    `- Lead tokens after a thread's last dispatch (not attributed): ${integer(dispatch.tokensAfterLastDispatch)}`,
    "",
    "Method (a turn-level proxy): usage is booked per turn and carries no tool list, so each dispatch tool row in a lead thread is placed in the lead turn of that thread that settled next. The lead's input plus output tokens of all turns since the previous dispatching turn, up to and including this one, are split evenly over the dispatches in it. Input as booked includes cached input on engines that report it that way. `ask_bot` is not counted: its raw tool row is not stored.",
    "",
    "## 3. Vendor share per role",
    "",
    "Engine family is the driver kind booked on each usage row. v1 has no role records: a lead bot is `lead`, any other bot's role is its package agent key, else its title.",
    "",
    "### Per role",
    "",
  );
  const header = ["| Engine | Turns | Turn share | Input | Output | Cached input | Token share |", "|---|---:|---:|---:|---:|---:|---:|"];
  for (const role of share.byRole) lines.push(`**${role.role}**`, "", ...header, ...engineTable(role.engines), "");
  lines.push("### Per bot", "");
  for (const bot of share.byBot) lines.push(`**${bot.botName}** (\`${bot.botId}\`, role ${bot.role})`, "", ...header, ...engineTable(bot.engines), "");
  lines.push("## 4. Context and quota limit hits per week (approximate)", "");
  if (!limits.transcripts) lines.push("messages.db was not found, so nothing could be counted.", "");
  lines.push(
    "| Week (Monday, UTC) | Harness compactions | Engine compactions | Context-limit failures | Quota failures |",
    "|---|---:|---:|---:|---:|",
    ...limits.weeks.map((week) => `| ${week.week} | ${week.harnessCompactions} | ${week.engineCompactions} | ${week.contextFailures} | ${week.quotaFailures} |`),
    "",
    "Approximate: v1 persists no failure class. Harness compactions are `compaction` transcript rows (the harness or a person folded the context). Engine compactions are the \"context compaction started\" rows Claude Code's hook writes; Codex and ACP engines compact without a stored notice and are not counted. Failures are bot-side `error:` rows whose text matches context-limit words (prompt is too long, context window or length, token limit) or, failing that, quota words (usage limit, rate limit, quota, reached its, 429, credits). A limit an engine sent as ordinary reply text is not counted.",
    "",
  );
  if (report.routing) lines.push(...renderRouting(report.routing));
  return lines.join("\n");
}

const moment = (at: number | null) => at === null ? null : new Date(at).toISOString();
const rate = (value: number | null) => value === null ? "n/a" : percent(value);
const roleName = (roleId: string | null) => roleId ?? "(no role)";
const tierName = (tier: string | null) => tier ?? "unknown";
const selectionName = (selection: ReportSelection) => `${selection.instanceId} · ${selection.model}${selection.variant ? ` (${selection.variant})` : ""}, tier ${tierName(selection.tier)}`;
const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s+/g, " ");

function windowText(window: ReportWindow): string {
  const start = window.since === null ? "the first record" : moment(window.since)!;
  const why = window.sinceSource === "given" ? "from --since" : window.sinceSource === "first_boot" ? "hattera.db's first boot, when the routing spine first ran" : "hattera.db records no boot";
  return `${start} (${why}) to ${moment(window.until)}`;
}

/** The routing report (P1-25): the same figures GET /api/routing/report gives. */
function renderRouting(routing: RoutingReportResponse): string[] {
  const lines = [
    "# Routing report (hattera.db)",
    "",
    `Window: ${windowText(routing.window)}. Runs and decisions count by when they were made, usage by when it was booked. A short window says little: about a month of use is needed before weekly figures settle.`,
    `Pool tiers, cheapest first: ${routing.tiers.join(", ") || "none"}; premium is the highest, ${routing.premiumTier ?? "none"}.`,
    `Lead bots (the lead role's, or --lead-bot): ${routing.leadBots.join(", ") || "none"}.`,
    "",
    "## R1. Lead prefix and dispatches",
    "",
    `- Lead turns in the window: ${routing.leadPrefix.leadTurns}; with prompt bytes recorded: ${routing.leadPrefix.turnsWithPromptBytes}`,
    `- Stable prompt bytes per lead turn (mean): ${integer(routing.leadPrefix.meanStableBytes)}, about ${integer(routing.leadPrefix.meanStableTokens)} tokens (bytes / 4; metric 1 adds the factory reading)`,
    `- Delegated runs: ${routing.delegations.runs}, of which first tries of a brief: ${routing.delegations.briefs} (exact; metric 2 above splits the lead's tokens over the dispatch tool calls)`,
    "",
    "## R2. Quota limit hits per week (exact)",
    "",
    "| Week (Monday, UTC) | Limit errors recorded | Runs failed with class quota |",
    "|---|---:|---:|",
    ...routing.limits.map((week) => `| ${week.week} | ${week.quotaLimitErrors} | ${week.quotaFailedRuns} |`),
    "",
    "Limit errors are the quota ledger's `limit_error` observations, one per turn whose error the classifier read as quota, delegated or not. Runs failed with class quota are delegated runs whose `failure_class` is `quota`, by when they ended. hattera.db records no context-limit class: context limits and compactions stay approximate (metric 4).",
    "",
    "## R3. Runs per role per tier",
    "",
    "| Role | Tier | Runs | Succeeded | Failed | Other |",
    "|---|---|---:|---:|---:|---:|",
    ...routing.runsByRoleTier.map((row) => `| ${roleName(row.roleId)} | ${tierName(row.tier)} | ${row.runs} | ${row.succeeded} | ${row.failed} | ${row.other} |`),
    "",
    "A run's tier is the one its route decision chose; a run without a decision takes its pool entry's tier now; unknown when neither exists. Other is queued, running, waiting, cancelled or interrupted.",
    "",
    `## R4. Premium runs (${routing.premiumTier ?? "no tier"})`,
    "",
  ];
  if (!routing.premiumRuns.length) lines.push("None in the window.", "");
  else {
    lines.push("| Run | Role | Selection | Chosen by | Reason | Status | Failure | Worker status |", "|---|---|---|---|---|---|---|---|");
    for (const run of routing.premiumRuns) {
      lines.push(`| \`${run.runId}\` | ${roleName(run.roleId)} | ${cell(selectionName(run.selection))} | ${run.selectionSource} | ${cell(run.reason ?? "none given")} | ${run.status} | ${run.failureClass ?? ""} | ${run.resultStatus ?? ""} |`);
    }
    lines.push("");
  }
  lines.push(
    "## R5. Lead overrides of the top candidate",
    "",
    `Route decisions in the window: ${routing.overrides.decisions}; the lead overrode the router's top candidate in ${routing.overrides.overridden.length}.`,
    "",
  );
  if (routing.overrides.overridden.length) {
    lines.push("| Decision | Role | Top candidate | Chosen | Reason | Run outcome |", "|---|---|---|---|---|---|");
    for (const item of routing.overrides.overridden) {
      const outcome = item.outcome ? `${item.outcome.status}${item.outcome.failureClass ? ` (${item.outcome.failureClass})` : ""}${item.outcome.resultStatus ? `, worker ${item.outcome.resultStatus}` : ""}` : "no run";
      lines.push(`| \`${item.decisionId}\` | ${item.roleId} | ${item.top ? cell(selectionName(item.top)) : "none"} | ${cell(selectionName(item.chosen))} | ${cell(item.reason)} | ${outcome} |`);
    }
    lines.push("");
  }
  lines.push(
    "## R6. Vendor share per role",
    "",
    "Usage turns and tokens (input + output) booked in the window. A row's role is its run's, else `lead` for a lead bot, else the one role the bot is bound to. Its vendor is what the pool's catalog recorded for the model; unknown when the catalog names none, never guessed from the engine.",
    "",
  );
  for (const role of routing.vendorShare) {
    lines.push(`**${roleName(role.roleId)}** (${role.total.turns} turns, ${integer(role.total.tokens)} tokens)`, "",
      "| Vendor | Turns | Turn share | Input | Output | Cached input | Token share |", "|---|---:|---:|---:|---:|---:|---:|",
      ...role.vendors.map((vendor) => `| ${vendor.vendor ?? "unknown"} | ${vendor.turns} | ${percent(vendor.turnShare)} | ${integer(vendor.input)} | ${integer(vendor.output)} | ${integer(vendor.cachedInput)} | ${percent(vendor.tokenShare)} |`),
      "");
  }
  const success = routing.workerSuccess;
  lines.push(
    "## R7. Workers that said done on the first try, per brief",
    "",
    `- Briefs (first tries of delegated work): ${success.briefs}; ended: ${success.finished}; the worker said done on the first try: ${success.firstTryDone};${success.noVerdict ? ` no verdict, their work changed its own checks: ${success.noVerdict};` : ""} **rate ${rate(success.rate)}**`,
    "",
    "| Role | Briefs | Ended | First-try done | Rate |",
    "|---|---:|---:|---:|---:|",
    ...success.byRole.map((role) => `| ${roleName(role.roleId)} | ${role.briefs} | ${role.finished} | ${role.firstTryDone} | ${rate(role.rate)} |`),
    "",
    "This is the worker's own word, not a check: R11 counts what was checked. A brief is a delegated run that starts its work (not a recovery or a re-delegation of earlier work). It counts as done on the first try when that run succeeded and the worker's submit_result status was `done`; partial or unstructured results, failures and re-delegations do not. The rate is over briefs that have ended.",
    "",
  );
  lines.push(...renderRoomTurns(routing.roomTurns), ...renderDurability(routing.durability), ...renderAssurance(routing.assurance), ...renderModels(routing.modelRecord));
  return lines;
}

/** The checked record per model and kind of work (match-record.ts). */
function renderModels(record: ReportModelRecord): string[] {
  return [
    "## R11. How models did",
    "",
    "Delegated work by what checked it: passed only when it left a change that the project's tests covered in full and passed on when Hattera ran them, or another bot on a model known to be another approved it, with nothing sent back. A record in name order, not a ranking.",
    "",
    `- ${record.testsKeptSince === null ? "No test results are kept with runs in this database" : `Test results are kept with runs since ${new Date(record.testsKeptSince).toISOString()}`}.`,
    `- ${record.ownChecksSeenSince === null ? "This database does not keep whether work was judged only by its own checks, nor which model each turn ran on, so nothing shows as passed" : `Whether work was judged only by its own checks, and which model each turn ran on, are kept since ${new Date(record.ownChecksSeenSince).toISOString()}; no older work shows as passed`}.`,
    `- Not in the table: ${record.underReview} still under review, ${record.notCounted} that say nothing about one model.`,
    "",
    "| Engine instance | Model that ran | Role | Project / component | Passed (by an independent review alone) | Failed | Blocked | Not checked (by reason) | Worker gave up | First | Last |",
    "|---|---|---|---|---:|---:|---:|---:|---:|---|---|",
    ...record.rows.map((row) => `| ${row.instanceId} | ${row.reportedModel ?? `not known (asked for ${row.requestedModel})`}${row.variant ? ` (${row.variant})` : ""} | ${roleName(row.roleId)} | ${row.place ? `${row.place.project} / ${row.place.component}` : "no work copy"} | ${row.passed} (${row.passedByReviewOnly}) | ${row.failed} | ${row.blocked} | ${row.notChecked}${row.notChecked ? ` (${Object.entries(row.notCheckedWhy).map(([why, count]) => `${why.replaceAll("_", " ")} ${count}`).join(", ")})` : ""} | ${row.workerFailed} | ${new Date(row.firstAt).toISOString()} | ${new Date(row.lastAt).toISOString()} |`),
    "",
  ];
}

const dollars = (value: number) => `$${value.toFixed(2)}`;
const spendCells = (spend: ReportSpend) =>
  `${spend.turns} | ${integer(spend.input)} | ${integer(spend.output)} | ${integer(spend.cachedInput)} | ${dollars(spend.costUsd)} | ${spend.unpricedTurns}`;
const findingsText = (found: ReportFindings) =>
  `${found.reviews} review(s) with a verdict, ${found.findings} finding(s) (${found.blocking} blocking, ${found.minor} minor, ${found.breaksBrief} breaking the brief, ${found.breaksFixedByAnswer} of them answered fixed; ${found.perReview === null ? "n/a" : found.perReview.toFixed(2)} per review); fates: fixed ${found.fates.fixed}, disputed ${found.fates.disputed}, accepted open ${found.fates.acceptedOpen}, still open ${found.fates.open}`;
const endsText = (ends: ReportChainEnds) =>
  `${ends.chains} chain(s): passed ${ends.passed}, blocked ${ends.blocked}, unreviewed ${ends.unreviewed}, still pending ${ends.pending}; accepted by the lead ${ends.acceptedByLead}, by the owner ${ends.acceptedByOwner}`;
const shareText = (level: ReportRiskShare | undefined) => (level
  ? `${level.runs} (${rate(level.share)}; lead ${level.sources.lead}, area ${level.sources.area}, owner ${level.sources.owner}, default ${level.sources.default}; with a reason ${level.withReason})`
  : "0");

/** Assurance routing (plan section 7): is checking paying for itself. */
function renderAssurance(figures: ReportAssurance): string[] {
  const lines = [
    "## R10. Is checking paying for itself (assurance routing)",
    "",
    "### Spend per step",
    "",
    "Usage rows of delegated runs, by the run's place in a review chain: its own work (executor), a review, or a rework a review asked for; a review the lead asked for itself outside a chain (a run on the reviewing role) is its own step, lead-asked review. A chain step carries its chain's risk. Dollars are the usage ledger's own cost (reported, or estimated from list prices); unpriced turns are left out of them, and subscription accounts meter $0, so read the tokens too.",
    "",
    "| Step | Risk | Turns | Input | Output | Cached input | Dollars | Unpriced turns |",
    "|---|---|---:|---:|---:|---:|---:|---:|",
    ...figures.spend.byStep.map((row) => `| ${row.step} | all | ${spendCells(row)} |`),
    ...figures.spend.byStepAndRisk.map((row) => `| ${row.step} | ${row.risk} | ${spendCells(row)} |`),
    "",
    "### Findings and their fates, per risk level",
    "",
    "Review chains started in the window, without the sampled ones (below).",
    "",
    ...figures.reviews.map((row) => `- **${row.risk}**: ${endsText(row.ends)}; ${findingsText(row)}`),
    "",
    "### Risk shares per project",
    "",
    "| Project | Runs | Low | Normal | High | Escaped (low / normal / high) |",
    "|---|---:|---|---|---|---|",
    ...figures.riskShares.map((project) => `| ${cell(project.project ?? "no project")} | ${project.runs} | ${project.levels.map(shareText).join(" | ")} | ${project.levels.map((level) => level.escaped).join(" / ")} |`),
    "",
  ];
  for (const project of figures.riskShares.filter((item) => item.lowReasons.shown.length)) {
    lines.push(`Low-risk reasons, ${project.project ?? "no project"} (newest first${project.lowReasons.more ? `, ${project.lowReasons.more} more not shown` : ""}):`,
      ...project.lowReasons.shown.map((item) => `- \`${item.runId}\`: ${cell(item.reason)}`), "");
  }
  const sampling = figures.sampling;
  lines.push(
    "### Escapes: defects found after delivery",
    "",
    "| Risk | Delivered | Escaped | By a later fix | Marked wrong by the owner | Rate |",
    "|---|---:|---:|---:|---:|---:|",
    ...figures.escapes.map((row) => `| ${row.risk} | ${row.delivered} | ${row.escaped} | ${row.byFix} | ${row.byOwner} | ${rate(row.rate)} |`),
    "",
    "A delivered run is a delegated run (not a review or a rework in a chain) created in the window that succeeded with work delivered; a review the lead asked for counts only when its result left a lasting change. It escaped when a later run marked as its fix (related_run with fixes_related) or the owner's mark names it; a fix or mark of one of its reworks counts for it. Each run counts once.",
    "",
    "### The low-risk sample (the control)",
    "",
    `- Rate in force: ${sampling.rate === 0 ? "off" : rate(sampling.rate)}; low-risk lasting results decided in the window: ${sampling.decided}, sampled ${sampling.sampled}${sampling.byRate.length ? ` (${sampling.byRate.map((row) => `at ${rate(row.rate)}: ${row.sampled} of ${row.decided}`).join("; ")})` : ""}`,
    `- Sampled reviews: ${endsText(sampling.ends)}`,
    `- Skipped samples (no reviewer): ${sampling.skipped}, ended unreviewed after waiting for the owner (counted in unreviewed above)`,
    `- ${findingsText(sampling.findings)}`,
    `- Their spend: ${sampling.spend.turns} turns, ${integer(sampling.spend.input)} input and ${integer(sampling.spend.output)} output tokens, ${dollars(sampling.spend.costUsd)} (${sampling.spend.unpricedTurns} unpriced)`,
    "",
    "Findings in the sampled reviews mean low risk is under-checked.",
    "",
  );
  return lines;
}

const minutes = (ms: number) => `${(ms / 60_000).toLocaleString("en-US", { maximumFractionDigits: 1 })} min`;
const durationsText = (value: ReportDurations | null) => (value === null ? "none" : `median ${minutes(value.median)}, p90 ${minutes(value.p90)}, longest ${minutes(value.max)}`);
const GAP_TEXT: Record<ReportDurabilityGap, string> = {
  "lease-wait-in-memory": "A run waiting for a workspace lease keeps its held-back turn in memory: a restart interrupts it (counted above) instead of resuming it.",
  "terminal-history-in-memory": "The workspace terminal's history lives in memory and is not in hattera.db.",
  "chat-worktrees-no-lease": "A chat's own worktree has no run and takes no lease: its writes never show as lease waits.",
  "workspace-state-not-history": "hattera.db keeps a workspace's current state, not its past ones: the workspace figures are where the workspaces made in the window stand now.",
};

/** Restarts and workspaces (P2-25). */
function renderDurability(figures: ReportDurability): string[] {
  const { interrupted, timers, outbox, leaseWaits: lease, workspaces, checks, cascades } = figures;
  const lines = ["## R9. Restarts and workspaces (phase 2)", ""];
  if (figures.missingTables.length) lines.push(`This hattera.db was written before these tables existed; what they would hold counts as none: ${figures.missingTables.join(", ")}.`, "");
  lines.push(
    `- Runs interrupted: ${interrupted.runs} (${interrupted.byReason.map((row) => `${row.reason} ${row.runs}`).join(", ") || "none"}); cut runs handed back once: ${interrupted.rerunOnce}; the lead told of ${interrupted.reportedToLead}, ${interrupted.reportDelivered} delivered`,
    `- Orphan engine processes found at boot: ${figures.orphanProcesses.reaped} reaped, ${figures.orphanProcesses.gone} already gone`,
    `- Timers fired: ${timers.fired}; late (more than ${minutes(timers.lateAfterMs)} after due): ${timers.late}; how late: ${durationsText(timers.lateBy)}`,
    `- Outbox rows: ${outbox.rows}; delivered ${outbox.delivered} (${outbox.firstTry} on the first try); retried ${outbox.retried} (${outbox.failedTries} failed tries); not delivered yet ${outbox.undelivered}`,
    `- Lease waits: ${lease.waits}; granted ${lease.granted}, left the line ${lease.left}, still waiting ${lease.waiting}; waited: ${durationsText(lease.waited)}`,
    `- Workspaces made: ${workspaces.created}; now merged ${workspaces.merged}, kept dirty ${workspaces.keptDirty}, kept for another reason ${workspaces.keptOther}, removed ${workspaces.removed}, failed ${workspaces.failed}, open ${workspaces.open}`,
    `- Cascade stops: ${cascades.stops}, naming ${cascades.runsStopped} runs stopped; runs cancelled through their parent: ${cascades.throughParent}`,
    `- run_checks commands: ${checks.runs}; passed ${checks.passed} (${rate(checks.rate)})`,
    "",
  );
  if (timers.byKind.length) {
    lines.push("| Timer kind | Fired | Late | Latest by |", "|---|---:|---:|---:|",
      ...timers.byKind.map((kind) => `| ${kind.kind} | ${kind.fired} | ${kind.late} | ${kind.maxLateMs === null ? "" : minutes(kind.maxLateMs)} |`), "");
  }
  if (checks.byRole.length) {
    lines.push("| Role | Checks | Passed | Pass rate |", "|---|---:|---:|---:|",
      ...checks.byRole.map((role) => `| ${roleName(role.roleId)} | ${role.runs} | ${role.passed} | ${rate(role.rate)} |`), "");
  }
  lines.push(
    "Interrupted runs count by when they ended; the rest by when they were made (outbox rows, workspaces, checks, lease waits), fired (timers) or found (processes). A check passed when it exited 0 within its time limit; its role is its run's. Merged counts a workspace removed with its branch, since removal needs the branch on the default or integration branch.",
    "",
    "Not counted here:",
    ...figures.gaps.map((gap) => `- ${GAP_TEXT[gap]}`),
    "",
  );
  return lines;
}

const reuseText = (reuse: ReportPrefixReuse) =>
  `${reuse.sameStable} of ${reuse.pairs} (${rate(reuse.share)})${reuse.notMeasured ? `, ${reuse.notMeasured} not measured` : ""}`;
const bytesText = (bytes: ReportBytes | null, key: keyof ReportBytes) => (bytes === null ? "not measured" : integer(bytes[key]));

/** Room turn prompt size (milestone M1b-C). */
function renderRoomTurns(room: ReportRoomTurns): string[] {
  return [
    "## R8. Room turn prompt size",
    "",
    `- Room turns in the window: ${room.turns}; measured (1b-06 and later): ${room.measured}; not measured (written before 1b-06): ${room.notMeasured}`,
    `- Same stable prefix as the bot's previous turn in the thread: ${reuseText(room.reuse)}`,
    "",
    "| Thread kind | Room turns | Not measured | Total bytes median | Total bytes p90 | Turn text median | Turn text p90 | Same stable prefix |",
    "|---|---:|---:|---:|---:|---:|---:|---|",
    ...room.byKind.map((kind) => `| ${kind.kind} | ${kind.turns} | ${kind.notMeasured} | ${bytesText(kind.totalBytes, "median")} | ${bytesText(kind.totalBytes, "p90")} | ${bytesText(kind.turnBytes, "median")} | ${bytesText(kind.turnBytes, "p90")} | ${reuseText(kind.reuse)} |`),
    "",
    "A room turn is a usage row whose run is a room turn, or that recorded the turn text's bytes (only a room turn does). Its thread kind is hattera.db's room_threads record; a thread with no record is an overview. Total bytes are the system prompt's stable and volatile halves plus the turn text; median and p90 by nearest rank over the measured turns. Rows written before 1b-06 recorded neither the turn text's bytes nor the stable half's hash: they count as not measured, never as zero. Same stable prefix compares each room turn with the same bot's previous one in the same thread, by the stable half's hash: equal means the cacheable prefix came back byte for byte.",
    "",
  ];
}

const USAGE = "Usage: pnpm measure:routing <data folder> [--factory <software-factory checkout>] [--lead-bot <id or name>]... [--since <date>] [--until <date>] [--json]";

/** A --since or --until value, or an error for the person. */
function windowBound(name: string, value: string | undefined): number | undefined | string {
  if (value === undefined) return undefined;
  return parseReportTime(value) ?? `--${name} takes a date or time (2026-12-01, 2026-12-01T09:00:00Z) or milliseconds since 1970, not "${value}".`;
}

export function runCli(argv: string[]): { code: number; stdout: string; stderr: string } {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        factory: { type: "string" }, "lead-bot": { type: "string", multiple: true }, since: { type: "string" }, until: { type: "string" },
        json: { type: "boolean" }, help: { type: "boolean" },
      },
    });
  } catch (error) {
    return { code: 2, stdout: "", stderr: `${error instanceof Error ? error.message : String(error)}\n${USAGE}\n` };
  }
  if (parsed.values.help) return { code: 0, stdout: `${USAGE}\n`, stderr: "" };
  if (parsed.positionals.length !== 1) return { code: 2, stdout: "", stderr: `Give exactly one data folder (a copy, never the live one).\n${USAGE}\n` };
  const since = windowBound("since", parsed.values.since);
  const until = windowBound("until", parsed.values.until);
  for (const bound of [since, until]) if (typeof bound === "string") return { code: 2, stdout: "", stderr: `${bound}\n${USAGE}\n` };
  try {
    const report = measureRouting({
      dataDir: parsed.positionals[0], factoryDir: parsed.values.factory, leadBots: parsed.values["lead-bot"],
      ...(typeof since === "number" ? { since } : {}), ...(typeof until === "number" ? { until } : {}),
    });
    return { code: 0, stdout: parsed.values.json ? `${JSON.stringify(report, null, 2)}\n` : renderMarkdown(report), stderr: "" };
  } catch (error) {
    if (error instanceof MeasureRoutingError) return { code: 2, stdout: "", stderr: `${error.message}\n` };
    throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = runCli(process.argv.slice(2));
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.code;
}

