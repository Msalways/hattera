#!/usr/bin/env -S node --experimental-strip-types
// Baseline measurement for Hattera v2 phase 1 (slice P1-00): the four
// numbers the owner asked to compare before and after the routing spine.
//
//   pnpm measure:routing <data folder> [--factory <software-factory>] [--lead-bot <id or name>]... [--json]
//
// Strictly read-only. It is meant to run on a COPY of a data folder, and it
// never writes into the folder it is given: usage JSONL and bots.json are
// read with readFileSync, and messages.db is copied (with its -wal file) to
// a temporary folder elsewhere and opened there, because SQLite may write a
// -shm or -wal file beside any database it opens, even read-only.
//
// What each metric is, and where its limits are, is printed with the report.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

import { readUsage, type UsageRow } from "../server/usage-ledger.ts";
import { failedTurnCause } from "../shared/failed-turn.ts";

export class MeasureRoutingError extends Error {}

export interface MeasureOptions {
  dataDir: string;
  /** A software-factory checkout; its lead's required reading is measured. */
  factoryDir?: string;
  /** Ids or names of the bots to treat as the lead. */
  leadBots?: string[];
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
}

/** The four tools that hand work to another bot or thread
 * (server/drivers/agents-catalog.ts). ask_bot is a consultation, and its raw
 * tool row is not even stored (server/runtime.ts, item.started). */
export const DISPATCH_TOOLS = ["delegate_bot", "coordinate_bots", "send_to_bot", "start_thread"] as const;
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

  const bots = readBots(dataDir);
  const lead = resolveLead(bots, options.leadBots ?? []);
  const leadIds = new Set(lead.bots.map((bot) => bot.id));
  const { rows, months } = readAllUsage(dataDir);
  const leadRows = rows.filter((row) => leadIds.has(row.botId));
  const transcripts = readTranscripts(dataDir);

  return {
    dataDir,
    lead,
    usage: { rows: rows.length, months, first: rows[0]?.at ?? null, last: rows.at(-1)?.at ?? null },
    leadPrefix: leadPrefix(leadRows, options.factoryDir),
    dispatch: dispatchCost(leadRows, leadIds, threadOwners(bots, rows), transcripts),
    vendorShare: vendorShare(rows, bots, leadIds),
    limits: { transcripts: transcripts !== null, approximate: true, weeks: limitHits(transcripts ?? []) },
  };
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

/** The activity and compaction rows of messages.db, every branch included
 * (a rewound branch still spent its tokens). Null when there is no database. */
function readTranscripts(dataDir: string): TranscriptRow[] | null {
  const source = join(dataDir, "messages.db");
  if (!existsSync(source)) return null;
  const scratch = mkdtempSync(join(tmpdir(), "measure-routing-"));
  try {
    const copy = join(scratch, "messages.db");
    copyFileSync(source, copy);
    // Rows not yet checkpointed live in the -wal file; SQLite replays it
    // when it opens the copy. The -shm index is rebuilt, never copied.
    if (existsSync(`${source}-wal`)) copyFileSync(`${source}-wal`, `${copy}-wal`);
    const db = new DatabaseSync(copy);
    try {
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
    } finally {
      db.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const tokensOf = (row: UsageRow) => row.input + row.output;

function leadPrefix(leadRows: UsageRow[], factoryDir: string | undefined): RoutingReport["leadPrefix"] {
  const withBytes = leadRows.filter((row) => row.promptBytes);
  const stable = sum(withBytes.map((row) => row.promptBytes!.stable));
  const meanStableBytes = withBytes.length ? stable / withBytes.length : null;
  const meanStableTokens = meanStableBytes === null ? null : meanStableBytes / 4;
  const factory = factoryDir ? factoryReading(factoryDir) : null;
  const factoryTokens = factory ? factory.totalBytes / 4 : null;
  return {
    leadTurns: leadRows.length,
    turnsWithPromptBytes: withBytes.length,
    stableBytesTotal: stable,
    volatileBytesTotal: sum(withBytes.map((row) => row.promptBytes!.volatile)),
    meanStableBytes,
    meanStableTokens,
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
  const byEngine = new Map<string, UsageRow[]>();
  for (const row of rows) byEngine.set(row.driverKind, [...(byEngine.get(row.driverKind) ?? []), row]);
  const allTokens = sum(rows.map(tokensOf));
  return [...byEngine].map(([driverKind, engineRows]) => {
    const tokens = sum(engineRows.map(tokensOf));
    return {
      driverKind,
      turns: engineRows.length,
      input: sum(engineRows.map((row) => row.input)),
      output: sum(engineRows.map((row) => row.output)),
      cachedInput: sum(engineRows.map((row) => row.cachedInput ?? 0)),
      tokens,
      turnShare: engineRows.length / rows.length,
      tokenShare: allTokens ? tokens / allTokens : 0,
    };
  }).sort((a, b) => b.turns - a.turns || a.driverKind.localeCompare(b.driverKind));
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

/** The Monday (UTC) that starts the week of a moment, as YYYY-MM-DD. */
function weekOf(at: number): string {
  const day = new Date(at);
  const monday = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() - ((day.getUTCDay() + 6) % 7));
  return new Date(monday).toISOString().slice(0, 10);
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
    "# Hattera routing baseline",
    "",
    `Data folder: \`${report.dataDir}\``,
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
  return lines.join("\n");
}

const USAGE = "Usage: pnpm measure:routing <data folder> [--factory <software-factory checkout>] [--lead-bot <id or name>]... [--json]";

export function runCli(argv: string[]): { code: number; stdout: string; stderr: string } {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { factory: { type: "string" }, "lead-bot": { type: "string", multiple: true }, json: { type: "boolean" }, help: { type: "boolean" } },
    });
  } catch (error) {
    return { code: 2, stdout: "", stderr: `${error instanceof Error ? error.message : String(error)}\n${USAGE}\n` };
  }
  if (parsed.values.help) return { code: 0, stdout: `${USAGE}\n`, stderr: "" };
  if (parsed.positionals.length !== 1) return { code: 2, stdout: "", stderr: `Give exactly one data folder (a copy, never the live one).\n${USAGE}\n` };
  try {
    const report = measureRouting({ dataDir: parsed.positionals[0], factoryDir: parsed.values.factory, leadBots: parsed.values["lead-bot"] });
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

