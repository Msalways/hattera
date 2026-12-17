// K-18: the real loader, against a fake runtime folder (fake
// `@huggingface/transformers` and `onnxruntime-*` packages written by the
// test) in a child process, because the resolution hooks it installs are
// process-wide. Shows that the runtime and the model come only from their
// downloaded folders, that a package missing there is refused even when a
// node_modules folder above holds it, that `sharp` is the stub, and that the
// model is opened with remote models off and the CPU arena off. The real
// transformers.js and ONNX Runtime are not installed anywhere (D1).
import { fork } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

import { READY_MARKER } from "../components/manifest.ts";
import { embedderEnv } from "./client.ts";
import { packageEntry, PREFIXES, sessionOptions, SHARP_STUB_URL } from "./load-runtime.ts";
import { RuntimeMissingError } from "./protocol.ts";

const LOADER = pathToFileURL(fileURLToPath(new URL("./load-runtime.ts", import.meta.url))).href;

function write(file: string, text: string) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

const FAKE_TRANSFORMERS = `
import sharp from "sharp";
import * as ort from "onnxruntime-node";
import * as extra from "EXTRA";
export const env = {};
const record = globalThis.__record = { env, ort: ort.name, extra: extra.name ?? null };
try { sharp(); record.sharp = "real"; } catch (error) { record.sharp = error.message; }
export const AutoTokenizer = { from_pretrained: async (id, options) => { record.tokenizer = { id, options }; return (texts, options) => { record.tokenize = { texts, options }; return { texts }; }; } };
export const AutoModel = { from_pretrained: async (id, options) => { record.model = { id, options }; return async (inputs) => ({ sentence_embedding: { tolist: () => inputs.texts.map((_, row) => Array.from({ length: 768 }, (_, index) => (index === row ? 3 : 0))) } }); } };
`;

/** A data folder with a decoy node_modules above the runtime component. */
function layout(options: { onnxInside?: boolean; extra?: string; ready?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omb-runtime-")));
  // Decoys: what plain Node resolution would find by walking up.
  for (const name of ["onnxruntime-node", "@huggingface/jinja", "sharp"]) {
    write(join(root, "node_modules", name, "package.json"), JSON.stringify({ name, main: "index.mjs" }));
    write(join(root, "node_modules", name, "index.mjs"), `export const name = "decoy"; export default function () { return "decoy"; }`);
  }
  const runtime = join(root, "components", "runtime", "1.0.0", "fixtureos-fx64");
  const model = join(root, "components", "model", "rev1", "fixtureos-fx64");
  const pkg = (name: string, body: string, manifest: Record<string, unknown>) => {
    write(join(runtime, "node_modules", name, "package.json"), JSON.stringify({ name, ...manifest }));
    write(join(runtime, "node_modules", name, "dist", "index.mjs"), body);
  };
  pkg("@huggingface/transformers", FAKE_TRANSFORMERS.replace("EXTRA", options.extra ?? "onnxruntime-common"), { exports: { ".": { node: { import: "./dist/index.mjs" }, default: "./nope.cjs" } } });
  if (options.onnxInside !== false) pkg("onnxruntime-node", `export const name = "inside";`, { main: "dist/index.mjs" });
  pkg("onnxruntime-common", `export const name = "common inside";`, { main: "dist/index.mjs" });
  write(join(model, "onnx", "model_q4.onnx"), "weights");
  if (options.ready !== false) {
    write(join(runtime, READY_MARKER), "{}\n");
    write(join(model, READY_MARKER), JSON.stringify({ kind: "model", version: "rev1" }));
  }
  return { root, runtime, model };
}

/** Runs loadRuntime in a fresh child and returns what it saw. */
function probe(runtimeFolder: string, modelFolder: string, env: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), "omb-runtime-probe-"));
  const file = join(dir, "probe.mjs");
  writeFileSync(file, `
    import { loadRuntime } from ${JSON.stringify(LOADER)};
    try {
      const backend = await loadRuntime(${JSON.stringify({ runtimeFolder, modelFolder, threads: 8 })});
      const vectors = await backend.embed(["first", "second"], "query");
      process.send({ ok: true, modelId: backend.modelId, dims: vectors.map((v) => v.length), first: Array.from(vectors[0].slice(0, 2)), record: JSON.parse(JSON.stringify(globalThis.__record)) });
    } catch (error) {
      process.send({ ok: false, name: error.name, message: error.message });
    }
  `);
  return new Promise((resolve, reject) => {
    const child = fork(file, [], { execArgv: ["--experimental-strip-types", "--no-warnings"], env: embedderEnv(env), stdio: ["ignore", "inherit", "inherit", "ipc"] });
    child.once("message", (message) => { resolve(message as Record<string, unknown>); child.kill(); });
    child.once("exit", (code) => reject(new Error(`probe exited ${code} without an answer`)));
  });
}

describe("session options", () => {
  it("always turn the CPU arena off and keep 2 to 4 threads", () => {
    for (const threads of [undefined, 0, 1, 2, 3, 4, 16, Number.NaN]) {
      const options = sessionOptions(threads);
      expect(options.enableCpuMemArena).toBe(false);
      expect(options.intraOpNumThreads).toBeGreaterThanOrEqual(2);
      expect(options.intraOpNumThreads).toBeLessThanOrEqual(4);
    }
    expect(sessionOptions(3).intraOpNumThreads).toBe(3);
  });
});

describe("package entries", () => {
  it("are read from the package inside the runtime folder, never above it", () => {
    const { runtime } = layout();
    expect(packageEntry(runtime, "@huggingface/transformers")).toBe(join(runtime, "node_modules", "@huggingface", "transformers", "dist", "index.mjs"));
    expect(() => packageEntry(runtime, "@huggingface/jinja")).toThrow(RuntimeMissingError);
    write(join(runtime, "node_modules", "escape", "package.json"), JSON.stringify({ main: `..${sep}..${sep}..${sep}outside.mjs` }));
    expect(() => packageEntry(runtime, "escape")).toThrow(/no usable entry/);
  });
});

describe("loadRuntime in the embedder child", () => {
  it("loads transformers.js and ONNX Runtime from the runtime folder only, with sharp stubbed", async () => {
    const { runtime, model } = layout();
    const answer = await probe(runtime, model, { NODE_PATH: join(dirname(runtime), "..", "..", "..", "node_modules") });
    expect(answer, String(answer.message)).toMatchObject({ ok: true, modelId: "embeddinggemma-300m-q4@rev1", dims: [256, 256] });
    const record = answer.record as Record<string, any>;
    expect(record.ort).toBe("inside");
    expect(record.extra).toBe("common inside");
    expect(record.sharp).toMatch(/Images are not supported/);
    // Remote models off, the downloaded model folder, q4, the arena off.
    expect(record.env).toMatchObject({ allowRemoteModels: false, allowLocalModels: true, localModelPath: `${dirname(model)}${sep}` });
    expect(record.model).toEqual({ id: "fixtureos-fx64", options: { dtype: "q4", local_files_only: true, session_options: { enableCpuMemArena: false, intraOpNumThreads: 4, interOpNumThreads: 1 } } });
    expect(record.tokenizer).toEqual({ id: "fixtureos-fx64", options: { local_files_only: true } });
    expect(record.tokenize).toEqual({ texts: [`${PREFIXES.query}first`, `${PREFIXES.query}second`], options: { padding: true, truncation: true, max_length: 512 } });
    // 768 dimensions cut to 256 and normalised again.
    expect(answer.first).toEqual([1, 0]);
  });

  it("refuses a package the runtime folder lacks, though a node_modules above holds it", async () => {
    const { runtime, model } = layout({ extra: "@huggingface/jinja" });
    const answer = await probe(runtime, model);
    expect(answer).toMatchObject({ ok: false, name: "RuntimeMissingError" });
    expect(answer.message).toMatch(/@huggingface\/jinja, which is not inside its downloaded folder/);
  });

  it("says the runtime is not installed when a package or the ready marker is missing", async () => {
    const missingOnnx = layout({ onnxInside: false });
    expect(await probe(missingOnnx.runtime, missingOnnx.model)).toMatchObject({ ok: false, name: "RuntimeMissingError", message: "The embedding runtime has no onnxruntime-node." });
    const notReady = layout({ ready: false });
    expect(await probe(notReady.runtime, notReady.model)).toMatchObject({ ok: false, name: "RuntimeMissingError", message: "The embedding runtime is not installed." });
    expect(await probe("", "")).toMatchObject({ ok: false, message: "The embedding runtime is not installed." });
  });

  it("stubs sharp with a module that only throws", async () => {
    const stub = await import(SHARP_STUB_URL) as { default: () => unknown };
    expect(() => stub.default()).toThrow(/Images are not supported/);
  });
});

describe("the embedder child entry", () => {
  it("is its own bundle entry and spawned path, and no server file imports the runtime by package name", async () => {
    const { readFileSync, readdirSync, statSync } = await import("node:fs");
    const { relative } = await import("node:path");
    const { SPAWNED_PROXIES } = await import("../../proxy-paths.ts");
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    expect(SPAWNED_PROXIES.embedder).toBe(fileURLToPath(new URL("./process.ts", import.meta.url)));
    const script = readFileSync(join(root, "scripts", "bundle-server.mjs"), "utf8");
    expect(script.match(/const ENTRY_POINTS = \[([\s\S]*?)\];/)?.[1]).toMatch(/["']knowledge\/embedder\/process\.ts["']/);
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name.startsWith(".")) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(?:ts|tsx|mts|mjs|js|cjs)$/.test(name) && !/\.test\.[a-z]+$/.test(name)) files.push(path);
      }
    };
    for (const dir of ["server", "shared", "src", "electron", "scripts"]) walk(join(root, dir));
    const runtimeImport = /(?:from\s+|import\(\s*|require\(\s*)["'](?:@huggingface\/transformers|onnxruntime-(?:node|common|web)|sharp)["']/;
    expect(files.filter((file) => runtimeImport.test(readFileSync(file, "utf8"))).map((file) => relative(root, file))).toEqual([]);
  });
});
