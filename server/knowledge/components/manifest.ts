// K-17: what the vector search add-on downloads, pinned (rnd/finish-plan.md
// section 1.6, owner decisions of 2026-12-16). Nothing embedding-related is
// bundled with Hattera. When the owner turns embeddings on, Hattera shows the
// total size and every licence, gets acceptance, then downloads three
// components on demand:
//   - sqlite-vec: the `vec0` loadable for this platform and arch;
//   - runtime: the onnxruntime-node native binary for this platform and arch
//     plus the JavaScript the embedder process loads;
//   - model: the EmbeddingGemma q4 model files.
//
// A component is a list of entries, each a single file or an npm tarball.
// Every entry names its exact URL, its size and its hash; an npm tarball is
// verified whole by its registry integrity (sha512) and only the paths listed
// for it are extracted, never its install scripts. The downloader refuses any
// entry whose hash is empty, so this manifest, which ships with versions and
// hosts but no hashes, cannot be turned on until the owner pins it (D1).
// Tests inject their own manifests.

import { EMBEDDING_COMPONENT_KINDS, type EmbeddingComponentKind } from "../../../shared/knowledge.ts";

export const COMPONENT_KINDS = EMBEDDING_COMPONENT_KINDS;

/** The file a component folder gets once all of it is in place. */
export const READY_MARKER = "ready";
export type ComponentKind = EmbeddingComponentKind;

export interface ComponentLicence {
  /** Stable id, recorded with the version shown when the owner accepts. */
  id: string;
  name: string;
  /** The terms, as an SPDX expression or the terms' own name. */
  terms: string;
  /** The version of the terms shown: for an SPDX licence the expression
   * itself, for terms that change (Gemma's) the revision reviewed at
   * pinning. Empty means not pinned. */
  version: string;
  url: string;
  /** A notice the terms require to be passed on with the files; written
   * next to them as NOTICE. */
  notice?: string;
}

export type ComponentHash = { algorithm: "sha256" | "git-blob-sha1"; value: string };

/** One file fetched as it is. */
export interface FileEntry {
  type: "file";
  url: string;
  /** Where it goes in the component's folder. */
  path: string;
  size: number;
  /** sha256 of the bytes, or for a small non-LFS file in a git-backed model
   * repository the git blob sha1 (`sha1("blob <size>\0" + bytes)`). */
  hash: ComponentHash;
  /** A native library the runtime loads (runtime components only). */
  nativeLibrary?: boolean;
}

/** One path taken out of a verified npm tarball. */
export interface ExtractedFile {
  /** The path inside the tarball, such as `package/vec0.dylib`. */
  from: string;
  /** Where it goes in the component's folder. */
  to: string;
  nativeLibrary?: boolean;
  /** Optional second check of the extracted file. */
  sha256?: string;
}

/** An npm package tarball, verified as a whole, then only `extract` taken. */
export interface NpmTarballEntry {
  type: "npm-tarball";
  /** `name@version`, for the owner and the ledger. */
  package: string;
  url: string;
  size: number;
  /** The registry's `dist.integrity`: `sha512-<base64>`. */
  integrity: string;
  extract: ExtractedFile[];
}

export type ComponentEntry = FileEntry | NpmTarballEntry;

export interface ComponentSpec {
  kind: ComponentKind;
  title: string;
  /** The exact version, or for the model the repository revision (a commit). */
  version: string;
  /** The only origins a request or a redirect may reach. */
  origins: string[];
  licences: ComponentLicence[];
  /** Entries for every platform. */
  entries: ComponentEntry[];
  /** Entries per `<platform>-<arch>`; when present, a platform not listed has
   * no build of this component. */
  platforms?: Record<string, ComponentEntry[]>;
}

export type ComponentManifest = Record<ComponentKind, ComponentSpec>;

const NATIVE_LIBRARY = /\.(?:dylib|so|dll)(?:\.\d+)*$/u;

/** Whether a destination path may hold this kind's files. Every path is in
 * the manifest anyway; this is the second gate, per kind. */
export function allowedComponentPath(kind: ComponentKind, path: string, nativeLibrary = false): boolean {
  if (!safeRelativePath(path)) return false;
  switch (kind) {
    case "sqlite-vec": return NATIVE_LIBRARY.test(path);
    case "runtime": return /\.(?:node|js|mjs|cjs|json)$/u.test(path) || (nativeLibrary && NATIVE_LIBRARY.test(path));
    case "model": return /\.(?:onnx|onnx_data|json)$/u.test(path);
  }
}

/** A relative path of plain segments: no root, no `..`, no odd characters. */
export function safeRelativePath(path: string): boolean {
  const segments = path.split("/");
  return segments.length > 0 && segments.every((segment) => /^[A-Za-z0-9@_+-][A-Za-z0-9@._+-]*$/u.test(segment) && segment !== "." && segment !== "..");
}

export const platformKey = (platform: string, arch: string): string => `${platform}-${arch}`;

/** The entries this platform downloads, or null when it has no build. */
export function entriesFor(spec: ComponentSpec, platform: string, arch: string): ComponentEntry[] | null {
  if (!spec.platforms) return spec.entries;
  const own = spec.platforms[platformKey(platform, arch)];
  return own ? [...spec.entries, ...own] : null;
}

/** Why this component cannot be downloaded yet (empty when it can): every
 * version, size, hash and licence version must be pinned. */
export function unpinnedReasons(spec: ComponentSpec, entries: readonly ComponentEntry[]): string[] {
  const reasons: string[] = [];
  if (!spec.version) reasons.push(`${spec.kind}: no pinned version`);
  for (const licence of spec.licences) if (!licence.version) reasons.push(`${spec.kind}: ${licence.name} has no pinned version`);
  if (!entries.length) reasons.push(`${spec.kind}: no files listed`);
  for (const entry of entries) {
    const name = entry.type === "file" ? entry.path : entry.package;
    if (!(entry.size > 0)) reasons.push(`${spec.kind}: ${name} has no pinned size`);
    if (entry.type === "file" && !entry.hash.value) reasons.push(`${spec.kind}: ${name} has no pinned hash`);
    if (entry.type === "npm-tarball") {
      if (!entry.integrity) reasons.push(`${spec.kind}: ${name} has no pinned integrity`);
      if (!entry.extract.length) reasons.push(`${spec.kind}: ${name} lists no files to extract`);
    }
  }
  return reasons;
}

/** Bytes fetched for these entries (tarballs whole). */
export const downloadBytes = (entries: readonly ComponentEntry[]): number => entries.reduce((sum, entry) => sum + entry.size, 0);

// ── The shipped manifest ──
// Versions and hosts from the plan; sizes and hashes empty until D1. The
// per-platform sqlite-vec packages hold `vec0` at their root. The runtime's
// file lists and the model's exact file set are read from the registry and
// repository metadata at pinning, with no payload download (section 1.6.1),
// including whether onnxruntime-node 1.30.0 carries its binaries in the
// tarball or fetches them in an install script (then they need entries of
// their own). The model's redirect hosts are confirmed at the same time.

const NPM = "https://registry.npmjs.org";
const unpinned: ComponentHash = { algorithm: "sha256", value: "" };

const SQLITE_VEC_VERSION = "0.1.9";
const sqliteVecPackage = (platform: string, file: string): ComponentEntry[] => [{
  type: "npm-tarball",
  package: `sqlite-vec-${platform}@${SQLITE_VEC_VERSION}`,
  url: `${NPM}/sqlite-vec-${platform}/-/sqlite-vec-${platform}-${SQLITE_VEC_VERSION}.tgz`,
  size: 0,
  integrity: "",
  extract: [{ from: `package/${file}`, to: file }],
}];

const ONNXRUNTIME_VERSION = "1.30.0";
const TRANSFORMERS_VERSION = "4.3.2";
const npmTarball = (name: string, version: string): NpmTarballEntry => {
  const base = name.includes("/") ? name.split("/")[1]! : name;
  return { type: "npm-tarball", package: `${name}@${version}`, url: `${NPM}/${name}/-/${base}-${version}.tgz`, size: 0, integrity: "", extract: [] };
};

const MODEL_REPOSITORY = "onnx-community/embeddinggemma-300m-ONNX";
/** The pinned commit of the model repository; empty until D1. */
const MODEL_REVISION = "";
const modelFile = (path: string): FileEntry => ({
  type: "file", url: `https://huggingface.co/${MODEL_REPOSITORY}/resolve/${MODEL_REVISION}/${path}`, path, size: 0, hash: unpinned,
});

export const GEMMA_NOTICE = "Gemma is provided under and subject to the Gemma Terms of Use found at ai.google.dev/gemma/terms";

export const SHIPPED_COMPONENT_MANIFEST: ComponentManifest = {
  "sqlite-vec": {
    kind: "sqlite-vec",
    title: "sqlite-vec vector index",
    version: SQLITE_VEC_VERSION,
    origins: [NPM],
    licences: [{ id: "sqlite-vec", name: "sqlite-vec", terms: "MIT OR Apache-2.0", version: "MIT OR Apache-2.0", url: "https://github.com/asg017/sqlite-vec" }],
    entries: [],
    platforms: {
      "darwin-arm64": sqliteVecPackage("darwin-arm64", "vec0.dylib"),
      "darwin-x64": sqliteVecPackage("darwin-x64", "vec0.dylib"),
      "linux-x64": sqliteVecPackage("linux-x64", "vec0.so"),
      "linux-arm64": sqliteVecPackage("linux-arm64", "vec0.so"),
      "win32-x64": sqliteVecPackage("windows-x64", "vec0.dll"),
    },
  },
  runtime: {
    kind: "runtime",
    title: "Embedding runtime",
    version: `${ONNXRUNTIME_VERSION}+${TRANSFORMERS_VERSION}`,
    origins: [NPM],
    licences: [
      { id: "onnxruntime", name: "ONNX Runtime", terms: "MIT", version: "MIT", url: "https://github.com/microsoft/onnxruntime" },
      { id: "transformers.js", name: "Transformers.js", terms: "Apache-2.0", version: "Apache-2.0", url: "https://github.com/huggingface/transformers.js" },
    ],
    entries: [
      npmTarball("onnxruntime-node", ONNXRUNTIME_VERSION),
      npmTarball("onnxruntime-common", ONNXRUNTIME_VERSION),
      npmTarball("@huggingface/transformers", TRANSFORMERS_VERSION),
    ],
  },
  model: {
    kind: "model",
    title: "EmbeddingGemma 300M (q4)",
    version: MODEL_REVISION,
    origins: ["https://huggingface.co", "https://cdn-lfs.hf.co", "https://cas-bridge.xethub.hf.co"],
    licences: [{ id: "gemma", name: "Gemma Terms of Use", terms: "Gemma Terms of Use and the Gemma Prohibited Use Policy", version: "", url: "https://ai.google.dev/gemma/terms", notice: GEMMA_NOTICE }],
    entries: [
      modelFile("onnx/model_q4.onnx"),
      modelFile("onnx/model_q4.onnx_data"),
      modelFile("config.json"),
      modelFile("tokenizer.json"),
      modelFile("tokenizer_config.json"),
    ],
  },
};
