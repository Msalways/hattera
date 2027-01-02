// Bring your setup, piece 4: keeps what the person accepted, and takes it
// back. Every step is written down before it is made (imports.json in the
// data folder), so an import that stopped half way can be undone like a whole
// one. Undo takes back exactly what the import put there, and leaves what
// was changed since, naming it. The other tools' files are only read.
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import { redactNeverSave } from "../knowledge/never-save.ts";
import { installLibrarySkill, isInnerPath, librarySkillDirectory, readSkillLibraryIndex, removeLibrarySkill, type LibrarySkillOffer } from "../skill-library.ts";
import type { SetupNote, SetupPlan, SetupRule, SetupScope, SetupSkill } from "../../shared/bring-setup.ts";
import type { FoundItem, FoundSetup } from "./found.ts";
import { slug } from "./plan.ts";
import type { RuleHome } from "./rule-homes.ts";

const scopeSchema = z.union([z.object({ kind: z.literal("everywhere") }), z.object({ kind: z.literal("project"), path: z.string() })]);
const stepSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("rule"), entry: z.string(), key: z.string(), home: z.enum(["memory", "about-me"]), topic: z.string(), text: z.string(), scope: scopeSchema,
    /** The person's words, once `text` is another wording (reword.ts). */
    original: z.string().optional(),
    /** The person took it out to settle a clash; it can be put back. */
    out: z.literal(true).optional() }),
  z.object({ kind: z.literal("skill"), entry: z.string(), name: z.string(), sha256: z.string(), scope: scopeSchema, was: z.enum(["skill", "command", "agent", "instructions", "notes"]),
    /** Its SKILL.md in the person's words, and which pieces of it now have
     * other words, or none, by piece id. */
    original: z.string().optional(), words: z.record(z.string(), z.string().nullable()).optional() }),
]);
const importSchema = z.object({
  id: z.string(), at: z.number(),
  /** `keeping`: started and not finished, by a crash or a stop. */
  state: z.enum(["keeping", "kept", "undone"]),
  steps: z.array(stepSchema),
  /** What was read, by item id: what has the same hash next time is not new. */
  seen: z.record(z.string(), z.string()),
});
const journalSchema = z.object({ imports: z.array(importSchema) });
export type SetupImport = z.infer<typeof importSchema>;
export type SetupStep = z.infer<typeof stepSchema>;

export interface KeepFailure { entry: string; title: string; why: string }
export interface KeepReport { importId: string; rules: number; skills: number; notes: number; failed: KeepFailure[] }
export interface UndoReport { removed: number; stayed: { title: string; why: string }[] }

export interface KeepDeps {
  dataDir: string;
  libraryRoot: string;
  /** Where new rules go. */
  rules: RuleHome;
  /** Every home there is, for rules of an earlier import. */
  homes?: readonly RuleHome[];
  now?: () => number;
}

const journalPath = (dataDir: string) => join(dataDir, "bring-setup", "imports.json");

export function readImports(dataDir: string): SetupImport[] {
  let raw: string;
  try {
    raw = readFileSync(journalPath(dataDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  // Unreadable is not empty: writing over it would lose every undo.
  return journalSchema.parse(JSON.parse(raw)).imports;
}

export function writeImport(dataDir: string, one: SetupImport): void {
  const imports = readImports(dataDir);
  const index = imports.findIndex((held) => held.id === one.id);
  if (index < 0) imports.push(one);
  else imports[index] = one;
  mkdirSync(join(dataDir, "bring-setup"), { recursive: true, mode: 0o700 });
  writeFileAtomic(journalPath(dataDir), `${JSON.stringify({ imports }, null, 2)}\n`, { mode: 0o600 });
}

/** Files an import that still stands has read in these very words. What the
 * person did not take from them then is offered again, and not ticked. */
export function seenBefore(found: FoundSetup, imports: readonly SetupImport[]): Set<string> {
  const seen = new Map(imports.filter((one) => one.state === "kept").flatMap((one) => Object.entries(one.seen)));
  return new Set(found.tools.flatMap((tool) => tool.items).filter((item) => seen.get(item.id) === item.hash).map((item) => item.path));
}

/** The notes of an import, each in its own words. */
export function keptNotes(deps: Pick<KeepDeps, "libraryRoot">, one: SetupImport): string[] {
  const index = readSkillLibraryIndex(deps.libraryRoot);
  return one.steps.flatMap((step) => step.kind !== "skill" || step.was !== "notes" ? [] : (index[step.name]?.files ?? []).flatMap((file) => {
    const path = join(librarySkillDirectory(deps.libraryRoot, step.name), file.path);
    return existsSync(path) ? [readFileSync(path, "utf8")] : [];
  }));
}

/** The SKILL.md of a kept skill, its head in the plain form Hattera reads:
 * one line in quotes, so a quote at its end is not taken for the line's. */
export const skillMd = (name: string, description: string, text: string) =>
  `---\nname: ${name}\ndescription: "${description.replace(/\s+/g, " ").trim().replace(/"/g, "'")}"\n---\n${text}\n`;

const offerFor = (scope: SetupScope): LibrarySkillOffer => scope.kind === "everywhere" ? { to: "everyone" } : { to: "folder", folder: scope.path };
export const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");

interface Install { entry: string; title: string; name: string; md: string; scope: SetupScope; was: SetupSkill["was"] | "notes"; source: string; warnings: string[]; skipped: string[]; files: { path: string; content: Buffer; executable: boolean }[] }

/** Keeps the entries of `plan` named in `accepted`, or all of them. */
export async function keepSetup(deps: KeepDeps, found: FoundSetup, plan: SetupPlan, accepted?: ReadonlySet<string>): Promise<KeepReport> {
  const items = new Map(found.tools.flatMap((tool) => tool.items).map((item) => [item.path, item]));
  const wanted = <T extends { id: string }>(entries: readonly T[]) => accepted ? entries.filter((entry) => accepted.has(entry.id)) : [...entries];
  const record: SetupImport = { id: randomUUID(), at: (deps.now ?? Date.now)(), state: "keeping", steps: [], seen: Object.fromEntries([...items.values()].map((item) => [item.id, item.hash])) };
  const report: KeepReport = { importId: record.id, rules: 0, skills: 0, notes: 0, failed: [] };
  const step = (made: SetupStep) => {
    record.steps.push(made);
    writeImport(deps.dataDir, record);
  };
  writeImport(deps.dataDir, record);

  const names = new Set(Object.keys(readSkillLibraryIndex(deps.libraryRoot)));
  const freeName = (name: string) => {
    let free = name;
    for (let count = 2; names.has(free); count += 1) free = `${name.slice(0, 60)}-${count}`;
    names.add(free);
    return free;
  };
  const install = (made: Install): boolean => {
    step({ kind: "skill", entry: made.entry, name: made.name, sha256: hashOf(made.md), scope: made.scope, was: made.was });
    const kept = installLibrarySkill({ name: made.name, instructions: made.md, source: made.source, warnings: made.warnings, skippedFiles: made.skipped, files: made.files, offer: offerFor(made.scope),
      // The person saw it in the list and took it. One with a warning still waits to be read.
      reviewState: made.warnings.length ? "disabled" : "approved", root: deps.libraryRoot });
    if (!("error" in kept)) return true;
    record.steps.pop();
    writeImport(deps.dataDir, record);
    report.failed.push({ entry: made.entry, title: made.title, why: kept.error });
    return false;
  };

  // ── rules; a project's that has no home yet become its skill ──
  const homeless = new Map<string, SetupRule[]>();
  for (const rule of wanted(plan.rules)) {
    if (!deps.rules.takes(rule.scope)) {
      const key = rule.scope.kind === "project" ? rule.scope.path : "";
      homeless.set(key, [...(homeless.get(key) ?? []), rule]);
      continue;
    }
    const key = `${record.id}:${rule.id}`;
    step({ kind: "rule", entry: rule.id, key, home: deps.rules.id, topic: rule.topic, text: rule.text, scope: rule.scope });
    const why = deps.rules.add(key, rule);
    if (why === null) report.rules += 1;
    else {
      record.steps.pop();
      writeImport(deps.dataDir, record);
      homeless.set("", [...(homeless.get("") ?? []), rule]);
    }
  }
  for (const rules of homeless.values()) {
    const scope = rules[0]!.scope;
    const where = scope.kind === "project" ? basename(scope.path) : "";
    const name = freeName(slug(where ? `${where} rules` : "more rules"));
    const text = rules.map((rule) => rule.text.includes("\n") ? rule.text : `- ${rule.text}`).join("\n\n");
    const description = where ? `The person's rules for all work in ${where}. Read them before any work there.` : "More of the person's rules for all work. Read them before any work.";
    if (install({ entry: rules[0]!.id, title: name, name, md: skillMd(name, description, text), scope, was: "instructions", source: "setup", warnings: warningsOf(rules), skipped: [], files: [] })) report.rules += rules.length;
  }

  // ── skills, with their scripts ──
  for (const skill of wanted(plan.skills)) {
    const from = skill.was === "skill" ? items.get(skill.sources[0]!.path) : undefined;
    const { files, skipped } = await contentOf(skill, from);
    const name = freeName(skill.name);
    if (install({ entry: skill.id, title: skill.name, name, md: skillMd(name, skill.description, skill.text), scope: skill.scope, was: skill.was, source: `setup:${skill.sources[0]!.tool}`, warnings: warningsOf([skill]), skipped, files })) report.skills += 1;
  }

  // ── notes: one skill per place that lists them, a file for each ──
  const places = new Map<string, SetupNote[]>();
  for (const note of wanted(plan.notes)) {
    const key = note.scope.kind === "project" ? note.scope.path : "";
    places.set(key, [...(places.get(key) ?? []), note]);
  }
  for (const notes of places.values()) {
    const scope = notes[0]!.scope;
    const where = scope.kind === "project" ? basename(scope.path) : "";
    const name = freeName(slug(where ? `${where} notes` : "saved notes"));
    const files = notes.map((note, index) => ({ path: `notes/${String(index + 1).padStart(3, "0")}-${slug(note.title, "note").slice(0, 50).replace(/-+$/, "")}.md`, content: Buffer.from(`${note.text}\n`), executable: false }));
    const text = `Notes saved in earlier work. Read the one a task needs; they may be out of date.\n\n${notes.map((note, index) => `- ${note.title}: \`${files[index]!.path}\``).join("\n")}`;
    const description = `Notes the person's tools saved${where ? ` about ${where}` : ""}. Look here when something from earlier work${where ? " there" : ""} may matter.`;
    if (install({ entry: notes[0]!.id, title: name, name, md: skillMd(name, description, text), scope, was: "notes", source: "setup", warnings: warningsOf(notes), skipped: [], files })) report.notes += notes.length;
  }
  record.state = "kept";
  writeImport(deps.dataDir, record);
  return report;
}

const warningsOf = (entries: readonly (SetupRule | SetupSkill | SetupNote)[]) => [...new Set(entries.flatMap((entry) => entry.marks.flatMap((mark) => mark.kind === "warning" ? [mark.text] : [])))];

/** A skill's other files as they are now. One that holds a key is left out. */
async function contentOf(skill: SetupSkill, from: FoundItem | undefined): Promise<{ files: Install["files"]; skipped: string[] }> {
  const files: Install["files"] = [];
  const skipped = (from?.skipped ?? []).map((file) => file.path);
  for (const file of from?.files ?? []) {
    if (!skill.files.some((named) => named.path === file.path)) continue;
    const content = await readFile(file.source).catch(() => null);
    if (!content || !isInnerPath(file.path) || (!content.includes(0) && holdsKey(content.toString("utf8")))) skipped.push(file.path);
    else files.push({ path: file.path, content, executable: file.executable });
  }
  return { files, skipped };
}

/** Code is full of long random-looking names, so only a real key counts. */
const holdsKey = (text: string) => redactNeverSave(text).kinds.some((kind) => kind === "key" || kind === "card" || kind === "bank");

/** The home that has the rule. One that is not there now must not be taken
 * for a rule that is gone. */
export function homeOf(deps: KeepDeps, step: { home: RuleHome["id"] }): RuleHome {
  const home = [deps.rules, ...(deps.homes ?? [])].find((one) => one.id === step.home);
  if (!home) throw new Error("Hattera's memory cannot be read now, and some of these rules are in it");
  return home;
}
const hashesOf = (record: SetupImport, name: string) => record.steps.flatMap((step) => step.kind === "skill" && step.name === name ? [step.sha256] : []);

/** Takes one import back, last step first. Doing it twice changes nothing. */
export function undoSetup(deps: KeepDeps, importId: string): UndoReport | null {
  const record = readImports(deps.dataDir).find((one) => one.id === importId);
  if (!record) return null;
  const report: UndoReport = { removed: 0, stayed: [] };
  if (record.state === "undone") return report;
  const skills = new Set<string>();
  for (const made of [...record.steps].reverse()) {
    if (made.kind === "rule") {
      if (made.out) continue;
      const outcome = homeOf(deps, made).remove(made.key, made);
      if (outcome === "removed") report.removed += 1;
      else if (outcome === "changed") report.stayed.push({ title: made.text, why: "it was changed since" });
    } else {
      // Two steps for one skill: a change of its words was cut short.
      if (skills.has(made.name)) continue;
      skills.add(made.name);
      const outcome = removeLibrarySkill(made.name, hashesOf(record, made.name), deps.libraryRoot);
      if ("error" in outcome) report.stayed.push({ title: made.name, why: outcome.error });
      else if (outcome.removed) report.removed += 1;
    }
  }
  writeImport(deps.dataDir, { ...record, state: "undone" });
  return report;
}
