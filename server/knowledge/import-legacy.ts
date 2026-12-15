// K-02: v1 memory imported as legacy episodes (rnd/knowledge-and-store.md 6).
//
// Reads, never writes, the v1 sources, through the same readers v1 uses:
// - each bot's MEMORY.md, one episode per dated entry (with the lines under
//   it) and per hand-written line, and memory/archive.md the same way, in
//   scope `legacy:<botId>`;
// - each other topic file and each day's log, one episode per file, in the
//   same scope;
// - About me, one episode per line, in `personal:owner`;
// - team memory, one episode per entry, in `legacy:team`.
// A struck-through (superseded) v1 entry is imported with `superseded: true`
// in its kind data, never as current. Trust is `owner` for the owner's own
// words (hand-written About me lines, team entries an admin accepted) and
// `bot` for everything a bot wrote. Every episode's audience is {owner};
// they are search-only. Nothing is pinned and no fact is created.
//
// The profile-learned removed list becomes never_infer rows in
// `personal:owner`, fingerprinted by a hash of the removed identity so no
// text reaches the ledger.
//
// legacy_import keys each unit by its data-folder-relative path and content
// hash, so a re-import adds only what is new or changed; an edited line is a
// new episode, and the old one stays as what was said then.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { isMemoryDate, parseMemoryEntries } from "../memory-entries.ts";
import type { LearnedFact } from "../profile-learned.ts";
import { inTransaction } from "../routing/transaction.ts";
import type { TeamMemory } from "../team-memory.ts";
import { ARCHIVE_TOPIC, listMemoryLogs, listMemoryTopics, MEMORY_LOG_DIR, MEMORY_SEED, readMemoryFile, readMemoryLog, readMemoryTopic, workspaceDir } from "../workspace.ts";
import type { KnowledgeTrust } from "../../shared/knowledge.ts";
import type { KnowledgeActor, KnowledgeStore } from "./store.ts";

export const LEGACY_IMPORT_ACTOR: KnowledgeActor = "system:legacy-import";
const OWNER = "owner";

/** What the import reads. The caller gathers what v1 holds outside the bot
 * workspaces (About me lives in config.json, the removed list and learned
 * lines in profile-learned.json, team memory in team-memory.json). */
export interface LegacySources {
  botIds: readonly string[];
  aboutMe: string;
  team: Pick<TeamMemory, "sections" | "list"> | null;
  /** profile-learned's removed identities. */
  removed: readonly string[];
  /** profile-learned's learned facts: which About me lines a bot added. */
  learned: readonly Pick<LearnedFact, "line" | "botId" | "botName">[];
}

export interface LegacyImportReport {
  /** Episodes added, per scope. */
  added: Record<string, number>;
  /** Units already imported, left alone. */
  unchanged: number;
  neverInfer: number;
}

interface Unit {
  sourcePath: string;
  scope: string;
  principal: string;
  trust: KnowledgeTrust;
  occurredAt: number;
  text: string;
  kindData: Record<string, unknown>;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const dayMs = (day: string) => Date.parse(`${day}T00:00:00Z`);

/** Imports what is new or changed. Each source file is one transaction. */
export function importLegacyMemory(db: DatabaseSync, store: KnowledgeStore, sources: LegacySources, options: { now?: () => number } = {}): LegacyImportReport {
  const now = options.now ?? Date.now;
  const report: LegacyImportReport = { added: {}, unchanged: 0, neverInfer: 0 };
  const known = db.prepare("SELECT 1 FROM legacy_import WHERE source_path = ? AND content_hash = ?");
  const record = db.prepare("INSERT INTO legacy_import (source_path, content_hash, episode_id, imported_at) VALUES (?, ?, ?, ?)");
  const importUnits = (units: readonly Unit[]) => {
    if (units.length === 0) return;
    inTransaction(db, () => {
      for (const unit of units) {
        const hash = sha256(`${unit.scope}\n${unit.text}`);
        if (known.get(unit.sourcePath, hash)) {
          report.unchanged += 1;
          continue;
        }
        const episodeId = store.addEpisode({
          kind: "import", kindData: { source: unit.sourcePath, ...unit.kindData }, sourceRef: unit.sourcePath,
          principal: unit.principal, trust: unit.trust, scope: unit.scope, occurredAt: unit.occurredAt, text: unit.text, audience: [OWNER],
        }, LEGACY_IMPORT_ACTOR);
        record.run(unit.sourcePath, hash, episodeId, now());
        report.added[unit.scope] = (report.added[unit.scope] ?? 0) + 1;
      }
    });
  };

  for (const botId of sources.botIds) {
    const scope = `legacy:${botId}`;
    const principal = `bot:${botId}`;
    const base = `workspaces/${botId}`;
    const fileTime = (relative: string) => {
      try {
        return Math.floor(statSync(join(workspaceDir(botId), relative)).mtimeMs);
      } catch {
        return now();
      }
    };
    // A file that still starts with the seed keeps it: instructions, not memory.
    const memory = readMemoryFile(botId).text;
    const seeded = memory.startsWith(MEMORY_SEED);
    importUnits(notebookUnits(seeded ? memory.slice(MEMORY_SEED.length) : memory, {
      sourcePath: `${base}/MEMORY.md`, scope, principal, fallbackTime: fileTime("MEMORY.md"), file: "memory", firstLine: seeded ? MEMORY_SEED.split("\n").length : 1,
    }));
    for (const topic of listMemoryTopics(botId)) {
      const text = readMemoryTopic(botId, topic.name);
      if (!text?.trim()) continue;
      const sourcePath = `${base}/memory/${topic.name}`;
      if (topic.name === ARCHIVE_TOPIC) {
        importUnits(notebookUnits(text, { sourcePath, scope, principal, fallbackTime: fileTime(`memory/${topic.name}`), file: "archive", firstLine: 1 }));
      } else {
        importUnits([{ sourcePath, scope, principal, trust: "bot", occurredAt: fileTime(`memory/${topic.name}`), text: text.trim(), kindData: { file: "topic", topic: topic.name } }]);
      }
    }
    for (const name of listMemoryLogs(botId)) {
      const text = readMemoryLog(botId, name);
      if (!text?.trim()) continue;
      const day = name.slice(0, -".md".length);
      importUnits([{ sourcePath: `${base}/memory/${MEMORY_LOG_DIR}/${name}`, scope, principal, trust: "bot", occurredAt: isMemoryDate(day) ? dayMs(day) : fileTime(`memory/${MEMORY_LOG_DIR}/${name}`), text: text.trim(), kindData: { file: "log", day } }]);
    }
  }

  importUnits(aboutMeUnits(sources.aboutMe, sources.learned, now()));
  if (sources.team) {
    for (const section of sources.team.sections()) {
      importUnits(sources.team.list(section).map((entry) => {
        const aliases = entry.aliases.length ? ` (also known as ${entry.aliases.join(", ")})` : "";
        const accepted = entry.status === "accepted";
        return {
          sourcePath: `team-memory.json#${section}/${entry.id}`, scope: "legacy:team",
          principal: accepted ? OWNER : `bot:${entry.source.botId}`, trust: accepted ? "owner" : "bot", occurredAt: entry.updatedAt,
          text: `${entry.name}${aliases}: ${entry.detail}`.trim(),
          kindData: { file: "team", section, teamKind: entry.kind, teamStatus: entry.status, name: entry.name, aliases: entry.aliases },
        };
      }));
    }
  }

  inTransaction(db, () => {
    for (const identity of new Set(sources.removed)) {
      if (store.addNeverInfer(`v1-removed:${sha256(identity)}`, "personal:owner", "Removed from About me in v1", LEGACY_IMPORT_ACTOR)) report.neverInfer += 1;
    }
  });
  return report;
}

/** The import that runs when knowledge is first turned on: only while
 * nothing was ever imported. Returns null when it did not run. */
export function importLegacyMemoryOnce(db: DatabaseSync, store: KnowledgeStore, sources: () => LegacySources, options: { now?: () => number } = {}): LegacyImportReport | null {
  if (db.prepare("SELECT 1 FROM legacy_import LIMIT 1").get()) return null;
  return importLegacyMemory(db, store, sources(), options);
}

/** MEMORY.md or archive.md: one unit per dated entry (with the lines that
 * belong to it) and per other non-blank, non-heading line. */
function notebookUnits(text: string, at: { sourcePath: string; scope: string; principal: string; fallbackTime: number; file: "memory" | "archive"; firstLine: number }): Unit[] {
  const lines = text.split("\n");
  const owned = new Set<number>();
  const units: Unit[] = [];
  for (const entry of parseMemoryEntries(text)) {
    for (let line = entry.line; line < entry.end; line += 1) owned.add(line);
    units.push({
      sourcePath: at.sourcePath, scope: at.scope, principal: at.principal, trust: "bot",
      occurredAt: isMemoryDate(entry.date) ? dayMs(entry.date) : at.fallbackTime,
      text: lines.slice(entry.line, entry.end).join("\n").trimEnd(),
      kindData: { file: at.file, line: entry.line + at.firstLine, date: entry.date, ...(entry.until ? { until: entry.until } : {}), ...(entry.struck ? { superseded: true } : {}) },
    });
  }
  lines.forEach((raw, index) => {
    const line = raw.trim();
    if (owned.has(index) || !line || line.startsWith("#")) return;
    const struck = /^(?:[-*]\s+)?~~.*~~$/.test(line);
    units.push({
      sourcePath: at.sourcePath, scope: at.scope, principal: at.principal, trust: "bot", occurredAt: at.fallbackTime, text: line,
      kindData: { file: at.file, line: index + at.firstLine, handWritten: true, ...(struck ? { superseded: true } : {}) },
    });
  });
  return units.sort((a, b) => (a.kindData.line as number) - (b.kindData.line as number));
}

/** About me: one unit per non-blank line. A line a bot added (profile-learned
 * knows it, or it has the "learned by" mark) is the bot's; the rest are the
 * owner's own words. */
function aboutMeUnits(aboutMe: string, learned: LegacySources["learned"], importedAt: number): Unit[] {
  const byLine = new Map(learned.map((fact) => [fact.line, fact]));
  return aboutMe.split("\n").flatMap((raw, index): Unit[] => {
    const line = raw.trim();
    if (!line) return [];
    const mark = /^-\s*(\d{4}-\d{2}-\d{2}) · learned by ([^·\n]*) · /.exec(line);
    const fact = byLine.get(raw) ?? byLine.get(line);
    const byBot = Boolean(fact || mark);
    const day = mark?.[1];
    return [{
      sourcePath: "config.json#profile.aboutMe", scope: "personal:owner",
      principal: byBot ? (fact ? `bot:${fact.botId}` : "bot") : OWNER, trust: byBot ? "bot" : "owner",
      occurredAt: day && isMemoryDate(day) ? dayMs(day) : importedAt, text: line,
      kindData: { file: "about_me", line: index + 1, ...(byBot ? { learnedBy: fact?.botName ?? mark?.[2]?.trim() } : {}) },
    }];
  });
}
