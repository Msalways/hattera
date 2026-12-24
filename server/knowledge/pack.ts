// K-07: packing a retrieved slice (rnd/knowledge-and-store.md 3.3 step 7).
// Pure text work: server/knowledge/retrieve.ts chooses and orders what is
// visible, this file turns it into lines under the budget.
//
// - One line per fact (R5): `[f:12] 2026-11-02 personal:owner: <statement>`
//   (a `peer:<key>` scope reads "peer:<key> (the peer's, not the owner's)",
//   a project's scope its name, plus "(another project)" when the reader
//   works in a different one),
//   then the marks "(unconfirmed)" for a proposed fact (A2), "(was: X until
//   date)" for a recent change (A4), "(conflict)" for an open conflict
//   (A3) and "(possibly outdated)" for the older fact of one. Enrichment terms are search material only and never appear here.
// - A legacy episode (K-02) is one line marked "(old note)".
// - Round-robin across entities (HydraDB's fair round-robin, 1.6), so one
//   well-connected entity such as the owner cannot fill the budget.
// - Whatever does not fit becomes a named pointer, "n more facts about X:
//   knowledge_get ent:7" (K-6): a cut is never presented as complete.
// - Nothing here reads a clock or a random source, so the same items and
//   budget give the same bytes (K-8).

/** Facts per call and tokens per call (3.5). */
export interface RetrievalBudget {
  maxFacts: number;
  maxTokens: number;
}

export interface PackFact {
  kind: "fact";
  id: number;
  /** valid_from, or recorded_at when the fact has no start. */
  date: number;
  scope: string;
  /** For a fact in a project's scope: the project's name as the registry
   * has it now (null when it holds none), and whether the reader works in
   * a different project (project-scope-plan 4.5). */
  project?: { name: string | null; other: boolean };
  statement: string;
  unconfirmed: boolean;
  /** The fact this one superseded within the change window (A4). */
  was: { value: string; until: number | null } | null;
  conflict: boolean;
  /** The older fact of an open conflict: a newer value may replace it. */
  outdated: boolean;
  /** The subject entity after merges: the round-robin group and the
   * overflow pointer's name. */
  entity: { id: number; name: string };
}

export interface PackEpisode {
  kind: "episode";
  id: number;
  date: number;
  text: string;
}

export type PackItem = PackFact | PackEpisode;

export interface PackedSlice {
  lines: string[];
  served: PackItem[];
  overflow: PackItem[];
  tokens: number;
}

/** The longest old note served in full; a longer one is cut and marked. */
export const OLD_NOTE_MAX_CHARS = 400;

export const factRef = (id: number) => `f:${id}`;
export const episodeRef = (id: number) => `ep:${id}`;
export const entityRef = (id: number) => `ent:${id}`;
export const itemRef = (item: PackItem) => (item.kind === "fact" ? factRef(item.id) : episodeRef(item.id));

/** About four characters per token, the estimate used elsewhere in the
 * server (context-budget.ts). */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** An absolute UTC date, YYYY-MM-DD. */
export function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

const PROJECT_PREFIX = "project:";

/** How a fact's scope reads in its line. A `peer:<key>` fact holds what a
 * tailnet peer said, which the owner's lead may read (3.4, design question
 * 5): the label says it is the peer's, so it is never taken for the
 * owner's own. A project's fact names the project, never its raw id, and
 * says "(another project)" when the reader works in a different one, so
 * what was decided or done there is not taken for this conversation's
 * (project-scope-plan 4.5). */
export function scopeLabel(scope: string, project?: PackFact["project"]): string {
  if (scope.startsWith("peer:")) return `${scope} (the peer's, not the owner's)`;
  if (!project || !scope.startsWith(PROJECT_PREFIX)) return scope;
  return `${project.name === null ? scope : `project ${project.name}`}${project.other ? " (another project)" : ""}`;
}

/** One fact line. `ref` is `f:<id>` by default; a session's short id
 * (`f3`, K-11) where the session has one. */
export function renderFact(fact: PackFact, ref: string = factRef(fact.id)): string {
  let line = `[${ref}] ${isoDate(fact.date)} ${scopeLabel(fact.scope, fact.project)}: ${oneLine(fact.statement)}`;
  if (fact.unconfirmed) line += " (unconfirmed)";
  if (fact.was) line += ` (was: ${oneLine(fact.was.value)}${fact.was.until === null ? "" : ` until ${isoDate(fact.was.until)}`})`;
  if (fact.conflict) line += " (conflict)";
  if (fact.outdated) line += " (possibly outdated)";
  return line;
}

export function renderEpisode(episode: PackEpisode): string {
  const text = oneLine(episode.text);
  const body = text.length > OLD_NOTE_MAX_CHARS ? `${text.slice(0, OLD_NOTE_MAX_CHARS)} [cut: knowledge_get ${episodeRef(episode.id)}]` : text;
  return `[${episodeRef(episode.id)}] ${isoDate(episode.date)} (old note) ${body}`;
}

export const renderItem = (item: PackItem) => (item.kind === "fact" ? renderFact(item) : renderEpisode(item));

/** R3: the one line returned when nothing relevant is visible. */
export function abstainLine(scopes: readonly string[]): string {
  return `no relevant memory in ${scopes.join(", ")}`;
}

/** Take one item from each entity in turn, entities in order of their best
 * item; every old note is its own group. `items` is already ranked. */
export function roundRobin(items: readonly PackItem[]): PackItem[] {
  const groups = new Map<string, PackItem[]>();
  for (const item of items) {
    const key = item.kind === "fact" ? entityRef(item.entity.id) : episodeRef(item.id);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const ordered: PackItem[] = [];
  for (let round = 0; ordered.length < items.length; round += 1) {
    for (const group of groups.values()) if (round < group.length) ordered.push(group[round]!);
  }
  return ordered;
}

/** "n more facts about X: knowledge_get ent:7", one per entity in order of
 * first appearance, then one line for the old notes left out. */
export function overflowLines(overflow: readonly PackItem[]): string[] {
  const entities = new Map<number, { name: string; count: number }>();
  const notes: number[] = [];
  for (const item of overflow) {
    if (item.kind === "episode") {
      notes.push(item.id);
      continue;
    }
    const entry = entities.get(item.entity.id);
    if (entry) entry.count += 1;
    else entities.set(item.entity.id, { name: item.entity.name, count: 1 });
  }
  const lines = [...entities].map(([id, { name, count }]) => `[more] ${count} more ${count === 1 ? "fact" : "facts"} about ${oneLine(name)}: knowledge_get ${entityRef(id)}`);
  if (notes.length > 0) lines.push(`[more] ${notes.length} more old ${notes.length === 1 ? "note" : "notes"}: knowledge_get ${notes.map(episodeRef).join(", ")}`);
  return lines;
}

/** Pack ranked items under the budget: round-robin across entities, stop at
 * the first item that does not fit, and name everything left out. The
 * pointer lines count against the budget too, so served items give way to
 * them when needed. */
export function packItems(items: readonly PackItem[], budget: RetrievalBudget): PackedSlice {
  const ordered = roundRobin(items);
  const rendered = ordered.map(renderItem);
  let count = 0;
  let used = 0;
  while (count < ordered.length && count < budget.maxFacts) {
    const cost = estimateTokens(rendered[count]!) + (count > 0 ? 1 : 0);
    if (used + cost > budget.maxTokens) break;
    used += cost;
    count += 1;
  }
  for (;;) {
    const lines = [...rendered.slice(0, count), ...overflowLines(ordered.slice(count))];
    const tokens = estimateTokens(lines.join("\n"));
    if (tokens <= budget.maxTokens || count === 0) {
      return { lines, served: ordered.slice(0, count), overflow: ordered.slice(count), tokens };
    }
    count -= 1;
  }
}
