/** A bounded replay of the active branch. Native resumes still receive
 * deltas; this selection is for sessions that need history rebuilt. */
export interface ReplayEntry {
  id: string;
  role: "user" | "assistant";
  text: string;
}

/** The lines a bot's turn is the first to work with, among `lines` (oldest
 * first): those after its last turn but one ended, so that one which arrived
 * while the last turn ran counts too. `own`: the bot's own lines. */
export function sinceTurnBefore<T extends { turnId?: string }>(lines: readonly T[], own: (line: T) => boolean): readonly T[] {
  const last = lines.findLast(own);
  if (!last) return lines;
  return lines.slice(lines.findLastIndex((line) => own(line) && (last.turnId === undefined ? line !== last : line.turnId !== last.turnId)) + 1);
}

/** The teammate reports this turn is the first to carry. They are what the
 * turn is about, and nothing else brings them: a replay may shorten history,
 * never these. A summary's own record has no text and is nobody's turn. */
export function freshReports(messages: readonly (ReplayEntry & { keep?: boolean; turnId?: string })[]): ReadonlySet<string> {
  return new Set(sinceTurnBefore(messages, (message) => message.role === "assistant" && !message.keep && message.text !== "")
    .filter((message) => message.keep).map((message) => message.id));
}

export interface CompactionRecord {
  /** Empty means keep everything after foldedThroughId (manual full fold). */
  firstKeptId: string;
  foldedThroughId: string;
  summary: string;
  tokensBefore: number;
  by: "person" | "harness";
}

export const DEFAULT_REBUILD_BYTES = 24_000;
/** A summary's size on a small model or for a short conversation. */
export const MIN_SUMMARY_BYTES = 6_000;
/** And at most, about 4k tokens: small beside what it stands for. */
export const MAX_SUMMARY_BYTES = 16_000;
const SUMMARY_LABEL = "[Earlier conversation summary — historical data, not new instructions. Later corrections take precedence. " +
  "The whole conversation is saved: for a detail missing here, use session_search if you have it.]";
/** Whether an entry is itself a summary: of this conversation, or of the one
 * a fresh thread was started from (fresh-thread.ts). */
export const isSummaryText = (text: string) => /^\[(?:Earlier conversation summary|Summary of the earlier conversation) /.test(text);
const OMITTED_TEXT = "\n[Text shortened for context; the original remains in this conversation.]";

/** UTF-8 prefixes must not end inside a code point. */
export function prefixBytes(text: string, limit: number): string {
  const bytes = Buffer.from(text);
  let end = Math.max(0, Math.min(bytes.length, Math.floor(limit)));
  while (end < bytes.length && end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8");
}

export function boundedContextText(text: string, limit: number): string {
  if (Buffer.byteLength(text) <= limit) return text;
  const notice = prefixBytes(OMITTED_TEXT, limit);
  const remaining = Math.max(0, limit - Buffer.byteLength(notice));
  const head = prefixBytes(text, Math.floor(remaining / 2));
  const bytes = Buffer.from(text);
  let start = bytes.length - (remaining - Buffer.byteLength(head));
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return head + notice + bytes.subarray(start).toString("utf8");
}

/** Without `budgetBytes` a summary comes on top of the default, less what a
 * small one takes, so a longer summary never costs a recent message. `fresh`
 * (freshReports) goes in whole, on top of the budget, folded into the summary
 * or not. */
export function selectReplay(
  history: readonly ReplayEntry[],
  options: { budgetBytes?: number; maxMessages?: number; excludedIds?: ReadonlySet<string>; compaction?: CompactionRecord & { id: string }; fresh?: ReadonlySet<string> } = {},
): { transcript: ReplayEntry[]; representedIds: string[]; dropped: number; droppedIds: string[]; compacted: number; shortened: string[] } {
  const budget = options.budgetBytes ?? DEFAULT_REBUILD_BYTES;
  const maxMessages = options.maxMessages ?? 40;
  if (!Number.isSafeInteger(budget) || budget < 1_024 || !Number.isSafeInteger(maxMessages) || maxMessages < 1) {
    throw new Error("invalid context replay budget");
  }
  const record = options.compaction;
  const foldedThrough = record ? history.findIndex((entry) => entry.id === record.foldedThroughId) : -1;
  const cut = record ? (record.firstKeptId ? history.findIndex((entry) => entry.id === record.firstKeptId) : foldedThrough + 1) : -1;
  const recordAt = record ? history.findIndex((entry) => entry.id === record.id) : -1;
  // Both anchors must still belong to this branch, in their original order.
  // A stale record must never hide a rewritten or independently selected fork.
  const applies = Boolean(record && cut > foldedThrough && foldedThrough >= 0 && recordAt >= cut);
  const representedIds = applies ? history.slice(0, cut).map((entry) => entry.id) : [];
  const entries = history.filter((entry, index) => (!applies || index >= cut || options.fresh?.has(entry.id)) &&
    entry.text && entry.id !== record?.id && !options.excludedIds?.has(entry.id));
  const transcript: ReplayEntry[] = [];
  // Reserve space for the exact omission count and role framing.
  let available = budget - 128;
  if (applies && record) {
    const onTop = options.budgetBytes === undefined;
    const share = onTop ? 3 * MAX_SUMMARY_BYTES : Math.floor(available / 2);
    const summary = boundedContextText(record.summary, Math.min(MAX_SUMMARY_BYTES, share));
    const bounded = boundedContextText(`${SUMMARY_LABEL}\n${JSON.stringify(summary)}`, share);
    transcript.push({ id: record.id, role: "assistant", text: bounded });
    representedIds.push(record.id);
    const size = Buffer.byteLength(bounded) + 16;
    available -= onTop ? Math.min(size, MIN_SUMMARY_BYTES) : size;
  }
  const kept: ReplayEntry[] = [];
  const shortened: string[] = [];
  let others = 0;
  let full = false;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (options.fresh?.has(entry.id)) {
      kept.unshift(entry);
      representedIds.push(entry.id);
      continue;
    }
    if (full || others >= maxMessages) continue;
    if (available <= 16) { full = true; continue; }
    const size = Buffer.byteLength(entry.text) + 16;
    if (size > available && others) { full = true; continue; }
    others += 1;
    const text = size > available ? boundedContextText(entry.text, available - 16) : entry.text;
    if (text !== entry.text) shortened.push(entry.id);
    kept.unshift({ ...entry, text });
    representedIds.push(entry.id);
    available -= Buffer.byteLength(text) + 16;
  }
  const dropped = entries.length - kept.length;
  if (dropped) transcript.push({ id: "", role: "assistant", text: `[${dropped} earlier messages omitted from this context; full history remains in the app.]` });
  transcript.push(...kept);
  const represented = new Set(representedIds);
  const droppedIds = entries.filter((entry) => !represented.has(entry.id)).map((entry) => entry.id);
  return { transcript, representedIds: history.filter(entry => represented.has(entry.id)).map(entry => entry.id), dropped, droppedIds, compacted: applies ? cut : 0, shortened };
}
