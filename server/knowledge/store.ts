// The knowledge store (K-01): the only code that writes episodes, entities
// and facts in hattera.db (migration 0047_knowledge_core). Each write is one
// transaction (inTransaction) that also appends its knowledge_ledger row, so
// a change and its record commit or roll back together (K-3).
//
// K-1 is checked here: a fact needs at least one source episode whose text
// holds the quoted span at the given offsets (UTF-16 code units, as JS
// strings index), unless the owner wrote it. An episode's words are kept
// with what is never saved masked (never-save.ts, memory eval fix M3):
// credentials, passwords, codes, card, bank and government numbers never
// reach hattera.db, so no quoted span or search index holds them either.
// Ledger rows carry ids and
// metadata only, never episode text, statements, names or terms, so the
// owner's privacy delete (K-15) leaves no copy behind in the append-only
// ledger.
//
// Statements are prepared per call: the store reads nothing until it is
// asked, so a spine with knowledge off never touches these tables.
import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { FACT_STATUSES, isKnowledgeScope, KNOWLEDGE_TRUST, type FactStatus, type KnowledgeScopeCounts, type KnowledgeTrust } from "../../shared/knowledge.ts";
import { DELETED_TEXT } from "../hdb/migrations/0057_privacy_delete.ts";
import { inTransaction } from "../routing/transaction.ts";
import { hasNeverSave, redactNeverSave, type NeverSaveKind } from "./never-save.ts";

/** An owner's explicit standing instruction (0092): its value and statement
 * are the owner's own words for that one rule, verbatim (extract.ts). */
export const STANDING_RULE = "standing_rule";
/** The longest standing rule, in characters: a rule is shown whole in every
 * routed run's brief (F2c), so its length is bounded wherever it is
 * written (extraction, a bot's note, an owner's edit). */
export const STANDING_RULE_MAX = 2_000;
/** Where a standing rule for a project not registered yet is held. */
export const HELD_RULES_SCOPE = "work_prefs:owner";

/** Who made a change: the owner, a part of Hattera, a bot or a peer. */
export type KnowledgeActor = "owner" | `system:${string}` | `bot:${string}` | `peer:${string}`;

export type EpisodeKind = "message" | "run_result" | "document" | "owner_edit" | "import" | "code_scan";
export type EntityKind = "person" | "principal" | "project" | "component" | "file" | "symbol" | "feature" | "requirement" | "decision" | "place" | "org" | "topic";
export type FactSensitivity = "normal" | "personal" | "health" | "secret-ref";
export type ReviewKind = "accept_fact" | "merge_entities" | "conflict" | "stale_decision";

export interface NewEpisode {
  kind: EpisodeKind;
  /** Facts about the episode that depend on its kind, such as a legacy line
   * marked superseded (K-02). Stored as a JSON object. */
  kindData?: Record<string, unknown>;
  /** Where it came from: a message id, run id or path@sha. */
  sourceRef?: string | null;
  /** Who said it. */
  principal: string;
  trust: KnowledgeTrust;
  scope: string;
  occurredAt: number;
  text: string;
  /** The principals who may see it; at least one. */
  audience: readonly string[];
  /** Values found never-save elsewhere in the same exchange (never-save.ts
   * neverSaveValues), masked here too wherever they recur. */
  neverSave?: readonly { value: string; kind: NeverSaveKind }[];
}

export interface NewEntity {
  kind: EntityKind;
  name: string;
  scope: string;
  aliases?: readonly { alias: string; source: string }[];
}

export interface NewFact {
  subjectEntityId: number;
  predicate: string;
  object: { entityId: number } | { literal: string };
  /** One self-contained plain sentence. */
  statement: string;
  scope: string;
  /** The principals who may see it; at least one. */
  audience: readonly string[];
  validFrom?: number | null;
  validTo?: number | null;
  /** A new fact is proposed (the default) or active. */
  status?: "proposed" | "active";
  confidence: number;
  pinned?: boolean;
  sensitivity?: FactSensitivity;
  trust: KnowledgeTrust;
  tier?: "hot" | "cold";
  /** Save-time enrichment (search material only), stored one term per line;
   * whitespace inside a term collapses to one space. */
  terms?: { extractorVersion: string; terms: readonly string[] };
}

export interface FactSource {
  episodeId: number;
  /** Exactly the episode's text from `start` to `end`. */
  quotedSpan: string;
  start: number;
  end: number;
}

export interface StatusChange {
  /** Required for `superseded`: the fact that replaces this one. */
  supersededBy?: number;
  /** Closes the fact's validity (supersession, K-06). */
  validTo?: number;
}

export interface KnowledgeCounts {
  totals: { episodes: number; facts: Record<FactStatus, number> };
  scopes: KnowledgeScopeCounts[];
}

export interface PrivacyDeletePlan {
  factIds: readonly number[];
  episodeIds: readonly number[];
  /** Entities to check: named by a deleted fact. */
  entityIds: readonly number[];
  neverInfer: readonly { fingerprint: string; scope: string }[];
}

export interface PrivacyDeleteReport {
  facts: number[];
  episodes: number[];
  /** Entities whose names went with the facts. */
  entities: number[];
  /** Frozen session cores cleared (K-11). */
  sessions: number;
}

export type KnowledgeStoreErrorCode = "invalid" | "no_source" | "span_mismatch" | "not_found" | "never_save";

export class KnowledgeStoreError extends Error {
  readonly code: KnowledgeStoreErrorCode;
  constructor(code: KnowledgeStoreErrorCode, message: string) {
    super(message);
    this.name = "KnowledgeStoreError";
    this.code = code;
  }
}

export interface KnowledgeStore {
  addEpisode(episode: NewEpisode, actor: KnowledgeActor): number;
  /** Files episodes still waiting for extraction under a project, from the
   * owner's personal scope (project-scope-plan 4.5, migration 0087): one
   * `episode.rescope` ledger row each. Anything else is refused by the
   * database. */
  rescopeEpisodes(episodeIds: readonly number[], scope: string, actor: KnowledgeActor): void;
  addEntity(entity: NewEntity, actor: KnowledgeActor): number;
  /** Refuses an empty source list unless `actor` is the owner (K-1). */
  addFact(fact: NewFact, sources: readonly FactSource[], actor: KnowledgeActor): number;
  setStatus(factId: number, status: FactStatus, actor: KnowledgeActor, change?: StatusChange): void;
  /** K-06: `laterId` replaces `earlierId` (a supersede decision). Closes the
   * earlier fact where the later starts (its valid_from, else when it was
   * first said): `superseded` now, or, when the later starts in the future,
   * left active with valid_to at that date. While the later fact is not
   * active (proposed, awaiting review) and the earlier one is, nothing is
   * closed: the earlier fact keeps serving every audience, linked to its
   * pending successor (superseded_by, status still active), and the close
   * is applied when the successor becomes active, by any path through
   * setStatus. A pending successor that is retracted, goes stale or is
   * orphaned drops the link. */
  supersede(earlierId: number, laterId: number, actor: KnowledgeActor): "superseded" | "scheduled" | "pending";
  /** Undoes the supersessions `laterId` made, when it turns out wrong (the
   * owner rejects a fact that was in use before review, M4): every fact it
   * closed, or will close, is current again, with no successor and no end.
   * Returns their ids. `only` limits it to those facts (the owner keeps
   * both of a conflict's pair: only that pair's older fact comes back). */
  reopenSuperseded(laterId: number, actor: KnowledgeActor, only?: readonly number[]): number[];
  /** Benchmark fix F2: a standing rule held in the owner's work preferences
   * for a project not registered when it was said goes to the registered
   * project of that name (case and spacing aside): filed again in its scope
   * (same words, sources, audience, terms and status), the held fact
   * superseded by that copy with its history kept, and an open review item
   * on it pointed at the copy. Idempotent: a copy already there (the same
   * words from the same source) is reused, never made twice. Returns the
   * copy's id, or null when the fact is no held rule or no project, or more
   * than one, has that name (ambiguous: it stays held, and the ledger says
   * why). The store also does this itself whenever a held rule becomes
   * active. */
  adoptHeldRule(factId: number, actor: KnowledgeActor): number | null;
  /** An open review item for the owner (K-06: merge_entities, conflict).
   * The payload names records by id, never by their text. */
  addReview(kind: ReviewKind, payload: Record<string, unknown>, actor: KnowledgeActor): number;
  /** Records that extraction dropped a fact quoted from `episodeId`, and why
   * (memory fix 22): one `extract.rejected` ledger row, whose detail names the
   * reason and the fact's predicate and kinds, never its words. */
  recordRejected(episodeId: number, detail: { reason: string } & Record<string, unknown>, actor: KnowledgeActor): void;
  /** Extraction read part of an answer fact differently from how it was
   * written (an object kept as a value): one `extract.converted` ledger row
   * against the episode, whose detail names the conversion and never the
   * fact's words. */
  recordConverted(episodeId: number, detail: { conversion: string } & Record<string, unknown>, actor: KnowledgeActor): void;
  /** Records that facts with this fingerprint are never inferred again in
   * `scope`. Returns false when it was already recorded. */
  addNeverInfer(fingerprint: string, scope: string, reason: string, actor: KnowledgeActor): boolean;
  /** K-14: pins or unpins an active fact. A fact is never pinned before
   * the owner accepts it (KS3). */
  setPinned(factId: number, pinned: boolean, actor: KnowledgeActor): void;
  /** K-14: `fromIds` become one node with `into` (entity.merged_into; facts
   * are read through it, so nothing is rewritten and the merge can be
   * undone). All in one scope. */
  mergeEntities(fromIds: readonly number[], into: number, actor: KnowledgeActor): void;
  /** Undoes a merge: the entity stands alone again. */
  unmergeEntity(entityId: number, actor: KnowledgeActor): void;
  /** K-15: the owner's privacy delete, as corrections.ts planned it. The
   * facts become tombstones (retracted, words `[deleted]`, deleted_at), the
   * episodes lose their text and kind data, every quoted span that names
   * either goes, and so do the facts' enrichment terms (and with them their
   * FTS rows); entities left with no live fact lose their names and
   * aliases; their vectors (K-19) go; open review items naming any of them are settled; a frozen
   * session core that served a deleted fact (K-11's knowledge_session,
   * where that table exists) is cleared; `neverInfer` rows are written.
   * One ledger row records the ids, never the words. */
  privacyDelete(plan: PrivacyDeletePlan, actor: "owner"): PrivacyDeleteReport;
  /** Settles an open review item. */
  resolveReview(reviewId: number, status: "accepted" | "rejected", actor: KnowledgeActor, detail?: Record<string, unknown>): void;
  /** Episodes and facts per scope, and facts per status. */
  counts(): KnowledgeCounts;
}

/** Retired statuses stamp retired_at; a fact made live again clears it. */
const RETIRED: ReadonlySet<FactStatus> = new Set(["superseded", "retracted", "stale", "orphaned"]);

/** NFC, lower case, single spaces: the form names and aliases are matched in. */
export function normaliseName(name: string): string {
  return name.normalize("NFC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function createKnowledgeStore(db: DatabaseSync, options: { now?: () => number } = {}): KnowledgeStore {
  const now = options.now ?? Date.now;

  const ledger = (at: number, actor: KnowledgeActor, action: string, targetKind: string, targetId: number, detail: Record<string, unknown>) => {
    db.prepare("INSERT INTO knowledge_ledger (at, actor, action, target_kind, target_id, detail_json) VALUES (?, ?, ?, ?, ?, ?)")
      .run(at, actor, action, targetKind, String(targetId), JSON.stringify(detail));
  };
  const insert = (sql: string, ...values: SQLInputValue[]) => Number(db.prepare(sql).run(...values).lastInsertRowid);
  const addAudience = (table: "episode_audience" | "fact_audience", column: string, id: number, audience: readonly string[]) => {
    const statement = db.prepare(`INSERT INTO ${table} (${column}, principal) VALUES (?, ?)`);
    for (const principal of new Set(audience)) statement.run(id, principal);
  };

  function factState(id: number): { status: FactStatus } {
    const row = db.prepare("SELECT status FROM fact WHERE id = ?").get(id) as { status: FactStatus } | undefined;
    if (!row) throw new KnowledgeStoreError("not_found", `Fact ${id} does not exist.`);
    return row;
  }

  /** When a fact starts holding: its valid_from, else when it was first said. */
  function factStart(id: number): number {
    const row = db.prepare(`SELECT coalesce(f.valid_from, (SELECT min(e.occurred_at) FROM fact_source s JOIN episode e ON e.id = s.episode_id WHERE s.fact_id = f.id), f.recorded_at) AS start
      FROM fact f WHERE f.id = ?`).get(id) as { start: number } | undefined;
    if (!row) throw new KnowledgeStoreError("not_found", `Fact ${id} does not exist.`);
    return Number(row.start);
  }

  /** Close `earlierId` where `laterId` starts; see supersede(). */
  function close(earlierId: number, laterId: number, actor: KnowledgeActor): "superseded" | "scheduled" {
    const start = factStart(laterId);
    const status = factState(earlierId).status;
    if (start > now() && (status === "active" || status === "proposed")) {
      db.prepare("UPDATE fact SET superseded_by = ?, valid_to = ? WHERE id = ?").run(laterId, start, earlierId);
      ledger(now(), actor, "fact.successor_scheduled", "fact", earlierId, { successor: laterId, validTo: start });
      return "scheduled";
    }
    setStatusNow(earlierId, "superseded", actor, { supersededBy: laterId, validTo: start });
    return "superseded";
  }

  function setStatusNow(factId: number, status: FactStatus, actor: KnowledgeActor, change: StatusChange): void {
    const current = db.prepare("SELECT status, retired_at, superseded_by, valid_to FROM fact WHERE id = ?").get(factId) as
      { status: FactStatus; retired_at: number | null; superseded_by: number | null; valid_to: number | null } | undefined;
    if (!current) throw new KnowledgeStoreError("not_found", `Fact ${factId} does not exist.`);
    const at = now();
    const retiredAt = RETIRED.has(status) ? (RETIRED.has(current.status) ? current.retired_at : at) : null;
    const supersededBy = status === "superseded" ? change.supersededBy! : current.superseded_by;
    const validTo = change.validTo ?? current.valid_to;
    db.prepare("UPDATE fact SET status = ?, retired_at = ?, superseded_by = ?, valid_to = ? WHERE id = ?").run(status, retiredAt, supersededBy, validTo, factId);
    ledger(at, actor, "fact.status", "fact", factId, {
      from: current.status, to: status,
      ...(status === "superseded" ? { supersededBy } : {}),
      ...(change.validTo !== undefined ? { validTo } : {}),
    });
  }

  /** A held rule that has just become active goes to its project when the
   * project is registered already (an owner's acceptance after registration,
   * a rule reopened, an owner's edit): every way into `active` passes here. */
  function adoptIfHeld(factId: number, actor: KnowledgeActor): void {
    store.adoptHeldRule(factId, actor);
  }

  const store: KnowledgeStore = {
    addEpisode(episode, actor) {
      checkScope(episode.scope);
      checkTrust(episode.trust);
      const audience = checkAudience(episode.audience);
      const kept = redactNeverSave(episode.text, episode.neverSave);
      return inTransaction(db, () => {
        const at = now();
        const id = insert(
          "INSERT INTO episode (kind, kind_data_json, source_ref, principal, trust, scope, occurred_at, recorded_at, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          episode.kind, JSON.stringify(episode.kindData ?? {}), episode.sourceRef ?? null, episode.principal, episode.trust, episode.scope, episode.occurredAt, at, kept.text,
        );
        addAudience("episode_audience", "episode_id", id, audience);
        ledger(at, actor, "episode.add", "episode", id, {
          kind: episode.kind, scope: episode.scope, trust: episode.trust, principal: episode.principal, audience, ...(kept.kinds.length ? { redacted: kept.kinds } : {}),
        });
        return id;
      });
    },

    rescopeEpisodes(episodeIds, scope, actor) {
      checkScope(scope);
      inTransaction(db, () => {
        const at = now();
        const read = db.prepare("SELECT scope FROM episode WHERE id = ?");
        const update = db.prepare("UPDATE episode SET scope = ? WHERE id = ?");
        for (const id of episodeIds) {
          const row = read.get(id) as { scope: string } | undefined;
          if (!row) throw new KnowledgeStoreError("not_found", `Episode ${id} does not exist.`);
          if (row.scope === scope) continue;
          update.run(scope, id);
          ledger(at, actor, "episode.rescope", "episode", id, { from: row.scope, to: scope });
        }
      });
    },

    addEntity(entity, actor) {
      checkScope(entity.scope);
      const normalised = normaliseName(entity.name);
      if (!normalised) throw new KnowledgeStoreError("invalid", "An entity needs a name.");
      return inTransaction(db, () => {
        const at = now();
        const id = insert("INSERT INTO entity (kind, canonical_name, normalised_name, scope, created_at) VALUES (?, ?, ?, ?, ?)", entity.kind, entity.name.trim(), normalised, entity.scope, at);
        const alias = db.prepare("INSERT OR IGNORE INTO entity_alias (entity_id, alias, normalised_alias, source) VALUES (?, ?, ?, ?)");
        for (const entry of entity.aliases ?? []) {
          const normalisedAlias = normaliseName(entry.alias);
          if (!normalisedAlias) throw new KnowledgeStoreError("invalid", "An alias needs text.");
          alias.run(id, entry.alias.trim(), normalisedAlias, entry.source);
        }
        ledger(at, actor, "entity.add", "entity", id, { kind: entity.kind, scope: entity.scope, aliases: entity.aliases?.length ?? 0 });
        return id;
      });
    },

    addFact(fact, sources, actor) {
      if (sources.length === 0 && actor !== "owner") {
        throw new KnowledgeStoreError("no_source", "A fact needs at least one source episode with a quoted span, unless the owner wrote it.");
      }
      checkScope(fact.scope);
      checkTrust(fact.trust);
      // Never saved (M3), whichever path writes the fact: extraction checks
      // this before it gets here, and a bot's note or an owner's edit is
      // held to the same list. The episode under a fact is redacted, its
      // sentence is not, so without this a note's statement kept a door
      // code (live verification, 2026-12-20).
      if ([fact.statement, "literal" in fact.object ? fact.object.literal : ""].some(hasNeverSave)) {
        throw new KnowledgeStoreError("never_save", "Memory never keeps a password, key, code, card, bank or id number: leave it out of the fact.");
      }
      if (fact.predicate === STANDING_RULE && fact.statement.length > STANDING_RULE_MAX) {
        throw new KnowledgeStoreError("invalid", `A standing rule is at most ${STANDING_RULE_MAX} characters; this one is ${fact.statement.length}.`);
      }
      const audience = checkAudience(fact.audience);
      const status = fact.status ?? "proposed";
      if (status !== "proposed" && status !== "active") throw new KnowledgeStoreError("invalid", `A new fact is proposed or active, not ${status}.`);
      if (fact.pinned && status !== "active") throw new KnowledgeStoreError("invalid", "A fact is pinned only once it is active (accepted).");
      return inTransaction(db, () => {
        const at = now();
        const object = "entityId" in fact.object ? { entityId: fact.object.entityId, literal: null } : { entityId: null, literal: fact.object.literal };
        const id = insert(
          `INSERT INTO fact (subject_entity_id, predicate, object_entity_id, object_literal, statement, scope, valid_from, valid_to, recorded_at, status, confidence, pinned, sensitivity, trust, tier)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          fact.subjectEntityId, fact.predicate, object.entityId, object.literal, fact.statement, fact.scope, fact.validFrom ?? null, fact.validTo ?? null, at, status,
          fact.confidence, fact.pinned ? 1 : 0, fact.sensitivity ?? "normal", fact.trust, fact.tier ?? "hot",
        );
        addAudience("fact_audience", "fact_id", id, audience);
        const episodeText = db.prepare("SELECT text FROM episode WHERE id = ?");
        const source = db.prepare("INSERT INTO fact_source (fact_id, episode_id, quoted_span, span_start, span_end) VALUES (?, ?, ?, ?, ?)");
        for (const entry of sources) {
          const row = episodeText.get(entry.episodeId) as { text: string } | undefined;
          if (!row) throw new KnowledgeStoreError("not_found", `Source episode ${entry.episodeId} does not exist.`);
          if (!entry.quotedSpan || row.text.slice(entry.start, entry.end) !== entry.quotedSpan) {
            throw new KnowledgeStoreError("span_mismatch", `The quoted span is not the text of episode ${entry.episodeId} at ${entry.start} to ${entry.end}.`);
          }
          source.run(id, entry.episodeId, entry.quotedSpan, entry.start, entry.end);
        }
        const terms = [...new Set((fact.terms?.terms ?? []).map((term) => term.replace(/\s+/g, " ").trim()).filter(Boolean))];
        if (fact.terms && terms.length > 0) {
          db.prepare("INSERT INTO fact_terms (fact_id, extractor_version, terms) VALUES (?, ?, ?)").run(id, fact.terms.extractorVersion, terms.join("\n"));
        }
        ledger(at, actor, "fact.add", "fact", id, {
          scope: fact.scope, status, predicate: fact.predicate, subject: fact.subjectEntityId, trust: fact.trust, audience,
          sources: sources.map((entry) => entry.episodeId), ownerEdit: sources.length === 0,
        });
        if (status === "active") adoptIfHeld(id, actor);
        return id;
      });
    },

    supersede(earlierId, laterId, actor) {
      if (earlierId === laterId) throw new KnowledgeStoreError("invalid", "A fact cannot supersede itself.");
      return inTransaction(db, () => {
        const earlier = factState(earlierId), later = factState(laterId);
        if (earlier.status === "active" && later.status !== "active") {
          db.prepare("UPDATE fact SET superseded_by = ? WHERE id = ?").run(laterId, earlierId);
          ledger(now(), actor, "fact.successor_pending", "fact", earlierId, { successor: laterId });
          return "pending";
        }
        return close(earlierId, laterId, actor);
      });
    },

    reopenSuperseded(laterId, actor, only) {
      return inTransaction(db, () => {
        factState(laterId);
        const closed = (db.prepare("SELECT id, status FROM fact WHERE superseded_by = ? AND status IN ('superseded', 'active', 'proposed') ORDER BY id").all(laterId) as
          { id: number; status: FactStatus }[]).filter((row) => only === undefined || only.includes(Number(row.id)));
        const at = now();
        for (const row of closed) {
          db.prepare("UPDATE fact SET status = ?, retired_at = NULL, superseded_by = NULL, valid_to = NULL WHERE id = ?")
            .run(row.status === "superseded" ? "active" : row.status, row.id);
          ledger(at, actor, "fact.reopened", "fact", Number(row.id), { from: row.status, successor: laterId });
        }
        for (const row of closed) if (row.status === "superseded" || row.status === "active") adoptIfHeld(Number(row.id), actor);
        return closed.map((row) => Number(row.id));
      });
    },

    adoptHeldRule(factId, actor) {
      return inTransaction(db, () => {
        const held = db.prepare(`SELECT f.object_literal, f.statement, f.valid_from, f.status, f.confidence, f.trust, f.sensitivity, e.canonical_name AS name
          FROM fact f JOIN entity e ON e.id = f.subject_entity_id
          WHERE f.id = ? AND f.predicate = ? AND f.scope = ? AND f.status IN ('active', 'proposed') AND f.superseded_by IS NULL AND e.kind = 'project'`)
          .get(factId, STANDING_RULE, HELD_RULES_SCOPE) as
          { object_literal: string; statement: string; valid_from: number | null; status: "active" | "proposed"; confidence: number; trust: KnowledgeTrust; sensitivity: FactSensitivity; name: string } | undefined;
        if (!held) return null;
        const wanted = normaliseName(held.name);
        const named = (db.prepare("SELECT id, name FROM projects ORDER BY id").all() as { id: string; name: string }[]).filter((project) => normaliseName(project.name) === wanted);
        if (named.length > 1) {
          ledger(now(), actor, "fact.held_ambiguous", "fact", factId, { projects: named.map((project) => project.id) });
          return null;
        }
        const project = named[0];
        if (!project) return null;
        const scope = `project:${project.id}`;
        // A copy made before (its held fact reopened since) is the rule's home already.
        const copy = db.prepare(`SELECT f.id FROM fact f WHERE f.scope = ? AND f.predicate = ? AND f.statement = ? AND f.status IN ('active', 'proposed')
            AND EXISTS (SELECT 1 FROM fact_source c JOIN fact_source h ON h.episode_id = c.episode_id AND h.span_start = c.span_start AND h.span_end = c.span_end
              WHERE c.fact_id = f.id AND h.fact_id = ?)
          ORDER BY f.id LIMIT 1`).get(scope, STANDING_RULE, held.statement, factId) as { id: number } | undefined;
        const moved = copy ? Number(copy.id) : fileCopy();
        close(factId, moved, actor);
        // An open review of the held fact now reviews its copy.
        const reviews = db.prepare("SELECT id, payload_json FROM memory_review WHERE kind = 'accept_fact' AND status = 'open'").all() as { id: number; payload_json: string }[];
        for (const review of reviews) {
          const payload = JSON.parse(review.payload_json) as { factIds?: number[] };
          if (!payload.factIds?.includes(factId)) continue;
          db.prepare("UPDATE memory_review SET payload_json = ? WHERE id = ?").run(JSON.stringify({ ...payload, factIds: payload.factIds.map((id) => (id === factId ? moved : id)) }), review.id);
          ledger(now(), actor, "review.repoint", "review", Number(review.id), { from: factId, to: moved });
        }
        ledger(now(), actor, "fact.held_moved", "fact", factId, { to: moved, project: project.id, reused: copy !== undefined });
        return moved;

        function fileCopy(): number {
          const found = db.prepare("SELECT id FROM entity WHERE kind = 'project' AND scope = ? AND normalised_name = ? AND merged_into IS NULL ORDER BY id LIMIT 1")
            .get(scope, normaliseName(project!.name)) as { id: number } | undefined;
          const subjectEntityId = found ? Number(found.id) : store.addEntity({ kind: "project", name: project!.name, scope }, actor);
        const audience = (db.prepare("SELECT principal FROM fact_audience WHERE fact_id = ? ORDER BY principal").all(factId) as { principal: string }[]).map((entry) => entry.principal);
        const sources = (db.prepare("SELECT episode_id, quoted_span, span_start, span_end FROM fact_source WHERE fact_id = ? ORDER BY span_start").all(factId) as
          { episode_id: number; quoted_span: string; span_start: number; span_end: number }[])
          .map((source) => ({ episodeId: Number(source.episode_id), quotedSpan: source.quoted_span, start: Number(source.span_start), end: Number(source.span_end) }));
        const terms = db.prepare("SELECT extractor_version, terms FROM fact_terms WHERE fact_id = ? ORDER BY extractor_version DESC LIMIT 1").get(factId) as
          { extractor_version: string; terms: string } | undefined;
          return store.addFact({
            subjectEntityId, predicate: STANDING_RULE, object: { literal: held!.object_literal }, statement: held!.statement, scope, audience,
            validFrom: held!.valid_from === null ? null : Number(held!.valid_from), status: held!.status, confidence: held!.confidence, trust: held!.trust, sensitivity: held!.sensitivity,
            ...(terms ? { terms: { extractorVersion: terms.extractor_version, terms: terms.terms.split("\n") } } : {}),
          }, sources, actor);
        }
      });
    },

    setStatus(factId, status, actor, change = {}) {
      if (!(FACT_STATUSES as readonly string[]).includes(status)) throw new KnowledgeStoreError("invalid", `Unknown fact status ${status}.`);
      if (status === "superseded" && change.supersededBy === undefined) throw new KnowledgeStoreError("invalid", "A superseded fact names the fact that replaces it.");
      inTransaction(db, () => {
        setStatusNow(factId, status, actor, change);
        // A pending supersede (see supersede()) follows its successor.
        const pending = db.prepare("SELECT id FROM fact WHERE superseded_by = ? AND status = 'active' AND valid_to IS NULL ORDER BY id").all(factId) as { id: number }[];
        for (const { id } of pending) {
          if (status === "active") close(Number(id), factId, actor);
          else if (status === "retracted" || status === "stale" || status === "orphaned") {
            db.prepare("UPDATE fact SET superseded_by = NULL WHERE id = ?").run(id);
            ledger(now(), actor, "fact.successor_dropped", "fact", Number(id), { successor: factId, because: status });
          }
        }
        if (status === "active") adoptIfHeld(factId, actor);
      });
    },

    addReview(kind, payload, actor) {
      return inTransaction(db, () => {
        const at = now();
        const id = insert("INSERT INTO memory_review (kind, payload_json, created_at) VALUES (?, ?, ?)", kind, JSON.stringify(payload), at);
        ledger(at, actor, "review.add", "review", id, { kind });
        return id;
      });
    },

    recordRejected(episodeId, detail, actor) {
      if (!detail.reason) throw new KnowledgeStoreError("invalid", "A rejected fact needs its reason.");
      ledger(now(), actor, "extract.rejected", "episode", episodeId, detail);
    },

    recordConverted(episodeId, detail, actor) {
      if (!detail.conversion) throw new KnowledgeStoreError("invalid", "A conversion needs its name.");
      ledger(now(), actor, "extract.converted", "episode", episodeId, detail);
    },

    addNeverInfer(fingerprint, scope, reason, actor) {
      checkScope(scope);
      if (!fingerprint) throw new KnowledgeStoreError("invalid", "A never-infer row needs a fingerprint.");
      return inTransaction(db, () => {
        const at = now();
        const added = db.prepare("INSERT OR IGNORE INTO never_infer (fingerprint, scope, reason, created_at) VALUES (?, ?, ?, ?)").run(fingerprint, scope, reason, at).changes > 0;
        if (added) {
          db.prepare("INSERT INTO knowledge_ledger (at, actor, action, target_kind, target_id, detail_json) VALUES (?, ?, 'never_infer.add', 'never_infer', ?, ?)")
            .run(at, actor, fingerprint, JSON.stringify({ scope }));
        }
        return added;
      });
    },

    setPinned(factId, pinned, actor) {
      inTransaction(db, () => {
        const row = db.prepare("SELECT status, pinned FROM fact WHERE id = ?").get(factId) as { status: FactStatus; pinned: number } | undefined;
        if (!row) throw new KnowledgeStoreError("not_found", `Fact ${factId} does not exist.`);
        if (pinned && row.status !== "active") throw new KnowledgeStoreError("invalid", `Fact ${factId} is ${row.status}; only an accepted (active) fact is pinned.`);
        if (Boolean(row.pinned) === pinned) return;
        db.prepare("UPDATE fact SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, factId);
        ledger(now(), actor, pinned ? "fact.pin" : "fact.unpin", "fact", factId, {});
      });
    },

    mergeEntities(fromIds, into, actor) {
      const from = [...new Set(fromIds)].filter((id) => id !== into);
      if (from.length === 0) throw new KnowledgeStoreError("invalid", "A merge names at least one other entity.");
      inTransaction(db, () => {
        const scopeOf = (id: number) => {
          const row = db.prepare("SELECT scope, merged_into FROM entity WHERE id = ?").get(id) as { scope: string; merged_into: number | null } | undefined;
          if (!row) throw new KnowledgeStoreError("not_found", `Entity ${id} does not exist.`);
          return row;
        };
        const target = scopeOf(into);
        if (target.merged_into !== null) throw new KnowledgeStoreError("invalid", `Entity ${into} is itself merged into ${target.merged_into}.`);
        const at = now();
        for (const id of from) {
          const row = scopeOf(id);
          // Entities are per scope: never one person across two (KS11).
          if (row.scope !== target.scope) throw new KnowledgeStoreError("invalid", `Entities ${id} and ${into} are in different scopes and are never merged.`);
          if (row.merged_into !== null) throw new KnowledgeStoreError("invalid", `Entity ${id} is already merged into ${row.merged_into}.`);
          db.prepare("UPDATE entity SET merged_into = ? WHERE id = ?").run(into, id);
          ledger(at, actor, "entity.merge", "entity", id, { into });
        }
      });
    },

    unmergeEntity(entityId, actor) {
      inTransaction(db, () => {
        const row = db.prepare("SELECT merged_into FROM entity WHERE id = ?").get(entityId) as { merged_into: number | null } | undefined;
        if (!row) throw new KnowledgeStoreError("not_found", `Entity ${entityId} does not exist.`);
        if (row.merged_into === null) throw new KnowledgeStoreError("invalid", `Entity ${entityId} is not merged.`);
        db.prepare("UPDATE entity SET merged_into = NULL WHERE id = ?").run(entityId);
        ledger(now(), actor, "entity.unmerge", "entity", entityId, { from: row.merged_into });
      });
    },

    privacyDelete(plan, actor) {
      if (actor !== "owner") throw new KnowledgeStoreError("invalid", "Only the owner deletes for privacy.");
      const facts = [...new Set(plan.factIds)].sort((a, b) => a - b);
      const episodes = [...new Set(plan.episodeIds)].sort((a, b) => a - b);
      if (facts.length === 0 && episodes.length === 0) throw new KnowledgeStoreError("invalid", "A privacy delete names a fact or an episode.");
      return inTransaction(db, () => {
        const at = now();
        const factList = JSON.stringify(facts);
        const episodeList = JSON.stringify(episodes);
        const inFacts = (column: string) => `${column} IN (SELECT value FROM json_each(?))`;
        for (const row of plan.neverInfer) {
          checkScope(row.scope);
          db.prepare("INSERT OR IGNORE INTO never_infer (fingerprint, scope, reason, created_at) VALUES (?, ?, 'Deleted by the owner for privacy', ?)").run(row.fingerprint, row.scope, at);
        }
        db.prepare(`DELETE FROM fact_terms WHERE ${inFacts("fact_id")}`).run(factList);
        // K-19: the facts' vectors go too (the vec0 mirror follows, embeddings.ts forget()).
        db.prepare(`DELETE FROM fact_embedding WHERE ${inFacts("fact_id")}`).run(factList);
        db.prepare(`DELETE FROM fact_source WHERE ${inFacts("fact_id")} OR ${inFacts("episode_id")}`).run(factList, episodeList);
        // A live fact waiting on a deleted successor keeps serving, unlinked.
        db.prepare(`UPDATE fact SET superseded_by = NULL WHERE ${inFacts("superseded_by")} AND status = 'active' AND valid_to IS NULL`).run(factList);
        db.prepare(`UPDATE fact SET status = 'retracted', retired_at = coalesce(retired_at, ?), pinned = 0, statement = '${DELETED_TEXT}',
            object_literal = '${DELETED_TEXT}', object_entity_id = NULL, deleted_at = ? WHERE ${inFacts("id")} AND deleted_at IS NULL`).run(at, at, factList);
        db.prepare(`UPDATE episode SET text = '', kind_data_json = '{}', deleted_at = ? WHERE ${inFacts("id")} AND deleted_at IS NULL`).run(at, episodeList);

        // Names a deleted fact carried, when no live fact still needs them.
        const orphaned = (db.prepare(`SELECT e.id FROM entity e WHERE ${inFacts("e.id")} AND e.kind <> 'principal' AND e.canonical_name <> '${DELETED_TEXT}'
            AND NOT EXISTS (SELECT 1 FROM fact f WHERE f.deleted_at IS NULL AND (f.subject_entity_id = e.id OR f.object_entity_id = e.id)) ORDER BY e.id`)
          .all(JSON.stringify([...new Set(plan.entityIds)])) as { id: number }[]).map((row) => Number(row.id));
        const entityList = JSON.stringify(orphaned);
        db.prepare(`DELETE FROM entity_alias WHERE ${inFacts("entity_id")}`).run(entityList);
        db.prepare(`UPDATE entity SET canonical_name = '${DELETED_TEXT}', normalised_name = '${DELETED_TEXT}' WHERE ${inFacts("id")}`).run(entityList);

        // Review items that name a deleted fact or a nameless entity.
        db.prepare(`UPDATE memory_review SET status = 'rejected', resolved_at = ? WHERE status = 'open' AND (
            EXISTS (SELECT 1 FROM json_each(memory_review.payload_json, '$.factIds') x WHERE x.value IN (SELECT value FROM json_each(?)))
            OR EXISTS (SELECT 1 FROM json_each(memory_review.payload_json, '$.entityIds') x WHERE x.value IN (SELECT value FROM json_each(?))))`)
          .run(at, factList, entityList);

        // K-11 keeps a frozen copy of a session's pinned core: clear every
        // one whose served set or snapshot names a deleted fact (the memory
        // index of M9 shows facts it never serves; the table exists once
        // that slice has landed).
        const hasSessions = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_session'").get()
          && db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_served'").get();
        const sessions = hasSessions
          ? Number(db.prepare(`UPDATE knowledge_session SET core_text = '' WHERE core_text <> '' AND (id IN (SELECT session_id FROM session_served WHERE ${inFacts("fact_id")})
              OR EXISTS (SELECT 1 FROM json_each(knowledge_session.snapshot_json) s WHERE ${inFacts("s.value")}))`)
            .run(factList, factList).changes)
          : 0;

        const report: PrivacyDeleteReport = { facts, episodes, entities: orphaned, sessions };
        ledger(at, actor, "privacy.delete", facts.length ? "fact" : "episode", facts[0] ?? episodes[0]!, { ...report, neverInfer: plan.neverInfer.length });
        return report;
      });
    },

    resolveReview(reviewId, status, actor, detail = {}) {
      inTransaction(db, () => {
        const row = db.prepare("SELECT status FROM memory_review WHERE id = ?").get(reviewId) as { status: string } | undefined;
        if (!row) throw new KnowledgeStoreError("not_found", `Review item ${reviewId} does not exist.`);
        if (row.status !== "open") throw new KnowledgeStoreError("invalid", `Review item ${reviewId} is already ${row.status}.`);
        const at = now();
        db.prepare("UPDATE memory_review SET status = ?, resolved_at = ? WHERE id = ?").run(status, at, reviewId);
        ledger(at, actor, `review.${status}`, "review", reviewId, detail);
      });
    },

    counts() {
      const zero = () => Object.fromEntries(FACT_STATUSES.map((status) => [status, 0])) as Record<FactStatus, number>;
      const scopes = new Map<string, KnowledgeScopeCounts>();
      const entry = (scope: string) => {
        let found = scopes.get(scope);
        if (!found) scopes.set(scope, (found = { scope, episodes: 0, facts: zero() }));
        return found;
      };
      const totals = { episodes: 0, facts: zero() };
      for (const row of db.prepare("SELECT scope, count(*) AS n FROM episode GROUP BY scope").all() as { scope: string; n: number }[]) {
        entry(row.scope).episodes = row.n;
        totals.episodes += row.n;
      }
      for (const row of db.prepare("SELECT scope, status, count(*) AS n FROM fact GROUP BY scope, status").all() as { scope: string; status: FactStatus; n: number }[]) {
        entry(row.scope).facts[row.status] = row.n;
        totals.facts[row.status] += row.n;
      }
      return { totals, scopes: [...scopes.values()].sort((a, b) => (a.scope < b.scope ? -1 : a.scope > b.scope ? 1 : 0)) };
    },
  };
  return store;
}

function checkScope(scope: string): void {
  if (!isKnowledgeScope(scope)) throw new KnowledgeStoreError("invalid", `${JSON.stringify(scope)} is not a knowledge scope.`);
}

function checkTrust(trust: string): void {
  if (!(KNOWLEDGE_TRUST as readonly string[]).includes(trust)) throw new KnowledgeStoreError("invalid", `Unknown trust ${JSON.stringify(trust)}.`);
}

function checkAudience(audience: readonly string[]): string[] {
  const principals = [...new Set(audience)];
  if (principals.length === 0 || principals.some((principal) => !principal)) throw new KnowledgeStoreError("invalid", "An audience names at least one principal.");
  return principals;
}
