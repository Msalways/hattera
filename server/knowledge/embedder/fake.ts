// K-18: a fake embedder with deterministic vectors, for tests and the
// fixture (no model is ever downloaded in CI). Feature hashing: each word of
// the text adds a signed unit to one of VECTOR_DIMS buckets, then the vector
// is normalised. Texts sharing words land close together, texts sharing
// none land far apart, the same text always gives the same vector, and
// word order does not matter.
import { truncateAndNormalise, VECTOR_DIMS } from "../vector-math.ts";
import type { EmbedderBackend, EmbedMode } from "./protocol.ts";

export const FAKE_MODEL_ID = "fake-hashing-embedder@1";

/** FNV-1a, 32 bits. */
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

const words = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** The fake vector of `text`: unit length, VECTOR_DIMS dimensions. The mode
 * is ignored, so a query and the same words as a document coincide. */
export function fakeEmbed(text: string, _mode: EmbedMode = "document"): Float32Array {
  const values = new Float64Array(VECTOR_DIMS);
  const tokens = words(text);
  // An empty text still gets a fixed unit vector.
  if (tokens.length === 0) values[0] = 1;
  for (const token of tokens) {
    const hash = fnv1a(token);
    values[hash % VECTOR_DIMS]! += (hash & 0x80000000) ? -1 : 1;
    // A second, weaker bucket, so one collision does not make two words equal.
    const second = fnv1a(`${token}#`);
    values[second % VECTOR_DIMS]! += ((second & 0x80000000) ? -1 : 1) * 0.5;
  }
  return truncateAndNormalise(values);
}

export const fakeBackend: EmbedderBackend = {
  modelId: FAKE_MODEL_ID,
  embed: async (texts, mode) => texts.map((text) => fakeEmbed(text, mode)),
};
