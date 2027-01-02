// The entry grammar of MEMORY.md, read back: one dated line per fact,
// `- YYYY-MM-DD · from <source> · text[ · until YYYY-MM-DD]`, with a
// struck-through body for a superseded fact. Pure helpers shared by the
// prompt loader (which hides expired lines), background capture (which
// must not add a fact the notebook already holds), the nightly tidy-up and
// the rule that keeps MEMORY.md within what loads (server/workspace.ts).

export const UNTIL_DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATED = /^(- (\d{4}-\d{2}-\d{2}) · (?:from [^·\n]* · )?)(.*)$/;
const UNTIL_MARK = / · until (\d{4}-\d{2}-\d{2})(?= · |$)/;
const TRAILING_MARKS = /(?: · (?:updated|confirmed|until|expired|superseded|moved) \d{4}-\d{2}-\d{2})+$/;
const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+/;
/** A safety or health fact must load into every turn: neither the organize
 * step nor the size rule moves one out of MEMORY.md, whatever else happens.
 * Seen live — a model moved "is vegetarian" into a food topic despite being
 * told diet is core. */
const ALWAYS_CORE = /\b(?:allerg\w*|anaphyla\w*|intoleran\w*|vegetarian|vegan|halal|kosher|gluten|lactose|diet\w*|diabet\w*|asthma\w*|epilep\w*|pregnan\w*|medicat\w*|medicine|medical|disabilit\w*|wheelchair|blind|deaf|health)\b/i;

export function alwaysCore(body: string): boolean {
  return ALWAYS_CORE.test(body);
}

export interface MemoryEntryLine {
  /** Zero-based line number in the file. */
  line: number;
  /** One past the entry's last line: the lines under it belong to it. */
  end: number;
  /** The dated line alone. What moves, hides or compares an entry takes
   * `below` with it: wholeEntry, entryFact, entryIdentity. */
  raw: string;
  /** The lines under it, as they are in the file. */
  below: string[];
  /** `- 2026-09-25 · from chat "X" · ` */
  prefix: string;
  /** The fact alone: no prefix, no trailing date marks, no strike-through. */
  body: string;
  date: string;
  until: string | null;
  struck: boolean;
}

/** Whether `value` is a real calendar date in YYYY-MM-DD form. */
export function isMemoryDate(value: unknown): value is string {
  if (typeof value !== "string" || !UNTIL_DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

export function untilMark(until: string | undefined): string {
  return until ? ` · until ${until}` : "";
}

/** A line with an odd number of fences opens or closes a code block. */
const togglesFence = (line: string) => (line.match(/```/g)?.length ?? 0) % 2 === 1;

/** Every dated entry in a MEMORY.md text, in file order. Hand-written lines
 * without a date are not entries and are never touched by upkeep. An entry
 * also owns the lines under it, up to the next dated line: indented ones
 * (Markdown's list rule; how an entry with a code block is written) and a
 * code block it opens, through its closing fence (how such entries were
 * written before). A fence that never closes claims nothing. */
export function parseMemoryEntries(text: string): MemoryEntryLine[] {
  const out: MemoryEntryLine[] = [];
  const lines = text.split("\n");
  for (let line = 0; line < lines.length;) {
    const raw = lines[line];
    const m = DATED.exec(raw);
    if (!m) {
      line += 1;
      continue;
    }
    let open = togglesFence(raw);
    let end = line + 1;
    for (let next = line + 1; next < lines.length && !DATED.test(lines[next]); next += 1) {
      if (!open && !/^[ \t]/.test(lines[next]) && !lines[next].startsWith("```")) break;
      if (togglesFence(lines[next])) open = !open;
      if (!open) end = next + 1;
    }
    const rest = m[3];
    const struck = rest.startsWith("~~");
    const until = UNTIL_MARK.exec(rest)?.[1] ?? null;
    const body = rest.replace(TRAILING_MARKS, "").replace(/^~~/, "").replace(/~~$/, "").trim();
    out.push({ line, end, raw, below: lines.slice(line + 1, end), prefix: m[1], body, date: m[2], until, struck });
    line = end;
  }
  return out;
}

/** The entry as the file holds it, with `mark` after its dated line. */
export function wholeEntry(entry: Pick<MemoryEntryLine, "raw" | "below">, mark = ""): string {
  return [`${entry.raw}${mark}`, ...entry.below].join("\n");
}

/** What the entry says: its body and the lines under it. */
export function entryFact(entry: Pick<MemoryEntryLine, "body" | "below">): string {
  return [entry.body, ...entry.below].join("\n");
}

/** The text without these entries, each dropped with the lines under it. */
export function withoutEntries(text: string, entries: readonly Pick<MemoryEntryLine, "line" | "end">[]): string {
  const gone = new Set<number>();
  for (const { line, end } of entries) for (let index = line; index < end; index += 1) gone.add(index);
  return text.split("\n").filter((_, index) => !gone.has(index)).join("\n");
}

/** The lines under a struck entry, struck too. Strike-through means nothing
 * inside a code block, so its fences go; every line stays indented, so it
 * still belongs to the entry. */
export function strikeBelow(below: readonly string[]): string[] {
  return below.filter((line) => !/^\s*```/.test(line)).flatMap((line) => {
    const [, indent, bullet, rest] = /^(\s*)((?:(?:[-*•]|\d+[.)])\s+)?)(.*)$/.exec(line)!;
    const said = rest.replace(/```|~~/g, "").trim();
    return said ? [`${indent || "  "}${bullet}~~${said}~~`] : [];
  });
}

/** A live entry whose `until` day has passed. The until day itself still counts. */
export function isExpired(entry: Pick<MemoryEntryLine, "until" | "struck">, today: string): boolean {
  return !entry.struck && entry.until !== null && entry.until < today;
}

/** MEMORY.md with expired live entries left out: what a turn should see.
 * The file is untouched; the tidy-up moves them to the archive. */
export function withoutExpired(text: string, today: string): { text: string; hidden: number } {
  const expired = parseMemoryEntries(text).filter((e) => isExpired(e, today));
  if (!expired.length) return { text, hidden: 0 };
  return { text: withoutEntries(text, expired), hidden: expired.length };
}

/** The identity of a fact, for "is this already written down". Deliberately
 * narrow: whitespace collapses, a bullet marker and one trailing full stop
 * drop, and nothing else changes — `Balance is -10` and `Balance is 10`,
 * `C++` and `C`, `1.5` and `15`, `/tmp/a` and `/tmp/b`, `API_KEY` and
 * `api_key` stay different facts. A near-duplicate is left for a person
 * (or the contradiction pass) to judge; losing a distinct fact is worse
 * than keeping two phrasings of one. */
export function factIdentity(text: string): string {
  return text
    .normalize("NFC")
    .replace(BULLET, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.$/, "")
    .trim();
}

/** The identity of a whole entry. The lines under it count as written:
 * two code blocks that differ only in their indentation are not the same. */
export function entryIdentity(entry: Pick<MemoryEntryLine, "body" | "below">): string {
  return [factIdentity(entry.body), ...entry.below.map((line) => line.trimEnd())].join("\n").trim();
}

/** An entry, or a line written by hand, as it would be compared: the
 * grammar's prefix and marks stripped when it is an entry, the bullet
 * stripped otherwise. */
export function lineFactIdentity(text: string): string {
  const entry = parseMemoryEntries(text)[0];
  if (entry) return entry.struck ? "" : entryIdentity(entry);
  return factIdentity(text.replace(/~~/g, ""));
}

/** Every live fact identity in a notebook, for dedupe against it: each
 * entry whole, and each line by itself. */
export function notebookIdentities(text: string): Set<string> {
  const entries = parseMemoryEntries(text);
  const live = withoutEntries(text, entries.filter((entry) => entry.struck));
  return new Set([...entries.filter((entry) => !entry.struck).map(entryIdentity), ...live.split("\n").map(lineFactIdentity)].filter(Boolean));
}
