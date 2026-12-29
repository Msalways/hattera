// What a run used, read from the logs its engines keep: one row per request,
// so what was stored, what was read again and what was written are told apart.
// Hattera's own ledger has one row per turn and does not say what was stored.
//
// A run is found by the folder it ran in: every folder of a run lies under
// one temporary folder of its own, so no other session on this computer is
// counted.
//
// Tokens of two makers are not the same unit (each counts text its own way),
// so rows keep their model and nothing here adds two engines together.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export interface RequestTokens {
  engine: "claude" | "codex";
  model: string;
  at: number;
  /** The engine's session: one conversation of one bot. */
  session: string;
  /** Input that came from no cache and went into none. */
  fresh: number;
  /** Input the engine stored in its cache. Codex does not report it: what it
   * stored is part of `fresh`. */
  stored: number;
  /** Input read again from the cache. */
  reread: number;
  output: number;
}

export interface TokenSum {
  requests: number;
  sessions: number;
  /** Fresh and stored together: what the engine had to process. */
  processed: number;
  reread: number;
  output: number;
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
const lines = function* (file: string): Generator<any> {
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      yield JSON.parse(line);
    } catch { /* a line still being written */ }
  }
};
const filesUnder = (folder: string): string[] =>
  existsSync(folder) ? readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".jsonl")).map((name) => join(folder, name)) : [];

/** The name Claude Code gives a folder under ~/.claude/projects. */
export const claudeFolderName = (path: string): string => path.replace(/[^A-Za-z0-9]/g, "-");

/** Every request of the Claude sessions that ran in `root` or below it.
 * A streamed answer is written several times under one id; its last usage
 * counts, once. */
export function claudeRequests(projects: string, root: string): RequestTokens[] {
  if (!existsSync(projects)) return [];
  const prefix = claudeFolderName(root).toLowerCase();
  const own = readdirSync(projects).filter((name) => name.toLowerCase() === prefix || name.toLowerCase().startsWith(`${prefix}-`));
  const byId = new Map<string, RequestTokens>();
  for (const file of own.flatMap((name) => filesUnder(join(projects, name)))) {
    for (const row of lines(file)) {
      const usage = row.type === "assistant" ? row.message?.usage : undefined;
      // "<synthetic>" rows are Claude Code's own words, not a request.
      if (!usage || String(row.message.model ?? "").startsWith("<")) continue;
      byId.set(row.message.id, {
        engine: "claude", model: String(row.message.model), at: byId.get(row.message.id)?.at ?? Date.parse(row.timestamp), session: file,
        fresh: count(usage.input_tokens), stored: count(usage.cache_creation_input_tokens), reread: count(usage.cache_read_input_tokens), output: count(usage.output_tokens),
      });
    }
  }
  return [...byId.values()];
}

const samePath = (path: string): string => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** Every request of the Codex sessions that ran in `root` or below it, from
 * session files changed since `since`. The same count is written again when
 * nothing was asked in between; it counts once. */
export function codexRequests(sessions: string, root: string, since: number): RequestTokens[] {
  const rows: RequestTokens[] = [];
  const under = `${samePath(root)}/`;
  for (const file of filesUnder(sessions).filter((name) => statSync(name).mtimeMs >= since)) {
    let model = "";
    let mine: boolean | null = null;
    let last = "";
    for (const row of lines(file)) {
      const payload = row.payload ?? {};
      if (mine === null) {
        mine = `${samePath(String(payload.cwd ?? ""))}/`.startsWith(under);
        if (!mine) break;
      }
      if (row.type === "turn_context" && payload.model) model = String(payload.model);
      const usage = payload.type === "token_count" ? payload.info?.last_token_usage : undefined;
      if (!usage) continue;
      const total = JSON.stringify(payload.info.total_token_usage ?? usage);
      if (total === last) continue;
      last = total;
      const reread = count(usage.cached_input_tokens);
      rows.push({ engine: "codex", model, at: Date.parse(row.timestamp), session: file, fresh: Math.max(0, count(usage.input_tokens) - reread), stored: 0, reread, output: count(usage.output_tokens) });
    }
  }
  return rows;
}

export function sumOf(rows: readonly RequestTokens[]): TokenSum {
  const sum: TokenSum = { requests: rows.length, sessions: new Set(rows.map((row) => row.session)).size, processed: 0, reread: 0, output: 0 };
  for (const row of rows) {
    sum.processed += row.fresh + row.stored;
    sum.reread += row.reread;
    sum.output += row.output;
  }
  return sum;
}

/** The sums per model, most processed first. */
export function perModel(rows: readonly RequestTokens[]): Record<string, TokenSum> {
  const names = [...new Set(rows.map((row) => `${row.engine}:${row.model}`))];
  return Object.fromEntries(names.map((name) => [name, sumOf(rows.filter((row) => `${row.engine}:${row.model}` === name))] as const).sort(([, a], [, b]) => b.processed - a.processed));
}
