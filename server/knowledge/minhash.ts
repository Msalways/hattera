// K-06: fuzzy name matching for entity resolution, with no model
// (knowledge-and-store 3.2 step 4, after Graphiti's dedup helpers):
// - an entropy gate: a short single-word name, or one with little variety
//   in its letters, is never matched fuzzily (too many false friends);
// - MinHash over 3-gram shingles (32 permutations, LSH bands of 4 rows) to
//   find candidates, then the exact Jaccard of the shingle sets, which must
//   be at least 0.9.
// Deterministic: fixed seeds, no randomness.
import { normaliseName } from "./store.ts";

export const PERMUTATIONS = 32;
export const BAND_ROWS = 4;
export const MATCH_JACCARD = 0.9;
/** Below this many characters and with one word, a name is too short to match fuzzily. */
const MIN_FUZZY_CHARS = 6;
const MIN_ENTROPY = 1.5;
const PRIME = 4_294_967_311; // the first prime above 2^32

/** The 3-character shingles of a name in its normalised form. */
export function shingles(name: string): Set<string> {
  const text = normaliseName(name);
  const out = new Set<string>();
  if (text.length < 3) {
    if (text) out.add(text);
    return out;
  }
  for (let index = 0; index + 3 <= text.length; index += 1) out.add(text.slice(index, index + 3));
  return out;
}

/** Shannon entropy of a name's characters, in bits. */
export function entropy(name: string): number {
  const text = normaliseName(name).replace(/\s+/g, "");
  if (!text) return 0;
  const counts = new Map<string, number>();
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const share = count / text.length;
    bits -= share * Math.log2(share);
  }
  return bits;
}

/** Whether a name may be matched fuzzily at all. */
export function fuzzyAllowed(name: string): boolean {
  const text = normaliseName(name);
  if (text.length < MIN_FUZZY_CHARS && !text.includes(" ")) return false;
  return entropy(text) >= MIN_ENTROPY;
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 1;
  let both = 0;
  for (const item of a) if (b.has(item)) both += 1;
  return both / (a.size + b.size - both);
}

/** 32-bit FNV-1a. */
function fnv(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** Fixed permutation coefficients (a, b) for h(x) = (a * x + b) mod PRIME. */
const COEFFICIENTS: ReadonlyArray<readonly [number, number]> = Array.from({ length: PERMUTATIONS }, (_, index) =>
  [(fnv(`a${index}`) % (PRIME - 1)) + 1, fnv(`b${index}`) % PRIME] as const);

export function signature(set: Set<string>): number[] {
  const hashes = [...set].map(fnv);
  return COEFFICIENTS.map(([a, b]) => {
    let min = Number.MAX_SAFE_INTEGER;
    for (const x of hashes) {
      const value = Number((BigInt(a) * BigInt(x) + BigInt(b)) % BigInt(PRIME));
      if (value < min) min = value;
    }
    return min;
  });
}

/** The LSH band keys of a signature: two names that share any band are candidates. */
export function bands(sig: readonly number[]): string[] {
  const keys: string[] = [];
  for (let start = 0; start < sig.length; start += BAND_ROWS) keys.push(`${start}:${sig.slice(start, start + BAND_ROWS).join(",")}`);
  return keys;
}

/** The candidates whose name is a fuzzy match for `name` (Jaccard of
 * shingles at least 0.9), best first, then by id; none when the gate says
 * the name is too short or plain to match fuzzily. */
export function fuzzyMatches<T extends { id: number; name: string }>(name: string, candidates: readonly T[]): T[] {
  if (!fuzzyAllowed(name)) return [];
  const wanted = shingles(name);
  const keys = new Set(bands(signature(wanted)));
  return candidates
    .filter((candidate) => fuzzyAllowed(candidate.name))
    .map((candidate) => ({ candidate, set: shingles(candidate.name) }))
    .filter(({ set }) => bands(signature(set)).some((key) => keys.has(key)))
    .map(({ candidate, set }) => ({ candidate, score: jaccard(wanted, set) }))
    .filter(({ score }) => score >= MATCH_JACCARD)
    .sort((a, b) => b.score - a.score || a.candidate.id - b.candidate.id)
    .map(({ candidate }) => candidate);
}
