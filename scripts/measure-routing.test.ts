// The baseline measurement (phase 1 slice P1-00) reads a copy of a data
// folder and must never change it. The fixture is written through the same
// code the app uses where that is cheap: usage rows through appendUsage,
// transcript rows through message-db's appendMessage (which writes into this
// test file's throwaway DATA_DIR, see server/testing/setup.ts). bots.json is
// written by hand: building it through Store would boot half the server.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";

import { DATA_DIR } from "../server/config.ts";
import { appendMessage, closeMessageDb } from "../server/message-db.ts";
import type { Message } from "../server/store.ts";
import { appendUsage, flushUsageLedger, type UsageRow } from "../server/usage-ledger.ts";
import { buildDurabilityFixture, DURABILITY_WINDOW, EXPECTED_DURABILITY } from "../server/testing/durability-report-fixture.ts";
import {
  ASSURANCE_WINDOW, buildReportFixture, expectedAssurance, EXPECTED_ROOM_TURNS, expectedReport, LEAD_BOT, ROOM_WINDOW, WINDOW, type ReportFixture,
} from "../server/testing/routing-report-fixture.ts";
import { failedTurnTool } from "../shared/failed-turn.ts";
import { MeasureRoutingError, measureRouting, renderMarkdown, runCli } from "./measure-routing.ts";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "measure-routing.ts");

const CLAUDE = { instanceId: "claude-main", driverKind: "claudeAgent", model: "claude-sonnet" };
const CODEX = { instanceId: "codex-main", driverKind: "codex", model: "gpt-5" };
const LEAD = { botId: "bot-lead", botName: "Atlas" };
const DEV = { botId: "bot-dev", botName: "Forge" };
const QA = { botId: "bot-qa", botName: "Vera" };

type Row = Omit<UsageRow, "costUsd" | "trigger"> & { costUsd?: number | null };
const row = (bot: typeof LEAD, engine: typeof CLAUDE, threadId: string, at: string, input: number, output: number,
  promptBytes?: { stable: number; volatile: number }): Row => ({
  ...bot, ...engine, threadId, at, input, output, ...(promptBytes ? { promptBytes } : {}),
});

// 20 rows: 8 lead, 7 dev, 5 qa; two engines; two UTC weeks (2026-11-02 and
// 2026-11-09 are Mondays).
const ROWS: Row[] = [
  row(LEAD, CLAUDE, "t-lead-1", "2026-11-02T10:00:00.000Z", 1000, 200, { stable: 8000, volatile: 400 }),
  row(LEAD, CLAUDE, "t-lead-1", "2026-11-02T10:10:00.000Z", 2000, 400, { stable: 8000, volatile: 800 }),
  row(LEAD, CLAUDE, "t-lead-1", "2026-11-02T10:20:00.000Z", 3000, 600, { stable: 8000, volatile: 0 }),
  row(LEAD, CLAUDE, "t-lead-1", "2026-11-02T10:30:00.000Z", 1500, 500, { stable: 8000, volatile: 400 }),
  row(LEAD, CODEX, "t-lead-2", "2026-11-10T09:00:00.000Z", 4000, 1000, { stable: 12000, volatile: 400 }),
  row(LEAD, CODEX, "t-lead-2", "2026-11-10T09:10:00.000Z", 2000, 0),
  row(LEAD, CLAUDE, "t-lead-2", "2026-11-10T09:20:00.000Z", 1000, 1000, { stable: 12000, volatile: 0 }),
  row(LEAD, CLAUDE, "t-lead-2", "2026-11-10T09:30:00.000Z", 600, 400, { stable: 14000, volatile: 0 }),
  row(DEV, CLAUDE, "t-dev", "2026-11-02T10:05:00.000Z", 500, 100),
  row(DEV, CLAUDE, "t-dev", "2026-11-02T10:15:00.000Z", 500, 100),
  row(DEV, CODEX, "t-dev", "2026-11-02T10:25:00.000Z", 1000, 200),
  row(DEV, CLAUDE, "t-dev", "2026-11-10T09:05:00.000Z", 700, 300),
  row(DEV, CODEX, "t-dev", "2026-11-10T09:15:00.000Z", 800, 200),
  row(DEV, CODEX, "t-dev", "2026-11-10T09:25:00.000Z", 200, 100),
  row(DEV, CLAUDE, "t-dev", "2026-11-10T09:35:00.000Z", 300, 100),
  row(QA, CODEX, "t-qa", "2026-11-03T08:00:00.000Z", 400, 100),
  row(QA, CODEX, "t-qa", "2026-11-03T08:10:00.000Z", 400, 100),
  row(QA, CODEX, "t-qa", "2026-11-03T08:20:00.000Z", 400, 100),
  row(QA, CODEX, "t-qa", "2026-11-11T08:00:00.000Z", 400, 100),
  row(QA, CODEX, "t-qa", "2026-11-11T08:10:00.000Z", 400, 100),
];

const BOTS = [
  { id: "bot-lead", name: "Atlas", title: "Chief", threadId: "t-lead-1", chiefOfStaff: true, modelSelection: { instanceId: "claude-main", model: "claude-sonnet" },
    tasks: [{ threadId: "t-lead-1", title: "One" }, { threadId: "t-lead-2", title: "Two" }] },
  { id: "bot-dev", name: "Forge", title: "Developer", threadId: "t-dev", modelSelection: { instanceId: "claude-main", model: "claude-sonnet" },
    installedPackage: { id: "software-factory", name: "Software Factory", release: "1.4.0", requiredApps: [], agentKey: "implementer" },
    tasks: [{ threadId: "t-dev", title: "Dev" }] },
  { id: "bot-qa", name: "Vera", title: "QA", threadId: "t-qa", modelSelection: { instanceId: "codex-main", model: "gpt-5" },
    tasks: [{ threadId: "t-qa", title: "QA" }] },
];

let counter = 0;
const at = (iso: string) => Date.parse(iso);
function message(threadId: string, iso: string, fields: Partial<Message>): void {
  appendMessage(threadId, { id: `m${++counter}`, role: "bot", kind: "activity", at: at(iso), ...fields } as Message);
}
const tool = (name: string) => ({ tool: { name, ok: true } });
const failure = (cause: string) => ({ tool: failedTurnTool(cause) });

function writeTranscripts(): void {
  // Lead thread 1: two dispatches in the second turn, one in the fourth.
  message("t-lead-1", "2026-11-02T10:02:00.000Z", tool("Bash"));
  message("t-lead-1", "2026-11-02T10:04:00.000Z", tool("mcp__hattera-agents__list_bots"));
  message("t-lead-1", "2026-11-02T10:05:00.000Z", tool("mcp__hattera-agents__delegate_bot"));
  message("t-lead-1", "2026-11-02T10:05:01.000Z", tool("Delegated to @Forge: build it"));
  message("t-lead-1", "2026-11-02T10:08:00.000Z", tool("mcp__hattera-agents__coordinate_bots"));
  message("t-lead-1", "2026-11-02T10:25:00.000Z", tool("mcp__hattera-agents__send_to_bot"));
  message("t-lead-1", "2026-11-02T11:00:00.000Z", { kind: "compaction", compaction: { summary: "s", firstKeptId: "m1", foldedThroughId: "m2", tokensBefore: 1000, by: "harness" } });
  message("t-lead-1", "2026-11-02T11:05:00.000Z", { role: "user", kind: "text", text: "we hit a usage limit yesterday, and the prompt is too long" });
  // Lead thread 2: a Codex-style bare tool name, then one after the last booked turn.
  message("t-lead-2", "2026-11-10T09:15:00.000Z", tool("start_thread"));
  message("t-lead-2", "2026-11-10T09:16:00.000Z", failure("API Error: 400 prompt is too long: 210000 tokens > 200000 maximum"));
  message("t-lead-2", "2026-11-10T09:50:00.000Z", tool("delegate_bot"));
  // A worker's own delegation is not the lead's dispatch.
  message("t-dev", "2026-11-02T10:12:00.000Z", tool("mcp__hattera-agents__delegate_bot"));
  message("t-dev", "2026-11-03T12:00:00.000Z", tool("context compaction started (auto)"));
  message("t-dev", "2026-11-03T12:01:00.000Z", tool("context compacted \u2014 re-sent the last 2 digests"));
  message("t-dev", "2026-11-11T12:00:00.000Z", failure("Rate limit exceeded (429). Try again later."));
  message("t-qa", "2026-11-03T09:00:00.000Z", failure("This Claude account has reached its 5-hour limit, which resets Nov 3, 2:00 PM (UTC). Until then, switch this bot to another engine or Claude account."));
  message("t-qa", "2026-11-11T09:00:00.000Z", failure("The engine crashed."));
}

function factoryFixture(): { root: string; sizes: number[] } {
  const root = mkdtempSync(join(tmpdir(), "measure-factory-"));
  const files: Record<string, string> = {
    "hattera/agents/lead.md": [
      "You are Atlas. Read shared/standards/gates.md first (the pipeline), then alpha.md and beta.md as relevant, plus docs/project-memory.md for records. Files do not grant permissions.",
      "",
      "Route each slice per dynamic-execution.md.",
      "",
    ].join("\n"),
    "shared/standards/gates.md": "g".repeat(1000),
    "shared/standards/alpha.md": "a".repeat(2345),
    "shared/standards/beta.md": "b".repeat(17),
    "shared/standards/dynamic-execution.md": "not on the required list".repeat(10),
    "docs/project-memory.md": "m".repeat(400),
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const required = ["hattera/agents/lead.md", "shared/standards/gates.md", "shared/standards/alpha.md", "shared/standards/beta.md", "docs/project-memory.md"];
  return { root, sizes: required.map((path) => statSync(join(root, path)).size) };
}

function snapshot(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      const stat = statSync(path);
      files.set(path, `${stat.mtimeMs}:${stat.size}:${stat.mode}`);
    }
  };
  walk(dir);
  return files;
}

let factory: { root: string; sizes: number[] };

beforeAll(async () => {
  for (const usage of ROWS) void appendUsage(DATA_DIR, { costUsd: null, trigger: { kind: "owner" }, ...usage });
  await flushUsageLedger(DATA_DIR);
  writeFileSync(join(DATA_DIR, "bots.json"), JSON.stringify(BOTS));
  writeTranscripts();
  closeMessageDb();
  factory = factoryFixture();
});

describe("measure-routing on a fixture data folder", () => {
  it("picks the Chief of Staff as the lead when no flag names one", () => {
    const report = measureRouting({ dataDir: DATA_DIR });
    expect(report.lead).toEqual({ source: "chiefOfStaff", bots: [{ id: "bot-lead", name: "Atlas" }] });
    expect(report.usage.rows).toBe(20);
  });

  it("metric 1: stable prompt bytes of lead turns over 4, plus the factory reading", () => {
    const report = measureRouting({ dataDir: DATA_DIR, factoryDir: factory.root });
    const factoryBytes = factory.sizes.reduce((sum, size) => sum + size, 0);
    expect(report.leadPrefix).toMatchObject({
      leadTurns: 8,
      turnsWithPromptBytes: 7,
      stableBytesTotal: 70_000,
      volatileBytesTotal: 2_000,
      meanStableBytes: 10_000,
      meanStableTokens: 2_500,
      factoryTokens: factoryBytes / 4,
      prefixTokens: 2_500 + factoryBytes / 4,
    });
  });

  it("metric 1: the factory reading equals the sum of the named files' sizes", () => {
    const report = measureRouting({ dataDir: DATA_DIR, factoryDir: factory.root });
    expect(report.leadPrefix.factory?.files.map((file) => file.path)).toEqual([
      "hattera/agents/lead.md", "shared/standards/gates.md", "shared/standards/alpha.md", "shared/standards/beta.md", "docs/project-memory.md",
    ]);
    expect(report.leadPrefix.factory?.files.map((file) => file.bytes)).toEqual(factory.sizes);
    expect(report.leadPrefix.factory?.totalBytes).toBe(factory.sizes.reduce((sum, size) => sum + size, 0));
    expect(report.leadPrefix.factory?.missing).toEqual([]);
  });

  it("metric 2: lead tokens between delegation calls, turn by turn", () => {
    const { dispatch } = measureRouting({ dataDir: DATA_DIR });
    expect(dispatch).toMatchObject({
      leadTurns: 8,
      leadTokens: 19_200,
      dispatches: 4,
      unbookedDispatches: 1,
      attributedTokens: 18_200,
      tokensAfterLastDispatch: 1_000,
      perDispatch: [1_800, 1_800, 5_600, 9_000],
      meanTokensPerDispatch: 4_550,
      medianTokensPerDispatch: 3_700,
    });
  });

  it("metric 3: turns and tokens by engine per bot and per role", () => {
    const { vendorShare } = measureRouting({ dataDir: DATA_DIR });
    const engines = (botId: string) => vendorShare.byBot.find((bot) => bot.botId === botId)?.engines;
    expect(engines("bot-lead")).toEqual([
      { driverKind: "claudeAgent", turns: 6, input: 9_100, output: 3_100, cachedInput: 0, tokens: 12_200, turnShare: 0.75, tokenShare: 12_200 / 19_200 },
      { driverKind: "codex", turns: 2, input: 6_000, output: 1_000, cachedInput: 0, tokens: 7_000, turnShare: 0.25, tokenShare: 7_000 / 19_200 },
    ]);
    expect(engines("bot-dev")).toEqual([
      { driverKind: "claudeAgent", turns: 4, input: 2_000, output: 600, cachedInput: 0, tokens: 2_600, turnShare: 4 / 7, tokenShare: 2_600 / 5_100 },
      { driverKind: "codex", turns: 3, input: 2_000, output: 500, cachedInput: 0, tokens: 2_500, turnShare: 3 / 7, tokenShare: 2_500 / 5_100 },
    ]);
    expect(engines("bot-qa")).toEqual([
      { driverKind: "codex", turns: 5, input: 2_000, output: 500, cachedInput: 0, tokens: 2_500, turnShare: 1, tokenShare: 1 },
    ]);
    expect(vendorShare.byBot.map((bot) => [bot.botId, bot.role])).toEqual([
      ["bot-lead", "lead"], ["bot-dev", "implementer"], ["bot-qa", "QA"],
    ]);
    expect(vendorShare.byRole.map((role) => [role.role, role.engines.map((engine) => [engine.driverKind, engine.turns, engine.tokens])])).toEqual([
      ["lead", [["claudeAgent", 6, 12_200], ["codex", 2, 7_000]]],
      ["implementer", [["claudeAgent", 4, 2_600], ["codex", 3, 2_500]]],
      ["QA", [["codex", 5, 2_500]]],
    ]);
  });

  it("metric 4: compaction and limit notices per week, never from what people typed", () => {
    const { limits } = measureRouting({ dataDir: DATA_DIR });
    expect(limits.approximate).toBe(true);
    expect(limits.weeks).toEqual([
      { week: "2026-11-02", harnessCompactions: 1, engineCompactions: 1, contextFailures: 0, quotaFailures: 1 },
      { week: "2026-11-09", harnessCompactions: 0, engineCompactions: 0, contextFailures: 1, quotaFailures: 1 },
    ]);
  });

  it("a lead named on the command line replaces the default, by id or name", () => {
    const byName = measureRouting({ dataDir: DATA_DIR, leadBots: ["vera"] });
    expect(byName.lead).toEqual({ source: "flag", bots: [{ id: "bot-qa", name: "Vera" }] });
    expect(byName.leadPrefix.leadTurns).toBe(5);
    expect(byName.dispatch.dispatches).toBe(0);
    expect(measureRouting({ dataDir: DATA_DIR, leadBots: ["bot-dev"] }).dispatch.dispatches).toBe(1);
    expect(() => measureRouting({ dataDir: DATA_DIR, leadBots: ["nobody"] })).toThrow(MeasureRoutingError);
  });

  it("has no routing report without a hattera.db, and keeps the baseline title", () => {
    const report = measureRouting({ dataDir: DATA_DIR });
    expect(report.routing).toBeNull();
    expect(report.window).toBeNull();
    expect(renderMarkdown(report).split("\n")[0]).toBe("# Hattera routing baseline");
  });

  it("renders every metric in the Markdown report", () => {
    const text = renderMarkdown(measureRouting({ dataDir: DATA_DIR, factoryDir: factory.root }));
    for (const heading of ["Lead prefix tokens", "Tokens per dispatch", "Vendor share", "Context and quota limit hits per week"]) {
      expect(text).toContain(heading);
    }
    expect(text).not.toContain("\u2014");
  });

  it("changes nothing in the data folder: no new file, no changed mtime", () => {
    const before = snapshot(DATA_DIR);
    measureRouting({ dataDir: DATA_DIR, factoryDir: factory.root });
    const cli = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", SCRIPT, DATA_DIR, "--json"], { encoding: "utf8" });
    expect(cli.status, cli.stderr).toBe(0);
    expect(JSON.parse(cli.stdout).usage.rows).toBe(20);
    expect(snapshot(DATA_DIR)).toEqual(before);
  });
});

describe("measure-routing refuses", () => {
  it("a data folder that does not exist", () => {
    const missing = join(tmpdir(), "measure-routing-no-such-folder");
    expect(() => measureRouting({ dataDir: missing })).toThrow(/does not exist/);
    const cli = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", SCRIPT, missing], { encoding: "utf8" });
    expect(cli.status).toBe(2);
    expect(cli.stderr).toMatch(/does not exist/);
  });

  it("to run without a data folder argument", () => {
    const cli = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", SCRIPT], { encoding: "utf8" });
    expect(cli.status).toBe(2);
    expect(cli.stderr).toMatch(/data folder/);
  });

  it("to guess a lead when no bot carries the Chief of Staff marker", () => {
    const bare = mkdtempSync(join(tmpdir(), "measure-bare-"));
    writeFileSync(join(bare, "bots.json"), JSON.stringify(BOTS.map(({ chiefOfStaff: _chief, ...bot }) => bot)));
    expect(() => measureRouting({ dataDir: bare })).toThrow(/--lead-bot/);
  });
});

// P1-25: the same script on a data folder with a hattera.db gives the routing
// report, figure for figure the table the report's own test checks.
describe("measure-routing on a data folder with a hattera.db", () => {
  let folder: string;
  let fixture: ReportFixture;

  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "measure-routing-v2-"));
    fixture = buildReportFixture(folder);
    for (const usage of fixture.usage) void appendUsage(folder, usage);
    await flushUsageLedger(folder);
    writeFileSync(join(folder, "bots.json"), JSON.stringify([
      { id: LEAD_BOT, name: "Lead", chiefOfStaff: true },
      ...["builder-1", "builder-2", "verifier-1", "mech-1", "loose-bot"].map((id) => ({ id, name: id })),
    ]));
  });

  it("reports the routing figures over the window given", () => {
    const report = measureRouting({ dataDir: folder, since: WINDOW.since, until: WINDOW.until });
    expect(report.routing).toEqual(expectedReport(fixture));
    // The baseline metrics read the same window.
    expect(report.window).toEqual({ since: WINDOW.since, until: WINDOW.until });
    // Fourteen rows in the fixture's usage are inside WINDOW, one before it;
    // the room turns come after it.
    expect(report.usage.rows).toBe(13);
    expect(report.leadPrefix).toMatchObject({ leadTurns: 5, turnsWithPromptBytes: 4, meanStableBytes: 8_000 });
  });

  it("without --since, the routing report starts at hattera.db's first boot", () => {
    const report = measureRouting({ dataDir: folder });
    expect(report.window).toBeNull();
    expect(report.routing?.window.sinceSource).toBe("first_boot");
    // With the assurance window's 22 delegated runs, 13 of them first tries.
    expect(report.routing?.delegations).toEqual({ runs: 54, briefs: 41 });
  });

  it("prints every section from the command line, reads nothing it should not change, and writes no em dash", () => {
    const before = snapshot(folder);
    const cli = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", SCRIPT, folder, "--since", "2026-11-02", "--until", String(WINDOW.until)], { encoding: "utf8" });
    expect(cli.status, cli.stderr).toBe(0);
    for (const heading of ["# Hattera routing measurement", "Window for metrics 1 to 4", "# Routing report (hattera.db)", "Quota limit hits per week (exact)",
      "Runs per role per tier", "Premium runs (top)", "Lead overrides of the top candidate", "Vendor share per role", "said done on the first try", "How models did"]) {
      expect(cli.stdout).toContain(heading);
    }
    expect(cli.stdout).toContain("| unknown | 1 | 20.0% |");
    expect(cli.stdout).toContain("**rate 62.5%**");
    expect(cli.stdout).toContain("needs the long context");
    // R8 over WINDOW: no room turn in it.
    expect(cli.stdout).toContain("## R8. Room turn prompt size");
    expect(cli.stdout).toContain("| task | 0 | 0 | not measured | not measured | not measured | not measured | 0 of 0 (n/a) |");
    expect(cli.stdout).not.toContain("\u2014");
    expect(snapshot(folder)).toEqual(before);
  });

  it("prints room turn prompt size per thread kind over the room turns' window, with turns from before 1b-06 as not measured", () => {
    const cli = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", SCRIPT, folder, "--since", String(ROOM_WINDOW.since), "--until", String(ROOM_WINDOW.until)], { encoding: "utf8" });
    expect(cli.status, cli.stderr).toBe(0);
    expect(measureRouting({ dataDir: folder, since: ROOM_WINDOW.since, until: ROOM_WINDOW.until }).routing?.roomTurns).toEqual(EXPECTED_ROOM_TURNS);
    const section = cli.stdout.slice(cli.stdout.indexOf("## R8. Room turn prompt size"));
    expect(section).toContain("- Room turns in the window: 15; measured (1b-06 and later): 12; not measured (written before 1b-06): 3");
    expect(section).toContain("- Same stable prefix as the bot's previous turn in the thread: 4 of 6 (66.7%), 2 not measured");
    expect(section).toContain("| overview | 5 | 1 | 20,300 | 22,400 | 14,000 | 16,000 | 1 of 2 (50.0%), 1 not measured |");
    expect(section).toContain("| task | 6 | 1 | 10,200 | 11,800 | 4,500 | 6,000 | 2 of 3 (66.7%), 1 not measured |");
    expect(section).toContain("| decision | 3 | 0 | 7,500 | 7,600 | 2,200 | 2,500 | 1 of 1 (100.0%) |");
    expect(section).toContain("| question | 1 | 1 | not measured | not measured | not measured | not measured | 0 of 0 (n/a) |");
    expect(section).not.toContain("\u2014");
  });

  it("reports and prints the assurance figures (section 7) over the assurance window", () => {
    expect(measureRouting({ dataDir: folder, since: ASSURANCE_WINDOW.since, until: ASSURANCE_WINDOW.until }).routing?.assurance).toEqual(expectedAssurance(fixture.ids));
    const cli = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", SCRIPT, folder, "--since", "2026-12-01", "--until", String(ASSURANCE_WINDOW.until)], { encoding: "utf8" });
    expect(cli.status, cli.stderr).toBe(0);
    const section = cli.stdout.slice(cli.stdout.indexOf("## R10. Is checking paying for itself (assurance routing)"));
    for (const line of [
      "| executor | all | 3 | 3,400 | 650 | 300 | $2.00 | 0 |",
      "| rework | high | 1 | 1,500 | 300 | 0 | $0.00 | 1 |",
      "| lead-asked review | all | 1 | 200 | 20 | 0 | $0.06 | 0 |",
      "| normal | 4 | 0 | 0 | 0 | 0.0% |",
      "- Skipped samples (no reviewer): 0, ended unreviewed after waiting for the owner (counted in unreviewed above)",
      "- **high**: 2 chain(s): passed 0, blocked 1, unreviewed 0, still pending 1; accepted by the lead 0, by the owner 1; 2 review(s) with a verdict, 3 finding(s) (3 blocking, 0 minor, 1 breaking the brief, 1 of them answered fixed; 1.50 per review); fates: fixed 1, disputed 0, accepted open 2, still open 0",
      `- \`${fixture.ids.A4}\`: copy tweak`,
      "| high | 2 | 2 | 2 | 1 | 100.0% |",
      "- Rate in force: 20.0%; low-risk lasting results decided in the window: 3, sampled 1 (at 10.0%: 1 of 2; at 20.0%: 0 of 1)",
    ]) expect(section).toContain(line);
    expect(cli.stdout).not.toContain("\u2014");
  });

  it("refuses a window bound it cannot read, and a window that ends before it starts", () => {
    expect(runCli([folder, "--since", "last week"])).toMatchObject({ code: 2, stderr: expect.stringContaining("--since takes a date") });
    expect(runCli([folder, "--since", "2026-11-10", "--until", "2026-11-01"])).toMatchObject({ code: 2, stderr: expect.stringContaining("--since is after --until") });
  });
});

// P2-25: restarts and workspaces, from a data folder whose hattera.db has
// rows in every phase 2 table the report reads.
describe("measure-routing on a hattera.db with phase 2 records", () => {
  let folder: string;

  beforeAll(() => {
    folder = mkdtempSync(join(tmpdir(), "measure-routing-p2-"));
    buildDurabilityFixture(folder);
    writeFileSync(join(folder, "bots.json"), JSON.stringify([{ id: "lead-bot", name: "Lead", chiefOfStaff: true }]));
  });

  it("reports the durability figures over the window given", () => {
    expect(measureRouting({ dataDir: folder, since: DURABILITY_WINDOW.since, until: DURABILITY_WINDOW.until }).routing?.durability).toEqual(EXPECTED_DURABILITY);
  });

  it("prints them from the command line, with what they cannot see, and writes no em dash", () => {
    const before = snapshot(folder);
    const cli = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", SCRIPT, folder, "--since", "2026-12-01", "--until", String(DURABILITY_WINDOW.until)], { encoding: "utf8" });
    expect(cli.status, cli.stderr).toBe(0);
    const section = cli.stdout.slice(cli.stdout.indexOf("## R9. Restarts and workspaces (phase 2)"));
    for (const line of [
      "- Runs interrupted: 3 (crash 1, upgrade 1, workspace_missing 1); cut runs handed back once: 1; the lead told of 2, 1 delivered",
      "- Orphan engine processes found at boot: 2 reaped, 1 already gone",
      "- Timers fired: 6; late (more than 1 min after due): 3; how late: median 30 min, p90 120 min, longest 120 min",
      "- Outbox rows: 6; delivered 4 (3 on the first try); retried 2 (4 failed tries); not delivered yet 2",
      "- Lease waits: 4; granted 2, left the line 1, still waiting 1; waited: median 30 min, p90 40 min, longest 40 min",
      "- Workspaces made: 10; now merged 2, kept dirty 1, kept for another reason 1, removed 2, failed 2, open 2",
      "- Cascade stops: 2, naming 4 runs stopped; runs cancelled through their parent: 3",
      "- run_checks commands: 7; passed 4 (57.1%)",
      "| run_resume | 2 | 1 | 30 min |",
      "| lease_expiry | 1 | 0 |  |",
      "| builder | 3 | 2 | 66.7% |",
      "| (no role) | 2 | 1 | 50.0% |",
      "- A chat's own worktree has no run and takes no lease: its writes never show as lease waits.",
    ]) expect(section).toContain(line);
    expect(section).not.toContain("written before these tables existed");
    expect(cli.stdout).not.toContain("\u2014");
    expect(snapshot(folder)).toEqual(before);
  });
});
