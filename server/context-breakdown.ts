// "What is in it" (SV-07): an estimate of what fills a conversation's
// context, by part, next to the engine's own reading. Bytes, read as about
// four a token; no engine is asked. Pure: the route hands in the last turn's
// prompt sections, the active branch and the reading.
import { CONTEXT_BYTES_PER_TOKEN, CONTEXT_PARTS, type ContextBreakdown, type ContextPart } from "../shared/api/context.ts";
import type { WireMessage as Message } from "../shared/wire.ts";

/** Prompt sections (server/system-prompt.ts ids) counted as memory. */
const MEMORY_SECTIONS = new Set(["memory", "team-memory", "recent"]);

/** An attached image or file, as an engine reads it: a flat guess, since
 * the transcript keeps no size an engine would charge for it. */
export const ATTACHMENT_TOKENS = 1_500;

export interface BreakdownInput {
  /** The last turn's system prompt, by section; undefined when no turn ran
   * since the app started. */
  sections: ReadonlyArray<{ id: string; bytes: number }> | undefined;
  /** The conversation's active branch, oldest first. */
  messages: readonly Message[];
  /** The engine's latest reading, when there is one. */
  measured: { tokens: number; window?: number } | undefined;
}

const bytes = (text: string | undefined) => (text ? Buffer.byteLength(text, "utf8") : 0);

/** The messages the context still holds in full: after the latest
 * compaction's cut, when that record still belongs to this branch. */
function sinceCompaction(messages: readonly Message[]): { kept: readonly Message[]; summary: string } {
  const at = messages.findLastIndex((message) => message.kind === "compaction" && message.compaction);
  if (at < 0) return { kept: messages, summary: "" };
  const record = messages[at]!.compaction!;
  const anchor = record.firstKeptId || record.foldedThroughId;
  const index = messages.findIndex((message) => message.id === anchor);
  if (index < 0) return { kept: messages, summary: "" };
  const cut = record.firstKeptId ? index : index + 1;
  return { kept: messages.slice(cut).filter((message) => message.kind !== "compaction"), summary: record.summary };
}

export function contextBreakdown(input: BreakdownInput): ContextBreakdown {
  const size: Record<ContextPart, number> = { instructions: 0, memory: 0, files: 0, transcript: 0, tools: 0 };
  for (const section of input.sections ?? []) size[MEMORY_SECTIONS.has(section.id) ? "memory" : "instructions"] += section.bytes;
  const { kept, summary } = sinceCompaction(input.messages);
  size.transcript += bytes(summary);
  let attachments = 0;
  for (const message of kept) {
    if (message.kind === "text" || message.carriedFrom) size.transcript += bytes(message.text);
    if (message.kind === "activity" && message.tool) size.tools += bytes(message.tool.name) + bytes(message.tool.input) + bytes(message.tool.output);
    attachments += message.attachments?.length ?? 0;
  }
  const tokens = (part: ContextPart) => Math.ceil(size[part] / CONTEXT_BYTES_PER_TOKEN) + (part === "files" ? attachments * ATTACHMENT_TOKENS : 0);
  const parts = CONTEXT_PARTS.map((part) => ({ part, tokens: tokens(part) }));
  const estimatedTokens = parts.reduce((sum, part) => sum + part.tokens, 0);
  const measured = input.measured && input.measured.tokens > 0 ? input.measured : undefined;
  return {
    parts,
    estimatedTokens,
    measured: measured ? { tokens: measured.tokens, ...(measured.window ? { window: measured.window } : {}) } : null,
    differsByPercent: measured ? Math.round((Math.abs(estimatedTokens - measured.tokens) / measured.tokens) * 100) : null,
    promptKnown: input.sections !== undefined,
  };
}
