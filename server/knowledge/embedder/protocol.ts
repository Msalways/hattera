// K-18: the messages between the server and its embedder child process
// (client.ts, serve.ts). The child loads the embedding runtime the owner
// downloaded (load-runtime.ts) and answers embed requests; a native crash
// there ends only that process.

/** EmbeddingGemma's prompts (its model card, SP-7): queries and documents
 * are embedded with different prefixes. */
export type EmbedMode = "query" | "document";

/** Inputs are cut to this many tokens: by the client's estimate before
 * sending, and by the tokenizer in the child. */
export const MAX_INPUT_TOKENS = 512;

export type ToEmbedder =
  | { type: "embed"; id: number; texts: string[]; mode: EmbedMode }
  | { type: "shutdown" };

export type FromEmbedder =
  /** The model is loaded; vectors will be made with `modelId`. */
  | { type: "ready"; modelId: string }
  | { type: "vectors"; id: number; vectors: Float32Array[] }
  | { type: "failed"; id: number; error: string }
  /** The runtime or the model is not installed (or not usable): not a
   * crash, and nothing to restart until the owner installs it. */
  | { type: "unavailable"; reason: string };

/** What a loaded runtime gives the child: unit vectors of VECTOR_DIMS. */
export interface EmbedderBackend {
  modelId: string;
  embed(texts: readonly string[], mode: EmbedMode): Promise<Float32Array[]>;
}

/** The runtime or model is not there, or would load from somewhere else. */
export class RuntimeMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeMissingError";
  }
}

/** Environment the child reads its configuration from. */
export const EMBEDDER_ENV = {
  runtime: "HATTERA_EMBEDDER_RUNTIME",
  model: "HATTERA_EMBEDDER_MODEL",
  threads: "HATTERA_EMBEDDER_THREADS",
} as const;
