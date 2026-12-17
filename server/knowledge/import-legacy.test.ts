// K-02: v1 memory imported as legacy episodes. A fixture data folder (the
// test's throwaway home, server/testing/setup.ts) holds two bots' MEMORY.md,
// topics, archive and log, plus About me, team memory and a removed list.
// The import must read them only and add each unit once.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { listLearnedFacts, removedLearnedIdentities } from "../profile-learned.ts";
import { TeamMemory } from "../team-memory.ts";
import { MEMORY_SEED, workspaceDir } from "../workspace.ts";
import { importLegacyMemory, importLegacyMemoryOnce, type LegacySources } from "./import-legacy.ts";
import { createKnowledgeStore, type KnowledgeStore } from "./store.ts";

const BOTS = ["bot-a", "bot-b"];
const opened: Hdb[] = [];
let teamFile = "";

function write(path: string, text: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
}

function memoryFile(entries: string[]): string {
  return `${MEMORY_SEED}\n${entries.join("\n")}\n`;
}

beforeEach(() => {
  for (const botId of BOTS) {
    const dir = workspaceDir(botId);
    write(join(dir, "MEMORY.md"), memoryFile([
      "- 2026-10-01 · from chat \"Taxes\" · The owner's accountant is Sam Okafor",
      `- 2026-10-02 · ~~The owner lives in Leeds~~ · superseded 2026-10-05`,
      "- 2026-10-05 · The owner lives in York",
      "  (moved in October)",
      `Hand-written note for ${botId}`,
    ]));
    write(join(dir, "memory", "travel.md"), "# Travel\nPrefers window seats.\n");
    write(join(dir, "memory", "work.md"), "# Work\nStand-up is at 9:30.\n");
    write(join(dir, "memory", "archive.md"), "- 2026-01-01 · Old phone was a Pixel\n- 2026-02-01 · ~~Gym on Mondays~~\n");
    write(join(dir, "memory", "log", "2026-11-01.md"), "- 09:00 · Booked the dentist\n");
  }
  write(join(DATA_DIR, "profile-learned.json"), JSON.stringify({
    learned: [{ id: "l1", text: "Has a cat called Miso", line: "- 2026-09-01 · learned by Ada · Has a cat called Miso", botId: "bot-a", botName: "Ada", at: 1 }],
    removed: ["Likes jazz", "Works at Acme"],
  }));
  teamFile = join(mkdtempSync(join(tmpdir(), "omb-team-")), "team-memory.json");
  write(teamFile, JSON.stringify({ version: 1, sections: {
    "": [
      { id: "t1", kind: "person", name: "Priya", detail: "Runs payroll", aliases: ["P"], status: "accepted", source: { botId: "bot-a", botName: "Ada", threadId: "x", at: 1 }, updatedAt: 1_000 },
      { id: "t2", kind: "term", name: "OKR", detail: "Objectives and key results", aliases: [], status: "proposed", source: { botId: "bot-b", botName: "Bo", threadId: "y", at: 2 }, updatedAt: 2_000 },
    ],
    Ops: [{ id: "t3", kind: "place", name: "Runbook", detail: "In the shared drive", aliases: [], status: "accepted", source: { botId: "bot-a", botName: "Ada", threadId: "z", at: 3 }, updatedAt: 3_000 }],
  } }));
});

afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
});

function open(): { hdb: Hdb; store: KnowledgeStore } {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-legacy-hdb-")), appVersion: "9.9.9" });
  opened.push(hdb);
  return { hdb, store: createKnowledgeStore(hdb.db, { now: () => 5_000 }) };
}

const ABOUT_ME = "I am a freelance designer.\n\n- 2026-09-01 · learned by Ada · Has a cat called Miso\n";
const sources = (aboutMe = ABOUT_ME): LegacySources => ({
  botIds: BOTS, aboutMe, team: new TeamMemory(teamFile), removed: removedLearnedIdentities(), learned: listLearnedFacts(),
});

/** Every v1 file the import reads: path, mtime and content hash. */
function snapshot(): Record<string, { mtime: number; hash: string }> {
  const files = [join(DATA_DIR, "profile-learned.json"), teamFile];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.push(path);
    }
  };
  for (const botId of BOTS) walk(workspaceDir(botId));
  return Object.fromEntries(files.map((file) => [file, { mtime: statSync(file).mtimeMs, hash: createHash("sha256").update(readFileSync(file)).digest("hex") }]));
}

const episodes = (hdb: Hdb, scope?: string) => hdb.db.prepare(`SELECT id, kind, kind_data_json, principal, trust, scope, text FROM episode ${scope ? "WHERE scope = ?" : ""} ORDER BY id`)
  .all(...(scope ? [scope] : [])) as { id: number; kind: string; kind_data_json: string; principal: string; trust: string; scope: string; text: string }[];

describe("legacy memory import (K-02)", () => {
  it("imports the expected episodes per scope, with the right trust, and touches no v1 file", () => {
    const { hdb, store } = open();
    const before = snapshot();
    const report = importLegacyMemory(hdb.db, store, sources());
    // Per bot: 4 MEMORY.md units (3 entries, one hand-written line), 2 topics,
    // 2 archive entries, 1 log. About me: 2 lines. Team: 3 entries.
    expect(report).toEqual({ added: { "legacy:bot-a": 9, "legacy:bot-b": 9, "personal:owner": 2, "legacy:team": 3 }, unchanged: 0, neverInfer: 2 });
    expect(store.counts().scopes.map((entry) => [entry.scope, entry.episodes])).toEqual([["legacy:bot-a", 9], ["legacy:bot-b", 9], ["legacy:team", 3], ["personal:owner", 2]]);
    expect(snapshot()).toEqual(before);

    const all = episodes(hdb);
    expect(new Set(all.map((episode) => episode.kind))).toEqual(new Set(["import"]));
    expect(all.some((episode) => episode.text.includes("Durable notes"))).toBe(false);
    const york = all.find((episode) => episode.scope === "legacy:bot-a" && episode.text.includes("York"))!;
    expect(york.text).toBe("- 2026-10-05 · The owner lives in York\n  (moved in October)");
    expect(york).toMatchObject({ principal: "bot:bot-a", trust: "bot" });
    expect(JSON.parse(york.kind_data_json)).toMatchObject({ source: "workspaces/bot-a/MEMORY.md", file: "memory", date: "2026-10-05" });

    const aboutMe = episodes(hdb, "personal:owner");
    expect(aboutMe.map((episode) => [episode.principal, episode.trust])).toEqual([["owner", "owner"], ["bot:bot-a", "bot"]]);
    const team = episodes(hdb, "legacy:team");
    expect(team.map((episode) => [episode.text, episode.trust])).toEqual([
      ["Priya (also known as P): Runs payroll", "owner"], ["OKR: Objectives and key results", "bot"], ["Runbook: In the shared drive", "owner"],
    ]);
    // Audience is {owner} for every episode, and nothing else was made.
    expect(hdb.db.prepare("SELECT DISTINCT principal FROM episode_audience").all()).toEqual([{ principal: "owner" }]);
    expect((hdb.db.prepare("SELECT count(*) AS n FROM episode_audience").get() as { n: number }).n).toBe(all.length);
    for (const table of ["fact", "entity", "memory_review"]) expect((hdb.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n).toBe(0);
  });

  it("imports struck-through v1 lines marked superseded, never as current", () => {
    const { hdb, store } = open();
    importLegacyMemory(hdb.db, store, sources());
    const data = episodes(hdb, "legacy:bot-a").map((episode) => ({ text: episode.text, data: JSON.parse(episode.kind_data_json) as { superseded?: boolean } }));
    const superseded = data.filter((entry) => entry.data.superseded).map((entry) => entry.text);
    expect(superseded).toEqual(["- 2026-10-02 · ~~The owner lives in Leeds~~ · superseded 2026-10-05", "- 2026-02-01 · ~~Gym on Mondays~~"]);
    expect(data.filter((entry) => entry.text.includes("York") || entry.text.includes("Pixel")).every((entry) => !entry.data.superseded)).toBe(true);
  });

  it("adds nothing on a second import, and exactly one episode when one MEMORY.md line changes", () => {
    const { hdb, store } = open();
    importLegacyMemory(hdb.db, store, sources());
    const total = episodes(hdb).length;
    expect(importLegacyMemory(hdb.db, store, sources())).toEqual({ added: {}, unchanged: total, neverInfer: 0 });
    expect(episodes(hdb).length).toBe(total);

    const file = join(workspaceDir("bot-b"), "MEMORY.md");
    writeFileSync(file, readFileSync(file, "utf8").replace("Sam Okafor", "Sam Okafor-Reid"));
    expect(importLegacyMemory(hdb.db, store, sources()).added).toEqual({ "legacy:bot-b": 1 });
    expect(episodes(hdb).length).toBe(total + 1);
    expect(episodes(hdb).at(-1)!.text).toContain("Sam Okafor-Reid");
  });

  it("turns the removed list into never_infer rows without their text", () => {
    const { hdb, store } = open();
    importLegacyMemory(hdb.db, store, sources());
    const rows = hdb.db.prepare("SELECT fingerprint, scope FROM never_infer ORDER BY fingerprint").all() as { fingerprint: string; scope: string }[];
    const fingerprint = (identity: string) => `v1-removed:${createHash("sha256").update(identity).digest("hex")}`;
    expect(rows).toEqual([fingerprint("Likes jazz"), fingerprint("Works at Acme")].sort().map((value) => ({ fingerprint: value, scope: "personal:owner" })));
    const ledger = JSON.stringify(hdb.db.prepare("SELECT * FROM knowledge_ledger").all());
    for (const text of ["jazz", "Acme", "Okafor", "Miso", "freelance"]) expect(ledger).not.toContain(text);
  });

  it("runs once by itself, and only while nothing was imported", () => {
    const { hdb, store } = open();
    let read = 0;
    const counted = () => {
      read += 1;
      return sources();
    };
    expect(importLegacyMemoryOnce(hdb.db, store, counted)).not.toBeNull();
    expect(importLegacyMemoryOnce(hdb.db, store, counted)).toBeNull();
    expect(read).toBe(1);
  });
});
