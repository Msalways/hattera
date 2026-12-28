// Cutting one `tools/call` result of a bot's own MCP server to a budget, and
// saving the whole of it to a file. How a text is cut is mcp-trim.ts; this is
// the part that knows a result's shape and the folder. Used by the two
// processes that stand between a program and an engine: mcp-gate.ts, and a
// connection's helper (connections/child.ts).
import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { trimResultText, trimStructured } from "./mcp-trim.ts";

type Json = Record<string, unknown>;

/** Saved results older than this are swept: they exist for the turn that
 * produced them, not forever. */
const SPILL_MAX_AGE_MS = 24 * 60 * 60_000;

export interface ResultTrimOptions {
  /** Characters a result may keep; 0 leaves every result as it is. */
  budget: number;
  /** Where the untrimmed text is saved; "" for nowhere. */
  spillDir: string;
  /** Whether the model is told where the untrimmed result was saved. Off by
   * default: offering the path measured WORSE than no trimming, because the
   * model reads the file back in. See TrimInput.spillHint. */
  spillHint?: boolean;
  /** Told why the whole result could not be saved. */
  onSpillError?: (error: unknown) => void;
}

/** Delete saved results older than SPILL_MAX_AGE_MS. Best effort: a sweep
 * that fails must never stop the bot's tools from working. */
export function sweepSpill(dir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - SPILL_MAX_AGE_MS;
  for (const entry of entries) {
    try {
      const path = join(dir, entry);
      if (statSync(path).mtimeMs < cutoff) rmSync(path, { force: true });
    } catch {
      /* another process may be sweeping the same directory */
    }
  }
}

let spilled = 0;

/** Save the untrimmed text and return its path, or undefined when there is
 * nowhere to put it: the trim still happens, the model is just told the rest
 * was discarded rather than where to find it. */
function spill({ spillDir, onSpillError }: ResultTrimOptions, tool: string, text: string): string | undefined {
  if (!spillDir) return undefined;
  const safeTool = tool.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 60) || "tool";
  const path = join(spillDir, `${Date.now()}-${process.pid}-${spilled++}-${safeTool}.json`);
  try {
    mkdirSync(spillDir, { recursive: true, mode: 0o700 });
    writeFileSync(path, text, { mode: 0o600 });
    return path;
  } catch (error) {
    onSpillError?.(error);
    return undefined;
  }
}

/** Rewrite one `tools/call` result in place. Returns true when anything was
 * actually trimmed. */
export function trimCallResult(result: Json, tool: string, options: ResultTrimOptions): boolean {
  const { budget, spillHint = false } = options;
  if (budget === 0) return false;
  const content = result.content;
  if (!Array.isArray(content)) return false;

  // The text blocks are what a provider puts in the model's context, and a
  // server that answers with several is answering with one payload split up,
  // so they share the budget rather than each getting it.
  const textBlocks = content.filter(
    (block): block is Json & { text: string } =>
      Boolean(block) && typeof block === "object" && (block as Json).type === "text" && typeof (block as Json).text === "string",
  );
  const total = textBlocks.reduce((sum, block) => sum + block.text.length, 0);
  if (!textBlocks.length || total <= budget) return false;

  const share = Math.floor(budget / textBlocks.length);
  const path = spill(options, tool, textBlocks.map((block) => block.text).join("\n"));
  let trimmed = false;
  for (const block of textBlocks) {
    const outcome = trimResultText({ text: block.text, budget: share, spillPath: path, spillHint, toolName: tool });
    if (!outcome.trimmed) continue;
    block.text = outcome.text;
    trimmed = true;
  }

  // A tool that also answers with structuredContent would otherwise hand the
  // provider a second, full copy of everything just cut. Trim it the same way,
  // structurally only, so it stays valid against the tool's output schema,
  // and leave it untouched when it cannot be cut without mangling it.
  if (trimmed && result.structuredContent && typeof result.structuredContent === "object") {
    const structured = trimStructured(result.structuredContent, budget);
    if (structured) result.structuredContent = structured.value as Json;
  }
  return trimmed;
}
