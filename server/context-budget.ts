import type { ModelCatalog } from "./contracts.ts";
import { modelContextWindow } from "./model-context-window.ts";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
const positive = (n: number | null | undefined): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;

export function contextWindowFor(model: string | undefined, catalog?: ModelCatalog, reported?: number): number {
  if (positive(reported)) return reported;
  const declared = catalog?.options.find((option) => option.id === model)?.contextWindow;
  if (positive(declared)) return declared;
  const inferred = model ? modelContextWindow(model) : undefined;
  return positive(inferred) ? inferred : DEFAULT_CONTEXT_WINDOW;
}

/** The size from which a conversation is worth shortening, whatever its model
 * could hold: every step reads all of it again. Generous for real work, and a
 * fifth of what a 1M window would let it grow to. */
export const CHAT_LIMIT_TOKENS = 200_000;

/** The limit an account sets for its engine: a token count, "auto" to leave it
 * to the engine, "off" to pass nothing. A count is clamped and nonsense is the
 * default: a mistyped setting must not fail every turn. */
export function chatLimitSetting(value: string | undefined): number | "auto" | "off" {
  const raw = (value ?? "").trim().toLowerCase();
  if (raw === "auto" || raw === "off") return raw;
  const parsed = raw ? Number(raw) : CHAT_LIMIT_TOKENS;
  return positive(parsed) ? Math.min(1_000_000, Math.max(100_000, Math.floor(parsed))) : CHAT_LIMIT_TOKENS;
}

/** The size at which Hattera itself shortens a conversation on this engine,
 * unless `context.compactAt` says otherwise. Claude and Codex take the limit
 * as a setting and shorten better, inside a turn too, so none of ours is put
 * under theirs. No other engine takes one. */
export function chatLimitFor(driverKind: string): number {
  return driverKind === "claudeAgent" || driverKind === "codex" ? Infinity : CHAT_LIMIT_TOKENS;
}

/** Leave headroom even for a small local model. An 8k lower bound would
 * make compaction unreachable on models whose entire window is 8k. */
export function compactBudget(window: number, compactAt?: number, nativeCompactAt?: number, limit = Infinity): number {
  if (!positive(window)) throw new Error("invalid model context window");
  const configured = positive(compactAt) ? (compactAt < 1 ? window * compactAt : compactAt) : Math.min(window * 0.8, limit);
  return Math.max(1, Math.floor(Math.min(configured, window * 0.9, positive(nativeCompactAt) ? nativeCompactAt * 0.9 : Infinity)));
}

export function shouldCompact(input: { contextTokens?: number; estimatedBytes: number; budget: number; floor?: number; window: number; nativeCompactAt?: number }): boolean {
  // Summed input across tool rounds is NOT a context-window measurement.
  const size = positive(input.contextTokens) ? input.contextTokens : Math.ceil(input.estimatedBytes / 4);
  // Regrowth avoids repeatedly folding an irreducible prompt, but cannot
  // delay the harness beyond a known provider-native compaction boundary.
  const ceiling = compactBudget(input.window, input.window, input.nativeCompactAt);
  const threshold = Math.min(ceiling, positive(input.floor) ? Math.max(input.budget, input.floor * 1.25) : input.budget);
  return size >= threshold;
}
