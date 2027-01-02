// Bring your setup, piece 6: a kept setup in other words, and back. What is
// kept is looked at piece by piece, always in the person's own words; a new
// wording takes the place of the old one where it stood, and the person's
// words stay written down beside it (imports.json), so any piece can be put
// back at any time and a later rewrite never builds on an earlier one.
import { existsSync, readFileSync } from "node:fs";

import { DESCRIPTION_MAX, parseSkillMd } from "../../shared/skill-md.ts";
import type { SetupPiece } from "../../shared/bring-setup.ts";
import { STANDING_RULE_MAX } from "../knowledge/store.ts";
import { librarySkillFilePath, readLibrarySkillFile, rewordLibrarySkill } from "../skill-library.ts";
import { hashOf, homeOf, readImports, skillMd, writeImport, type KeepDeps, type KeepFailure, type SetupImport, type SetupStep } from "./keep.ts";
import { pointsOf, withoutMark } from "./points.ts";

type RuleStep = Extract<SetupStep, { kind: "rule" }>;
type SkillStep = Extract<SetupStep, { kind: "skill" }>;
/** A piece as it is kept now: `now` null when the person took it out. */
export interface KeptPiece extends SetupPiece { now: string | null }
/** `text` null takes the piece out; the person's own words put it back. */
export interface PieceChange { id: string; text: string | null }
export interface RewordReport { changed: number; failed: KeepFailure[] }

const PART_MAX = 20_000;

interface Part { id: string; raw: string; text: string; topic: string; at: number }
/** The pieces of a skill made from instructions, and where each stands. One
 * that is not in there word for word, as with a comment in it, is left be. */
function partsOf(step: SkillStep, body: string): Part[] {
  const parts: Part[] = [];
  let from = 0;
  pointsOf(body).forEach((point, index) => {
    const at = body.indexOf(point.text, from);
    if (at < 0) return;
    from = at + point.text.length;
    parts.push({ id: `${step.entry}:${index}`, raw: point.text, text: withoutMark(point.text), topic: point.headings.join(" / "), at });
  });
  return parts;
}
const aboutId = (step: SkillStep) => `${step.entry}:description`;

function originalOf(deps: KeepDeps, step: SkillStep): { md: string; description: string; body: string } | null {
  const md = step.original ?? readLibrarySkillFile(step.name, deps.libraryRoot);
  const parsed = md === null ? null : parseSkillMd(md);
  return md === null || !parsed || "error" in parsed ? null : { md, description: parsed.description, body: parsed.body.replace(/\n$/, "") };
}

/** What can be said clearer in an import: its rules, the parts of skills
 * made from instructions, and the lines that say when a skill is used. What
 * the person changed or removed since is theirs, and is not among them. */
export function keptPieces(deps: KeepDeps, importId: string): KeptPiece[] {
  const record = settled(deps, importId);
  if (!record) return [];
  return record.steps.flatMap((step): KeptPiece[] => {
    if (step.kind === "rule") {
      if (!step.out && !homeOf(deps, step).has(step.key, step.text)) return [];
      return [{ id: step.entry, kind: "rule", scope: step.scope, topic: step.topic, text: step.original ?? step.text, max: STANDING_RULE_MAX, now: step.out ? null : step.text }];
    }
    if (step.was === "notes" || readLibrarySkillFile(step.name, deps.libraryRoot) === null) return [];
    const original = originalOf(deps, step);
    if (!original) return [];
    const now = (id: string, text: string) => step.words && id in step.words ? step.words[id]! : text;
    if (step.was !== "instructions") return [{ id: aboutId(step), kind: "description", scope: step.scope, topic: step.name, text: original.description, about: original.body, max: DESCRIPTION_MAX, now: now(aboutId(step), original.description) }];
    return partsOf(step, original.body).map((part) => ({ id: part.id, kind: "part", scope: step.scope, topic: part.topic || step.name, text: part.text, max: PART_MAX, now: now(part.id, part.text) }));
  });
}

/** Changes the words of pieces of one import, each written down before it is
 * made. One that cannot be changed is named and keeps the words it has. */
export function rewordSetup(deps: KeepDeps, importId: string, changes: readonly PieceChange[]): RewordReport {
  const report: RewordReport = { changed: 0, failed: [] };
  const record = settled(deps, importId);
  if (!record || record.state !== "kept") return { changed: 0, failed: changes.map(({ id, text }) => ({ entry: id, title: text ?? "", why: "this import is not kept any more" })) };
  const wanted = new Map(changes.map((change) => [change.id, change.text]));
  for (const step of record.steps) {
    if (step.kind === "rule") {
      if (!wanted.has(step.entry)) continue;
      const text = wanted.get(step.entry)!;
      wanted.delete(step.entry);
      const why = rewordRule(deps, record, step, text);
      if (why) report.failed.push({ entry: step.entry, title: step.original ?? step.text, why });
      else report.changed += 1;
      continue;
    }
    const mine = [...wanted].filter(([id]) => id.startsWith(`${step.entry}:`));
    if (!mine.length) continue;
    for (const [id] of mine) wanted.delete(id);
    const why = rewordSkill(deps, record, step, mine);
    if (why) report.failed.push(...mine.map(([id]) => ({ entry: id, title: step.name, why })));
    else report.changed += mine.length;
  }
  for (const [id, text] of wanted) report.failed.push({ entry: id, title: text ?? "", why: "it is not in this import" });
  return report;
}

/** Puts `made` beside `step`, runs the change, then leaves only the one that
 * holds: a crash in between leaves both, and an undo or settled() knows. */
function change(deps: KeepDeps, record: SetupImport, step: SetupStep, made: SetupStep, run: () => string | null): string | null {
  const at = record.steps.indexOf(step);
  record.steps.splice(at + 1, 0, made);
  writeImport(deps.dataDir, record);
  const why = run();
  record.steps.splice(why === null ? at : at + 1, 1);
  writeImport(deps.dataDir, record);
  return why;
}

function rewordRule(deps: KeepDeps, record: SetupImport, step: RuleStep, text: string | null): string | null {
  const home = homeOf(deps, step);
  const words = step.original ?? step.text;
  const { original: _original, out: _out, ...same } = step;
  if (text === null) {
    if (step.out) return null;
    return change(deps, record, step, { ...same, text: step.text, ...(step.original ? { original: step.original } : {}), out: true }, () => home.remove(step.key, step) === "removed" ? null : "it was changed since");
  }
  if (!step.out && text === step.text) return null;
  // Another key each time: a home adds a key only once.
  const turn = Number(/#(\d+)$/.exec(step.key)?.[1] ?? 0) + 1;
  const made: RuleStep = { ...same, key: `${step.key.replace(/#\d+$/, "")}#${turn}`, text, ...(text === words ? {} : { original: words }) };
  return change(deps, record, step, made, () => step.out ? home.add(made.key, made) : home.reword(step, made, step.scope));
}

function rewordSkill(deps: KeepDeps, record: SetupImport, step: SkillStep, changes: readonly (readonly [string, string | null])[]): string | null {
  const original = originalOf(deps, step);
  if (!original) return "it was changed since";
  const parts = step.was === "instructions" ? partsOf(step, original.body) : [];
  const known = new Map([...parts.map((part) => [part.id, part.text] as const), ...(step.was === "instructions" || step.was === "notes" ? [] : [[aboutId(step), original.description] as const])]);
  const words: Record<string, string | null> = { ...step.words };
  for (const [id, text] of changes) {
    if (!known.has(id)) return "it is not in this skill";
    if (text === known.get(id)) delete words[id];
    else words[id] = text;
  }
  const changed = Object.keys(words).length > 0;
  let body = "";
  let from = 0;
  for (const part of parts) if (part.id in words) {
    body += original.body.slice(from, part.at) + inPlace(part, words[part.id]!);
    from = part.at + part.raw.length;
  }
  body += original.body.slice(from);
  const md = changed ? skillMd(step.name, words[aboutId(step)] ?? original.description, body) : original.md;
  const { original: _original, words: _words, ...same } = step;
  const sha256 = hashOf(md);
  if (sha256 === step.sha256) return null;
  return change(deps, record, step, { ...same, sha256, ...(changed ? { original: original.md, words } : {}) }, () => {
    const outcome = rewordLibrarySkill(step.name, [step.sha256], md, deps.libraryRoot);
    return "error" in outcome ? outcome.error : null;
  });
}

/** New words behind the list mark the old ones had, its other lines under it. */
function inPlace(part: Part, text: string | null): string {
  if (text === null) return "";
  const mark = part.raw.slice(0, part.raw.length - part.text.length);
  return mark + text.replace(/\n/g, `\n${" ".repeat(mark.length)}`);
}

/** The import, with any change a crash cut short brought to its end: of two
 * steps for one thing, the second stays when its words are in place. */
function settled(deps: KeepDeps, importId: string): SetupImport | null {
  const record = readImports(deps.dataDir).find((one) => one.id === importId) ?? null;
  const at = record?.state === "kept" ? record.steps.findIndex((step, index) => step.kind === record.steps[index + 1]?.kind && step.entry === record.steps[index + 1]!.entry) : -1;
  if (!record || at < 0) return record;
  const [old, made] = [record.steps[at]!, record.steps[at + 1]!];
  const steps = record.steps.filter((step) => step !== (holds(deps, old, made) ? old : made));
  writeImport(deps.dataDir, { ...record, steps });
  return { ...record, steps };
}

function holds(deps: KeepDeps, old: SetupStep, made: SetupStep): boolean {
  if (made.kind === "rule") return made.out ? !homeOf(deps, made).has(old.kind === "rule" ? old.key : "", made.text) : homeOf(deps, made).has(made.key, made.text);
  const path = librarySkillFilePath(made.name, deps.libraryRoot);
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  // Its words may be written and its entry not: that is finished here.
  return hashOf(text) === made.sha256 && old.kind === "skill" && !("error" in rewordLibrarySkill(made.name, [old.sha256], text, deps.libraryRoot));
}
