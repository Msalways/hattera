// K-05: extraction. One structured model call per job (on the router's pick,
// K-04), then deterministic checks, then the facts that pass land, with
// their sources and enrichment terms, in one transaction.
//
// Usable before review (memory eval fix M4, the owner's decision of
// 2026-12-18): a fact lands `active`, served at once, with an open
// `accept_fact` review item that marks it "not yet reviewed" for the review
// list (review.ts), where the owner can still accept, edit or reject it. A
// sensitive fact (health, or personal: beliefs, sexuality, politics, legal or
// money troubles) lands `proposed` and waits for the owner, as every fact
// did before. Sensitivity is the answer's, and always `health` for a
// predicate that is about health (HEALTH_PREDICATES), so the pinned core
// puts health first without an owner edit.
//
// The checks, each counted when it rejects a fact:
// - quote: the quoted span is found verbatim in its episode, after NFC and
//   collapsing whitespace; the source keeps the episode's own text at the
//   offsets found, so the store's span check (K-1) holds.
// - predicate: in the vocabulary (hattera.db 0051), and fitting the scope
//   the fact is filed in (memory eval fix M7, 0075): a job is offered only
//   the predicates that fit its episodes' scope (in a project's
//   conversation, also the owner's personal and work preference scopes),
//   and a fact whose predicate belongs elsewhere is refused.
// - never_infer: the fact's fingerprint is not one the owner retracted for
//   good in its scope.
// - trust (KS10): a fact about a principal (the owner, a peer) quotes that
//   principal's own words. A sentence in a bot's reply, or another person's
//   line, never becomes a fact about the owner; an instruction written into
//   an episode gives nothing the owner did not say.
// - invalid: an answer fact that is malformed, quotes an episode outside
//   the job, or gives a date that does not exist.
// - duplicate: the same subject, predicate and statement is already
//   proposed or active, or twice in one answer.
// - never_save (memory eval fix M3): the statement, value, subject or a
//   search term holds a credential, password, code, card, bank or
//   government number, or the mark of one masked (never-save.ts).
// Each rejected fact also leaves an `extract.rejected` ledger row against the
// episode it quoted (memory fix 22): the reason, the job's key, and the
// predicate, subject kind, asked scope or wrong answer keys, never its words.
// An object the answer wrote as an entity of a kind that is no entity kind is
// kept as the fact's value (extract-prompt.ts), and leaves an
// `extract.converted` ledger row the same way: what was converted, the job's
// key and the predicate, never the words.
// Standing rules (benchmark fix F2a, 0092): an owner's explicit instruction
// for all later work (`standing_rule`) is kept in the owner's own words.
// - The rule is taken from the episode, not from the answer: the quoted span
//   is widened to the list item (its wrapped lines and sub-items included)
//   or the sentence that holds it (ruleRegion), and that text is the fact's
//   statement, value and source span. The answer's value only points at the
//   rule, so a value or a quote cut short, or a value in other words, still
//   stores the whole rule. Where the episode holds the value past the region
//   the region grows to cover it. Never stored cut without a word: a region
//   that still reads as cut (looksCut), or a value found apart from the
//   quote's rule, lands `proposed`, for the owner's review.
// - Only the owner's own words in a conversation (a `message` episode) in
//   the owner's own or a project's conversation give one (else `trust`).
// - Filed in the project its subject names (a registered project by name or
//   id), else, in a project's conversation, that project; in the owner's
//   own conversation a rule for a project not registered yet is held in the
//   owner's work preferences with that project, by name, as its subject,
//   until the project is registered (held-rules.ts moves it then). A rule
//   whose subject is the owner goes to the owner's work preferences; any
//   other subject is `invalid`.
// - One sentence gives one fact: a `prefers` fact quoted from inside a
//   standing rule of the same job is dropped as `duplicate`.
// - The answer's label (its statement) becomes a search term, never the
//   rule's text.
// Enrichment terms are lower-cased, de-duplicated, capped at 8, and a term
// whose every word is already in the statement is dropped.
//
// Dates (memory eval fix M6): valid_from is when a fact starts to hold. A
// plan or a deadline (EVENT_PREDICATES) holds from the day it was made, so a
// valid_from after the day it was said (the day it happens, as a model may
// give it) becomes that day; the day it happens stays in the statement. A
// future change of state ("from 4 January I join Initech") keeps its date.
//
// Scope (memory eval fix M1): a fact lands in its episodes' scope, except in
// a project's conversation (episodes in `project:<id>`), where a fact quoted
// from the owner's own words goes where its answer files it: the project,
// the owner's personal scope, or their work preferences (factScope). In the
// owner's own conversation (`personal:owner`) the owner's work preferences go
// to `work_prefs:owner` too (memory fix 22): coding bots read that scope, not
// the owner's personal one. A peer's or a bot's words never leave the
// episodes' scope.
//
// Idempotency: the key is the episode ids plus the extractor version. A job
// whose key already has a result adds nothing and calls no model; the same
// key with a different payload is an ExtractionConflictError.
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { inTransaction } from "../routing/transaction.ts";
import type { KnowledgeTrust } from "../../shared/knowledge.ts";
import { extractionHead, extractionPrompt, parseAnswer, type AnswerFact, type FactScope, type PromptEntity, type PromptFact } from "./extract-prompt.ts";
import { EXTRACTOR_VERSION, type KnowledgeJobs } from "./jobs.ts";
import { applyDecisions, conflictPairs, conflictPrompt, leaveUndecided, parseDecisions, type ConflictAnswer, type ConflictReport } from "./conflicts.ts";
import { KnowledgeNoModelError } from "./extract-route.ts";
import { hasNeverSave } from "./never-save.ts";
import { factFingerprint, fitsScope, readPredicates, STANDING_RULE } from "./predicates.ts";
import { findEntity, isPrincipalName, resolveEntity, type NameVectors } from "./resolve.ts";
import { normaliseName, STANDING_RULE_MAX, type EntityKind, type FactSensitivity, type KnowledgeActor, type KnowledgeStore } from "./store.ts";

export const EXTRACT_ACTOR: KnowledgeActor = "system:knowledge-extract";
export const MAX_TERMS = 8;
/** The longest standing-rule label kept as a search term. */
const RULE_LABEL_MAX = 80;
/** The predicate a standing rule said once must not also give (a liking). */
const RULE_SHADOWS = "prefers";
/** Candidate entities named in the prompt, and active facts about them. */
const MAX_PROMPT_ENTITIES = 20;
const MAX_PROMPT_FACTS = 10;
/** Imported episodes per job for "propose facts from imported memory". */
export const IMPORT_BATCH = 20;

export type RejectReason = "invalid" | "quote" | "predicate" | "never_infer" | "trust" | "duplicate" | "never_save";

export interface ExtractionReport {
  accepted: number;
  rejected: Record<RejectReason, number>;
  /** K-06: the change-over-time check ran for this extraction's facts. */
  conflictsChecked?: boolean;
  conflicts?: ConflictReport;
}

export interface ExtractionResult {
  factIds: number[];
  report: ExtractionReport;
  /** The key already had a result: nothing was asked or added. */
  replayed: boolean;
}

export class ExtractionConflictError extends Error {
  constructor(key: string) {
    super(`extraction ${key} was already recorded with a different result`);
    this.name = "ExtractionConflictError";
  }
}

export interface ExtractDeps {
  db: DatabaseSync;
  store: Pick<KnowledgeStore, "addEntity" | "addFact" | "addReview" | "supersede" | "recordRejected" | "recordConverted">;
  /** A model call on the router's pick; resolves with its reply. A job makes
   * at most two: the extraction, and the conflict check when one is due. */
  call(prompt: string): Promise<string>;
  now?: () => number;
  /** K-19: vectors of entity names for the embedding tier of resolution,
   * when the vector search add-on is on (null otherwise). */
  nameVectors?: (names: readonly string[]) => Promise<NameVectors | null>;
}

/** Live entity names a job's names may resolve to, per scope, at most. */
const NAME_TIER_LIMIT = 1_000;

interface EpisodeRow {
  id: number;
  kind: string;
  principal: string;
  trust: KnowledgeTrust;
  scope: string;
  occurred_at: number;
  text: string;
}

interface Accepted {
  scope: string;
  sensitivity: FactSensitivity;
  subject: { kind: EntityKind; name: string };
  predicate: string;
  object: { kind: EntityKind; name: string } | { literal: string };
  statement: string;
  source: { episodeId: number; quotedSpan: string; start: number; end: number };
  validFrom: number | null;
  confidence: number;
  trust: KnowledgeTrust;
  terms: string[];
  /** A standing rule: the span its answer quoted, within its source. */
  ruleQuote?: { start: number; end: number };
  /** Waits for the owner's review (proposed) though not sensitive. */
  review?: true;
}

/** Where a checked fact is filed and what it says, before the checks every
 * fact shares. */
interface Filing {
  filed: string;
  subject: { kind: EntityKind; name: string };
  object: Accepted["object"];
  statement: string;
  /** Search terms before cleaning. */
  terms: readonly string[];
  /** The source span when it is not the quote's: a standing rule's whole
   * item or sentence. */
  span?: { start: number; end: number };
  /** Its words could not be located for sure: filed for the owner's review. */
  review?: true;
}

/** A fact the answer gave that extraction dropped: the episode it is
 * recorded against (the one it quoted, else the job's first) and the
 * ledger's detail, which names the reason and never the fact's words. */
interface Rejection {
  episodeId: number;
  detail: { reason: RejectReason; key: string; fields?: string[]; predicate?: string; subjectKind?: string; scope?: FactScope };
}

/** A predicate name as the registry writes them (0051): only such a name is
 * kept in the ledger, so a model's free text never is. */
const PREDICATE_NAME = /^[a-z][a-z_]{0,63}$/;

/** The idempotency key of an extraction: its episodes and the extractor. */
export function extractionKey(episodeIds: readonly number[], extractorVersion = EXTRACTOR_VERSION): string {
  return `extract:${[...episodeIds].sort((a, b) => a - b).join(",")}:${extractorVersion}`;
}

/** Where `quote` sits in `text`, comparing after NFC and with every run of
 * whitespace as one space; offsets are in `text` itself. Null when it is not
 * there verbatim. */
export function findSpan(text: string, quote: string): { start: number; end: number } | null {
  if (text.normalize("NFC") !== text) return null;
  const wanted = quote.normalize("NFC").replace(/\s+/g, " ").trim();
  if (!wanted) return null;
  let value = "";
  const map: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (/\s/.test(char)) {
      if (value && !value.endsWith(" ")) {
        value += " ";
        map.push(index);
      }
      continue;
    }
    value += char;
    map.push(index);
  }
  const at = value.indexOf(wanted);
  if (at < 0) return null;
  return { start: map[at]!, end: map[at + wanted.length - 1]! + 1 };
}

const words = (text: string) => text.toLowerCase().normalize("NFC").split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** Enrichment terms as stored: lower case, single spaces, no repeats, none
 * that only repeats the statement's words, at most MAX_TERMS. */
export function cleanTerms(terms: readonly string[], statement: string): string[] {
  const said = new Set(words(statement));
  const kept: string[] = [];
  for (const raw of terms) {
    const term = raw.toLowerCase().normalize("NFC").replace(/\s+/g, " ").trim();
    if (!term || kept.includes(term)) continue;
    const termWords = words(term);
    if (!termWords.length || termWords.every((word) => said.has(word))) continue;
    kept.push(term);
    if (kept.length === MAX_TERMS) break;
  }
  return kept;
}

/** YYYY-MM-DD as the start of that local day; null when no such day. */
function localDate(value: string): number | null {
  const [year, month, day] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date.getTime() : null;
}

const objectText = (object: Accepted["object"]) => ("literal" in object ? object.literal : object.name);

const PROJECT_PREFIX = "project:";

/** Predicates whose facts are events with a date of their own (memory eval
 * fix M6): a plan or a deadline holds from the day it was made, while the
 * day it happens is in its statement. Its valid_from is never after the day
 * it was said, so retrieval, which hides a fact until its valid_from, finds
 * it before the day it happens. */
export const EVENT_PREDICATES: ReadonlySet<string> = new Set(["plans", "deadline"]);

/** Predicates whose facts are about health whatever the answer says. */
export const HEALTH_PREDICATES: ReadonlySet<string> = new Set(["allergic_to"]);

/** A fact's sensitivity: health for a health predicate, else the answer's. */
export function factSensitivity(predicate: string, asked: "health" | "personal" | undefined): FactSensitivity {
  return HEALTH_PREDICATES.has(predicate) ? "health" : asked ?? "normal";
}

/** The project a job's episodes come from, or null outside a project. */
export const projectOfScope = (scope: string): string | null => (scope.startsWith(PROJECT_PREFIX) ? scope.slice(PROJECT_PREFIX.length) : null);

/** The project as the prompt names it: its name, which the model writes as
 * the subject of the project's facts. A scope's id is a ULID the owner never
 * says, so it is used only for a project no longer registered. */
function projectName(db: DatabaseSync, scope: string): string | null {
  const id = projectOfScope(scope);
  if (id === null) return null;
  const row = db.prepare("SELECT name FROM projects WHERE id = ?").get(id) as { name: string } | undefined;
  return row?.name ?? id;
}

/** The owner's own scope: their 1:1 conversations with their bots. */
const OWNER_SCOPE = "personal:owner";
/** The owner as a principal entity's name. */
const OWNER_PRINCIPAL = "owner";

/** Where a fact is filed: its episodes' scope, except for the owner's own
 * words. In a project's conversation the answer files those under the
 * project (the default), the owner's personal scope or their work
 * preferences; in the owner's own conversation (personal:owner) a work
 * preference goes to their work preferences (memory fix 22), so coding bots,
 * which read work_prefs:owner and not the owner's personal scope, see how
 * the owner wants work done wherever the owner said it.
 *
 * A sensitive fact (health, personal) about the owner, said in the owner's
 * own or a project's conversation, is filed in the owner's personal scope
 * whatever scope the answer gave it, before anything else: a conversation
 * comes to be in a project by what it delegated (project-scope-plan 4.5),
 * and the owner's sensitive remarks stay where only the owner's own roles
 * read them. Any other sensitive fact (a project's) stays where it was said;
 * it lands proposed and is read only under a grant for its scope's
 * sensitive facts. */
export function factScope(episodeScope: string, trust: KnowledgeTrust, asked: FactScope | undefined,
  about: { sensitivity: FactSensitivity; subjectIsOwner: boolean } = { sensitivity: "normal", subjectIsOwner: false }): string {
  if (trust !== "owner") return episodeScope;
  const ownerOwn = projectOfScope(episodeScope) !== null || episodeScope === OWNER_SCOPE;
  if (ownerOwn && about.subjectIsOwner && about.sensitivity !== "normal") return OWNER_SCOPE;
  if (asked === "work_prefs" && ownerOwn) return "work_prefs:owner";
  if (projectOfScope(episodeScope) === null) return episodeScope;
  if (asked === "personal") return OWNER_SCOPE;
  return episodeScope;
}

/** The registered project a standing rule's subject names, as its scope and
 * the name its subject entity takes: by id or name (case aside, when only
 * one matches). Null when it names none. */
function ruleProject(db: DatabaseSync, name: string): { scope: string; name: string } | null {
  const wanted = name.trim();
  const rows = db.prepare("SELECT id, name FROM projects WHERE id = ?1 OR lower(name) = lower(?1)").all(wanted) as { id: string; name: string }[];
  const found = rows.find((row) => row.id === wanted || row.name === wanted) ?? (rows.length === 1 ? rows[0] : undefined);
  return found ? { scope: `${PROJECT_PREFIX}${found.id}`, name: found.name } : null;
}

/** A list item's marker (a number with a dot or bracket, or a bullet), with
 * its indent: an item holds the lines after it up to a blank line or a
 * marker at the same or a shallower indent, its sub-items included. */
const LIST_MARKER = /^([ \t]*)(?:\d{1,3}[.)]|[-*\u2022+])[ \t]+/;
const BLANK = /^[ \t]*$/;
/** What may close a sentence after its ".", "!" or "?". */
const CLOSERS = /["'\u201d\u2019)\]]/;
/** The last character of a rule that reads as finished. */
const FINISHED = /[.!?:;"'\u201d\u2019)\]`]$/;

/** Whether a sentence ends at the "." "!" or "?" at `at`, and where: it is
 * followed by closers, then whitespace or the end of the paragraph. A line
 * end alone never ends a sentence. Never a boundary: a mark inside an inline
 * code span (backticks), whose words are one token; a dot inside a URL, path
 * or number, which no whitespace follows; and an abbreviation's dot, after a
 * single letter ("J.") or a short dotted token ("e.g.", "i.e."). A boundary
 * is certain before the paragraph's end or a word that does not start in
 * lower case; before a lower-case word it is uncertain ("etc. before",
 * "vs. npm" read the same as "check. pnpm lint"), and no list of
 * abbreviations decides it. */
function endsSentence(text: string, at: number, from: number, limit: number): { next: number; certain: boolean } | null {
  if (!/[.!?]/.test(text[at]!)) return null;
  let next = at + 1;
  while (next < limit && CLOSERS.test(text[next]!)) next += 1;
  if (next < limit && !/\s/.test(text[next]!)) return null;
  if ((text.slice(from, at).match(/`/g)?.length ?? 0) % 2 === 1) return null;
  if (text[at] === ".") {
    let word = at;
    while (word > from && !/\s/.test(text[word - 1]!)) word -= 1;
    const before = text.slice(word, at).replace(/^["'([\u201c\u2018]+/, "");
    if (/^\p{L}$/u.test(before) || /^(?:\p{L}\.){1,3}\p{L}$/u.test(before)) return null;
  }
  let word = next;
  while (word < limit && /\s/.test(text[word]!)) word += 1;
  return { next, certain: word >= limit || !/\p{Ll}/u.test(text[word]!) };
}

/** Where the rule that `start`..`end` (a quoted span) points at lies in
 * `text`: from the start of the list item or sentence holding `start` to
 * the end of the one holding the span's last character. A list item runs
 * from its marker (left out) to a blank line or a marker at its own or a
 * shallower indent, so wrapped lines and sub-items are its own. Outside a
 * list, a paragraph runs to a blank line or a list marker, and a sentence
 * in it ends only where endsSentence says, never at a line end alone.
 * Always found: at worst the span's own paragraph. */
export function ruleRegion(text: string, start: number, end: number): { start: number; end: number; unsure?: true } {
  let unsure = false;
  const lines: { start: number; end: number; text: string }[] = [];
  for (let from = 0; ;) {
    const next = text.indexOf("\n", from);
    const to = next < 0 ? text.length : next;
    lines.push({ start: from, end: to, text: text.slice(from, to) });
    if (next < 0) break;
    from = next + 1;
  }
  const lineAt = (at: number) => lines.findIndex((line) => at <= line.end);
  const marker = (index: number) => LIST_MARKER.exec(lines[index]!.text);
  const blank = (index: number) => BLANK.test(lines[index]!.text);
  /** The item a line belongs to: the nearest marker above it in its block. */
  const itemOf = (index: number): number | null => {
    for (let at = index; at >= 0 && !blank(at); at -= 1) if (marker(at)) return at;
    return null;
  };
  const itemEnd = (item: number): number => {
    const indent = marker(item)![1]!.length;
    let last = item;
    while (last + 1 < lines.length && !blank(last + 1)) {
      const next = marker(last + 1);
      if (next && next[1]!.length <= indent) break;
      last += 1;
    }
    return lines[last]!.end;
  };
  /** The paragraph (outside a list) holding a line, as offsets. */
  const paragraphOf = (index: number): { start: number; end: number } => {
    let first = index, last = index;
    while (first > 0 && !blank(first - 1) && !marker(first - 1)) first -= 1;
    while (last + 1 < lines.length && !blank(last + 1) && !marker(last + 1)) last += 1;
    return { start: lines[first]!.start, end: lines[last]!.end };
  };
  /** A sentence runs between certain boundaries; an uncertain one inside
   * the rule's sentence makes the region unsure, and the rule waits for the
   * owner with the whole text up to the certain boundaries. */
  const sentenceStart = (at: number) => {
    const paragraph = paragraphOf(lineAt(at));
    let from = paragraph.start, crossed = false;
    for (let index = paragraph.start; index < at; index += 1) {
      const boundary = endsSentence(text, index, paragraph.start, paragraph.end);
      if (boundary === null || boundary.next > at) continue;
      if (boundary.certain) {
        from = boundary.next;
        crossed = false;
      } else crossed = true;
    }
    if (crossed) unsure = true;
    return from;
  };
  const sentenceEnd = (at: number) => {
    const paragraph = paragraphOf(lineAt(at));
    for (let index = Math.max(at, paragraph.start); index < paragraph.end; index += 1) {
      const boundary = endsSentence(text, index, paragraph.start, paragraph.end);
      if (boundary === null) continue;
      if (boundary.certain) return boundary.next;
      unsure = true;
    }
    return paragraph.end;
  };
  const first = itemOf(lineAt(start)), last = itemOf(lineAt(Math.max(start, end - 1)));
  let from = first !== null ? lines[first]!.start + marker(first)![0].length : sentenceStart(start);
  let to = last !== null ? itemEnd(last) : sentenceEnd(Math.max(start, end - 1));
  while (from < to && /\s/.test(text[from]!)) from += 1;
  while (to > from && /\s/.test(text[to - 1]!)) to -= 1;
  return { start: from, end: to, ...(unsure ? { unsure: true as const } : {}) };
}

/** Whether a rule's region reads as cut short: it does not end as a finished
 * sentence or item would, and more words follow it on its line. */
export function looksCut(text: string, region: { start: number; end: number }): boolean {
  const lineEnd = text.indexOf("\n", region.end);
  const rest = text.slice(region.end, lineEnd < 0 ? text.length : lineEnd);
  return !FINISHED.test(text.slice(region.start, region.end)) && /\S/.test(rest);
}

/** The scopes a job's facts may be filed in, whose vocabulary it is offered. */
function filedScopes(scope: string): string[] {
  if (projectOfScope(scope) !== null) return [scope, OWNER_SCOPE, "work_prefs:owner"];
  return scope === OWNER_SCOPE ? [scope, "work_prefs:owner"] : [scope];
}

export async function extractEpisodes(deps: ExtractDeps, input: { episodeIds: readonly number[]; jobId?: number }): Promise<ExtractionResult> {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const key = extractionKey(input.episodeIds);
  const recorded = () => db.prepare("SELECT payload_hash, fact_ids_json, report_json FROM extraction_result WHERE idempotency_key = ?").get(key) as
    { payload_hash: string; fact_ids_json: string; report_json: string } | undefined;
  const before = recorded();
  if (before) {
    const factIds = JSON.parse(before.fact_ids_json) as number[];
    const report = JSON.parse(before.report_json) as ExtractionReport;
    // Stopped between the facts and their conflict check: finish that.
    if (!report.conflictsChecked) await checkConflicts(deps, key, factIds, report);
    return { factIds, report, replayed: true };
  }

  const episodes = input.episodeIds.map((id) => {
    const row = db.prepare("SELECT id, kind, principal, trust, scope, occurred_at, text FROM episode WHERE id = ?").get(id) as EpisodeRow | undefined;
    if (!row) throw new Error(`episode ${id} does not exist`);
    return { ...row, id: Number(row.id), occurred_at: Number(row.occurred_at) };
  });
  if (!episodes.length) throw new Error("an extraction needs at least one episode");
  const scope = episodes[0]!.scope;
  if (episodes.some((episode) => episode.scope !== scope)) throw new Error("an extraction's episodes share one scope");
  const audience = (db.prepare("SELECT principal FROM episode_audience WHERE episode_id = ? ORDER BY principal").all(episodes[0]!.id) as { principal: string }[])
    .map((row) => row.principal);

  // What the episodes name that is already known, and a few facts about it.
  const said = normaliseName(episodes.map((episode) => episode.text).join("\n"));
  const named = (db.prepare(`SELECT e.id, e.kind, e.canonical_name, e.normalised_name,
      (SELECT group_concat(a.normalised_alias, '\n') FROM entity_alias a WHERE a.entity_id = e.id) AS aliases
    FROM entity e WHERE e.scope = ? AND e.merged_into IS NULL ORDER BY e.id DESC LIMIT 500`).all(scope) as
    { id: number; kind: string; canonical_name: string; normalised_name: string; aliases: string | null }[])
    .filter((entity) => [entity.normalised_name, ...(entity.aliases?.split("\n") ?? [])].some((name) => name && said.includes(name)))
    .slice(0, MAX_PROMPT_ENTITIES);
  const entities: PromptEntity[] = named.map((entity) => ({ id: Number(entity.id), kind: entity.kind, name: entity.canonical_name }));
  const facts: PromptFact[] = entities.length ? (db.prepare(`SELECT e.canonical_name AS subject, f.predicate, f.statement FROM fact f JOIN entity e ON e.id = f.subject_entity_id
    WHERE f.status = 'active' AND f.scope = ? AND f.subject_entity_id IN (${entities.map(() => "?").join(",")}) ORDER BY f.id DESC LIMIT ?`)
    .all(scope, ...entities.map((entity) => entity.id), MAX_PROMPT_FACTS) as unknown as PromptFact[]) : [];

  // M7: the vocabulary that fits where this job's facts may be filed.
  const project = projectName(db, scope);
  const predicates = readPredicates(db, filedScopes(scope));
  const prompt = extractionPrompt(extractionHead(predicates), {
    project, entities, facts, episodes: episodes.map((episode) => ({ id: episode.id, principal: episode.principal, trust: episode.trust, occurredAt: episode.occurred_at, text: episode.text })),
  });
  const reply = await deps.call(prompt);
  const answer = parseAnswer(reply);

  const report: ExtractionReport = { accepted: 0, rejected: { invalid: 0, quote: 0, predicate: 0, never_infer: 0, trust: 0, duplicate: 0, never_save: 0 } };
  const vocabulary = new Map(predicates.map((predicate) => [predicate.name, predicate]));
  const byId = new Map(episodes.map((episode) => [episode.id, episode]));
  const blocked = db.prepare("SELECT 1 FROM never_infer WHERE fingerprint = ? AND scope = ?");
  const seen = new Set<string>();
  const accepted: Accepted[] = [];
  // Every fact the answer gave and extraction dropped, with its reason, for
  // the ledger (memory fix 22): a count alone could not say why a job that
  // was answered stored nothing.
  const rejections: Rejection[] = [];
  const episodeOf = (id: number | null) => (id !== null && byId.has(id) ? id : episodes[0]!.id);
  const reject = (reason: RejectReason, episode: number | null, detail: Omit<Rejection["detail"], "reason" | "key">) => {
    report.rejected[reason] += 1;
    rejections.push({ episodeId: episodeOf(episode), detail: { reason, key, ...detail } });
  };
  for (const problem of answer.malformed) reject("invalid", problem.episode, { fields: problem.fields });
  // Each fact whose object the answer gave in the wrong key and was read as
  // a value, by name only, so a job's ledger says what was read differently.
  const conversions = answer.facts.filter((fact) => fact.objectAsValue).map((fact) => ({
    episodeId: episodeOf(fact.quote.episode),
    detail: { conversion: "object_as_value", key, ...(PREDICATE_NAME.test(fact.predicate) ? { predicate: fact.predicate } : {}) },
  }));
  const checked: { fact: AnswerFact; verdict: Accepted }[] = [];
  for (const fact of answer.facts) {
    const verdict = check(fact);
    if (typeof verdict === "string") rejectFact(fact, verdict);
    else checked.push({ fact, verdict });
  }
  // One sentence gives one fact: a preference quoted from inside a standing
  // rule is that rule said again, not a liking of its own.
  // Compared with the rule's own quote, not its widened sentence, so a liking
  // said beside a rule in one sentence is kept.
  const rules = checked.filter(({ verdict }) => verdict.ruleQuote).map(({ verdict }) => ({ episodeId: verdict.source.episodeId, ...verdict.ruleQuote! }));
  for (const { fact, verdict } of checked) {
    const inRule = verdict.predicate === RULE_SHADOWS && rules.some((rule) => rule.episodeId === verdict.source.episodeId
      && verdict.source.start < rule.end && rule.start < verdict.source.end);
    if (inRule) rejectFact(fact, "duplicate");
    else accepted.push(verdict);
  }

  function rejectFact(fact: AnswerFact, reason: RejectReason): void {
    reject(reason, fact.quote.episode, {
      ...(PREDICATE_NAME.test(fact.predicate) ? { predicate: fact.predicate } : {}), subjectKind: fact.subject.kind, ...(fact.scope ? { scope: fact.scope } : {}),
    });
  }

  function check(fact: AnswerFact): Accepted | RejectReason {
    const episode = byId.get(fact.quote.episode);
    if (!episode) return "invalid";
    const validFrom = fact.valid_from ? localDate(fact.valid_from) : null;
    if (fact.valid_from && validFrom === null) return "invalid";
    if ((fact.subject.kind === "principal" && !isPrincipalName(fact.subject.name)) || ("kind" in fact.object && fact.object.kind === "principal" && !isPrincipalName(fact.object.name))) return "invalid";
    const span = findSpan(episode.text, fact.quote.text);
    if (!span) return "quote";
    const said = new Date(episode.occurred_at);
    const saidDay = new Date(said.getFullYear(), said.getMonth(), said.getDate()).getTime();
    const starts = EVENT_PREDICATES.has(fact.predicate) && validFrom !== null && validFrom > saidDay ? saidDay : validFrom;
    // M3: nothing never saved, nor the mark of one masked, becomes a fact.
    if ([fact.statement, "literal" in fact.object ? fact.object.literal : fact.object.name, fact.subject.name, ...(fact.terms ?? [])].some(hasNeverSave)) return "never_save";
    if (!vocabulary.has(fact.predicate)) return "predicate";
    const sensitivity = factSensitivity(fact.predicate, fact.sensitivity);
    const filing = fact.predicate === STANDING_RULE ? standingRule(fact, episode, span) : ordinary(fact, episode, sensitivity);
    if (typeof filing === "string") return filing;
    const { filed, subject, object, statement, terms } = filing;
    const source = filing.span ?? span;
    // M7: a work predicate's fact belongs in a project, not in a personal scope.
    if (!fitsScope(vocabulary.get(fact.predicate)!, filed)) return "predicate";
    if (blocked.get(factFingerprint(subject.name, fact.predicate, objectText(object)), filed)) return "never_infer";
    const identity = `${filed}\u0000${subject.kind}\u0000${normaliseName(subject.name)}\u0000${fact.predicate}\u0000${normaliseName(statement)}`;
    if (seen.has(identity) || existing(filed, subject.kind, subject.name, fact.predicate, statement)) return "duplicate";
    seen.add(identity);
    return {
      scope: filed, sensitivity, subject, predicate: fact.predicate, object, statement,
      source: { episodeId: episode.id, quotedSpan: episode.text.slice(source.start, source.end), ...source }, validFrom: starts, confidence: fact.confidence,
      trust: episode.trust, terms: cleanTerms(terms, statement),
      ...(fact.predicate === STANDING_RULE ? { ruleQuote: span } : {}), ...(filing.review ? { review: true as const } : {}),
    };
  }

  /** Where an ordinary fact is filed, and what it says: as the answer gave it. */
  function ordinary(fact: AnswerFact, episode: EpisodeRow, sensitivity: FactSensitivity): Filing | RejectReason {
    // A fact about a principal is that principal's own words.
    if (fact.subject.kind === "principal" && (episode.principal !== fact.subject.name || (episode.trust !== "owner" && episode.trust !== "peer"))) return "trust";
    const object = "literal" in fact.object ? { literal: fact.object.literal } : { kind: fact.object.kind, name: fact.object.name };
    const filed = factScope(scope, episode.trust, fact.scope, { sensitivity, subjectIsOwner: fact.subject.kind === "principal" && fact.subject.name === OWNER_PRINCIPAL });
    return { filed, subject: { kind: fact.subject.kind, name: fact.subject.name }, object, statement: fact.statement, terms: fact.terms ?? [] };
  }

  /** F2a: a standing rule, filed where its subject says and kept in the
   * owner's own words, taken from the episode (see the head of this file). */
  function standingRule(fact: AnswerFact, episode: EpisodeRow, span: { start: number; end: number }): Filing | RejectReason {
    if (episode.kind !== "message" || episode.trust !== "owner" || episode.principal !== OWNER_PRINCIPAL
      || (scope !== OWNER_SCOPE && projectOfScope(scope) === null)) return "trust";
    let filed: string, subject: Filing["subject"];
    if (fact.subject.kind === "principal" && fact.subject.name === OWNER_PRINCIPAL) {
      filed = "work_prefs:owner";
      subject = { kind: "principal", name: OWNER_PRINCIPAL };
    } else if (fact.subject.kind === "project") {
      const named = ruleProject(db, fact.subject.name)
        // In a project's conversation a rule names that project, whatever words the answer used for it.
        ?? (projectOfScope(scope) !== null ? { scope, name: project! } : null);
      // A project not registered yet: held in the owner's work preferences
      // under the project's name until it is (held-rules.ts). Never dropped.
      filed = named?.scope ?? "work_prefs:owner";
      subject = { kind: "project", name: named?.name ?? fact.subject.name };
    } else return "invalid";
    let region = ruleRegion(episode.text, span.start, span.end);
    // The answer's value cross-checks the region: where the episode holds it
    // overlapping the region but past it, the region grows to cover it; where
    // the episode holds it apart from the quote's rule, value and quote point
    // at different words, and the owner decides.
    let unsure = false;
    if ("literal" in fact.object) {
      const pointed = findSpan(episode.text, fact.object.literal);
      if (pointed && pointed.start < region.end && region.start < pointed.end) {
        if (pointed.start < region.start || pointed.end > region.end) region = ruleRegion(episode.text, Math.min(region.start, pointed.start), Math.max(region.end, pointed.end));
      } else if (pointed) unsure = true;
    }
    if (region.unsure || looksCut(episode.text, region)) unsure = true;
    const rule = episode.text.slice(region.start, region.end);
    // Every routed brief shows a rule whole: one past the store's limit is
    // refused here as invalid, never cut to fit.
    if (rule.length > STANDING_RULE_MAX) return "invalid";
    // The label joins the terms as a phrase only when it is short, as a term is.
    const label = fact.statement.length <= RULE_LABEL_MAX ? [fact.statement] : [];
    return { filed, subject, object: { literal: rule }, statement: rule, terms: [...label, ...(fact.terms ?? [])], span: region, ...(unsure ? { review: true as const } : {}) };
  }

  function existing(factScopeName: string, kind: EntityKind, name: string, predicate: string, statement: string): boolean {
    const subject = findEntity(db, { kind, name, scope: factScopeName });
    if (subject === null) return false;
    const statements = db.prepare("SELECT statement FROM fact WHERE subject_entity_id = ? AND predicate = ? AND status IN ('proposed', 'active')").all(subject, predicate) as { statement: string }[];
    return statements.some((row) => normaliseName(row.statement) === normaliseName(statement));
  }

  const payload = createHash("sha256").update(JSON.stringify(accepted)).digest("hex");
  // K-19: names to embed for the resolution tier: the job's own, and the
  // live entities of the same kinds in its scope.
  // A principal is never resolved by similarity (step 1).
  const refs = accepted.flatMap((fact) => [fact.subject, ...("kind" in fact.object ? [fact.object] : [])]).filter((ref) => ref.kind !== "principal");
  const kinds = [...new Set(refs.map((ref) => ref.kind))];
  const scopes = [...new Set(accepted.map((fact) => fact.scope))].sort();
  const names = deps.nameVectors && kinds.length
    ? await deps.nameVectors([...refs.map((ref) => ref.name), ...scopes.flatMap((filed) => (db.prepare(`SELECT canonical_name AS name FROM entity
        WHERE scope = ? AND kind IN (SELECT value FROM json_each(?)) AND merged_into IS NULL ORDER BY id DESC LIMIT ${NAME_TIER_LIMIT}`)
        .all(filed, JSON.stringify(kinds)) as { name: string }[]).map((row) => row.name))])
    : null;
  const committed = inTransaction(db, (): ExtractionResult => {
    const raced = recorded();
    if (raced) {
      if (raced.payload_hash !== payload) throw new ExtractionConflictError(key);
      return { factIds: JSON.parse(raced.fact_ids_json) as number[], report: JSON.parse(raced.report_json) as ExtractionReport, replayed: true };
    }
    const entity = (filed: string, kind: EntityKind, name: string) => resolveEntity(db, deps.store, { kind, name, scope: filed }, EXTRACT_ACTOR, names ?? undefined).id;
    for (const rejection of rejections) deps.store.recordRejected(rejection.episodeId, rejection.detail, EXTRACT_ACTOR);
    for (const conversion of conversions) deps.store.recordConverted(conversion.episodeId, conversion.detail, EXTRACT_ACTOR);
    const factIds = accepted.map((fact) => {
      // A sensitive fact, or a rule whose words could not be located for sure, waits for the owner.
      const usable = fact.sensitivity === "normal" && !fact.review;
      const id = deps.store.addFact({
        subjectEntityId: entity(fact.scope, fact.subject.kind, fact.subject.name),
        predicate: fact.predicate,
        object: "literal" in fact.object ? { literal: fact.object.literal } : { entityId: entity(fact.scope, fact.object.kind, fact.object.name) },
        statement: fact.statement, scope: fact.scope, audience, validFrom: fact.validFrom, status: usable ? "active" : "proposed", confidence: fact.confidence,
        trust: fact.trust, sensitivity: fact.sensitivity,
        ...(fact.terms.length ? { terms: { extractorVersion: EXTRACTOR_VERSION, terms: fact.terms } } : {}),
      }, [fact.source], EXTRACT_ACTOR);
      // In use now, reviewed later: the open item is the "not yet reviewed" mark.
      if (usable) deps.store.addReview("accept_fact", { factIds: [id] }, EXTRACT_ACTOR);
      return id;
    });
    report.accepted = factIds.length;
    db.prepare("INSERT INTO extraction_result (idempotency_key, payload_hash, fact_ids_json, report_json, job_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(key, payload, JSON.stringify(factIds), JSON.stringify(report), input.jobId ?? null, now());
    return { factIds, report, replayed: false };
  });
  if (!committed.replayed) await checkConflicts(deps, key, committed.factIds, committed.report);
  return committed;
}

/** K-06: one batched call decides the pairs where a new fact may change an
 * active one (conflicts.ts); none is made when there is no such pair. The
 * report records that the check ran, so a replay does not ask again. When
 * no model can make the call, the pairs are left open for the owner; any
 * other failure fails the attempt, and the retry asks again. */
async function checkConflicts(deps: ExtractDeps, key: string, factIds: readonly number[], report: ExtractionReport): Promise<void> {
  const { db } = deps;
  const pairs = conflictPairs(db, factIds);
  let decided: ConflictAnswer[] | { undecided: string } = [];
  if (pairs.length) {
    try {
      decided = parseDecisions(await deps.call(conflictPrompt(db, pairs)), pairs.length);
    } catch (error) {
      if (!(error instanceof KnowledgeNoModelError)) throw error;
      decided = { undecided: error.message };
    }
  }
  inTransaction(db, () => {
    if (pairs.length) {
      report.conflicts = "undecided" in decided
        ? leaveUndecided(db, deps.store, pairs, decided.undecided, EXTRACT_ACTOR)
        : applyDecisions(db, deps.store, pairs, decided, EXTRACT_ACTOR);
    }
    report.conflictsChecked = true;
    db.prepare("UPDATE extraction_result SET report_json = ? WHERE idempotency_key = ?").run(JSON.stringify(report), key);
  });
}

/** The owner's "propose facts from imported memory": imported episodes
 * (K-02) past each scope's watermark become jobs of IMPORT_BATCH, under the
 * same daily cap as any job. No salience gate: an imported line is already
 * what someone chose to remember. Returns how many jobs were queued. */
export function queueImportedEpisodes(db: DatabaseSync, jobs: Pick<KnowledgeJobs, "queue" | "watermark">): number {
  const scopes = (db.prepare("SELECT DISTINCT scope FROM episode WHERE kind = 'import' ORDER BY scope").all() as { scope: string }[]).map((row) => row.scope);
  let queued = 0;
  for (const scope of scopes) {
    const sourceId = `import:${scope}`;
    const ids = (db.prepare("SELECT id FROM episode WHERE kind = 'import' AND scope = ? AND id > ? ORDER BY id").all(scope, jobs.watermark(sourceId)) as { id: number }[])
      .map((row) => Number(row.id));
    for (let index = 0; index < ids.length; index += IMPORT_BATCH) {
      if (jobs.queue({ sourceId, episodeIds: ids.slice(index, index + IMPORT_BATCH) }).created) queued += 1;
    }
  }
  return queued;
}
