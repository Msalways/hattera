// K-18: loads the embedding runtime and model in the embedder child, ONLY
// from the component folders the owner downloaded (rnd/finish-plan.md
// section 1.6, owner decisions of 2026-12-16). Nothing of the runtime ships
// with Hattera: `@huggingface/transformers` and `onnxruntime-node` are not
// dependencies, are not in the server bundle and are never looked up in a
// node_modules folder of the app.
//
// The runtime component folder holds the packages as `node_modules/<name>/`
// (the paths the manifest extracts them to). Loading:
//   1. both folders must carry their `ready` marker (download.ts writes it
//      last), else "not installed";
//   2. module resolution hooks go in first, for this process only: any
//      import made from inside the runtime folder must resolve to a Node
//      built-in or to a file inside that folder. A package missing there is
//      refused, never found by walking up to some other node_modules.
//      NODE_PATH is not set for the child (client.ts) and is not consulted
//      by ES module resolution anyway;
//   3. `sharp` resolves to an in-process stub. transformers.js imports it
//      statically for images (SP-7 section 6) even when it only embeds
//      text, and sharp brings libvips (LGPL), which Hattera neither ships
//      nor downloads. The stub throws if anything ever calls it;
//   4. transformers.js is imported by the absolute file URL of its entry,
//      read from its own package.json inside the runtime folder;
//   5. `allowRemoteModels = false` and the local model folder, so nothing is
//      fetched; the ONNX session gets the CPU memory arena off (SP-7: with
//      it on, Electron's allocator traps on a large batch) and 2 to 4 threads.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { READY_MARKER } from "../components/manifest.ts";
import { truncateAndNormalise } from "../vector-math.ts";
import { MAX_INPUT_TOKENS, RuntimeMissingError, type EmbedderBackend, type EmbedMode } from "./protocol.ts";

export const TRANSFORMERS_PACKAGE = "@huggingface/transformers";
/** Packages the runtime folder must hold before anything is imported. */
export const RUNTIME_PACKAGES = [TRANSFORMERS_PACKAGE, "onnxruntime-node", "onnxruntime-common"] as const;
/** EmbeddingGemma's prompts (its model card, SP-7). */
export const PREFIXES: Record<EmbedMode, string> = {
  query: "task: search result | query: ",
  document: "title: none | text: ",
};
/** The quantised weights the model component holds (`onnx/model_q4.onnx`). */
export const MODEL_DTYPE = "q4";

/** What `sharp` resolves to inside the embedder child. */
export const SHARP_STUB_URL = `data:text/javascript,${encodeURIComponent(
  "export default function sharp() { throw new Error('Images are not supported by Hattera\\'s embedder.'); }",
)}`;

/** ONNX Runtime session options: the arena off, always (SP-7), and 2 to 4
 * intra-op threads so a backfill does not starve the rest of the app. */
export function sessionOptions(threads?: number): { enableCpuMemArena: false; intraOpNumThreads: number; interOpNumThreads: 1 } {
  const wanted = Number.isFinite(threads) && threads ? Math.round(threads) : 2;
  return { enableCpuMemArena: false, intraOpNumThreads: Math.min(4, Math.max(2, wanted)), interOpNumThreads: 1 };
}

const inside = (path: string, folder: string) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

function readyFolder(folder: string, what: string): string {
  if (!folder || !existsSync(join(folder, READY_MARKER))) throw new RuntimeMissingError(`The ${what} is not installed.`);
  return realpathSync(folder);
}

/** The ES module entry of a package inside the runtime folder, from its
 * package.json (`exports["."]` for node or import, else `main`, as Node
 * resolves it), refused unless it stays inside the package. */
export function packageEntry(runtimeFolder: string, name: string): string {
  const root = join(runtimeFolder, "node_modules", ...name.split("/"));
  const manifestFile = join(root, "package.json");
  if (!existsSync(manifestFile)) throw new RuntimeMissingError(`The embedding runtime has no ${name}.`);
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as { exports?: unknown; main?: unknown };
  const pick = (value: unknown): string | null => {
    if (typeof value === "string") return value;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const conditions = value as Record<string, unknown>;
    for (const key of ["node", "import", "default"]) {
      const found = pick(conditions[key]);
      if (found) return found;
    }
    return null;
  };
  const exportsField = manifest.exports;
  const dot = exportsField && typeof exportsField === "object" && !Array.isArray(exportsField) && "." in exportsField
    ? (exportsField as Record<string, unknown>)["."] : exportsField;
  const relative = pick(dot) ?? (typeof manifest.main === "string" ? manifest.main : null);
  if (!relative) throw new RuntimeMissingError(`${name} in the embedding runtime names no entry file.`);
  const entry = join(root, relative);
  if (!inside(entry, root) || !existsSync(entry)) throw new RuntimeMissingError(`${name} in the embedding runtime has no usable entry file.`);
  return entry;
}

let hooked: string | null = null;

/** Resolution hooks for this process: imports from inside `runtimeFolder`
 * stay inside it (or are Node built-ins), and `sharp` is the stub. */
export function confineRuntime(runtimeFolder: string): void {
  const folder = realpathSync(runtimeFolder);
  if (hooked === folder) return;
  if (hooked) throw new Error("The embedder runtime is already confined to another folder.");
  hooked = folder;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL?.startsWith("file:") ? fileURLToPath(context.parentURL) : null;
      const fromRuntime = parent !== null && inside(parent, folder);
      if (fromRuntime && (specifier === "sharp" || specifier.startsWith("sharp/"))) return { url: SHARP_STUB_URL, format: "module", shortCircuit: true };
      const result = nextResolve(specifier, context);
      if (!fromRuntime || result.url.startsWith("node:") || result.url.startsWith("data:")) return result;
      const target = result.url.startsWith("file:") ? fileURLToPath(result.url) : null;
      if (target === null || !inside(target, folder)) {
        throw new RuntimeMissingError(`The embedding runtime asked for ${specifier}, which is not inside its downloaded folder; nothing is loaded from elsewhere.`);
      }
      return result;
    },
  });
}

interface TransformersModule {
  env: Record<string, unknown>;
  AutoTokenizer: { from_pretrained(id: string, options?: Record<string, unknown>): Promise<(texts: string[], options: Record<string, unknown>) => unknown> };
  AutoModel: { from_pretrained(id: string, options: Record<string, unknown>): Promise<(inputs: unknown) => Promise<{ sentence_embedding: { tolist(): number[][] } }>> };
}

export interface LoadRuntimeOptions {
  /** The runtime component's folder (`components/runtime/<version>/<platform>-<arch>`). */
  runtimeFolder: string;
  /** The model component's folder (`components/model/<revision>/<platform>-<arch>`). */
  modelFolder: string;
  threads?: number;
}

/** The real backend: transformers.js and ONNX Runtime from the runtime
 * component, EmbeddingGemma q4 from the model component. */
export async function loadRuntime(options: LoadRuntimeOptions): Promise<EmbedderBackend> {
  const runtimeFolder = readyFolder(options.runtimeFolder, "embedding runtime");
  const modelFolder = readyFolder(options.modelFolder, "embedding model");
  for (const name of RUNTIME_PACKAGES) packageEntry(runtimeFolder, name);
  confineRuntime(runtimeFolder);
  const transformers = await import(pathToFileURL(packageEntry(runtimeFolder, TRANSFORMERS_PACKAGE)).href) as TransformersModule;
  const { env } = transformers;
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.useBrowserCache = false;
  env.localModelPath = `${dirname(modelFolder)}${sep}`;
  // transformers.js looks the model up as <localModelPath>/<id>/.
  const modelId = basename(modelFolder);
  const tokenizer = await transformers.AutoTokenizer.from_pretrained(modelId, { local_files_only: true });
  const model = await transformers.AutoModel.from_pretrained(modelId, { dtype: MODEL_DTYPE, local_files_only: true, session_options: sessionOptions(options.threads) });
  const version = existsSync(join(modelFolder, READY_MARKER)) ? (JSON.parse(readFileSync(join(modelFolder, READY_MARKER), "utf8")) as { version?: string }).version : undefined;
  return {
    modelId: `embeddinggemma-300m-${MODEL_DTYPE}@${version ?? "unknown"}`,
    async embed(texts, mode) {
      const inputs = tokenizer(texts.map((text) => `${PREFIXES[mode]}${text}`), { padding: true, truncation: true, max_length: MAX_INPUT_TOKENS });
      const { sentence_embedding: embedding } = await model(inputs);
      return embedding.tolist().map((row) => truncateAndNormalise(row));
    },
  };
}
