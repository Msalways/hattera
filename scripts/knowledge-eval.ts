// K-08: the enrichment-recall eval (server/knowledge/eval/run.ts).
//
// Replay (no model; what CI and anyone may run):
//   pnpm eval:knowledge
//   pnpm eval:knowledge --fixture <path>
// replays server/knowledge/eval/enrichment.fixture.json, or the file given,
// and prints the report.
//
// Record (the one real model run; needs the owner's go, knowledge-slices
// section 5): sends only the 164 synthetic statements, in about ten
// extraction calls, to one OpenAI-compatible endpoint the owner names (the
// cheapest capable entry of their pool, a local model if they added one),
// then saves the fixture and the report:
//   KNOWLEDGE_EVAL_OWNER_GO=1 pnpm eval:knowledge --record --url <base url> --model <model id as the provider lists it> \
//     [--key-env <env var holding the key>] [--out server/knowledge/eval/enrichment.fixture.json] [--report rnd/knowledge-eval-1.md]
// Without KNOWLEDGE_EVAL_OWNER_GO=1 it refuses and sends nothing.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { EXTRACTOR_VERSION } from "../server/knowledge/jobs.ts";
import { fixtureOf, formatReport, replayModel, runEval, type EvalFixture, type EvalModel } from "../server/knowledge/eval/run.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_FIXTURE = join(ROOT, "server", "knowledge", "eval", "enrichment.fixture.json");

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

/** One OpenAI-compatible endpoint, through Hattera's own chat driver, so the
 * call is the one-shot K-04 makes (the model named, no tools). */
async function endpointModel(url: string, model: string, keyEnv: string | undefined): Promise<EvalModel> {
  const { OpenAICompatDriver } = await import("../server/drivers/openai-compat.ts");
  const instance = await OpenAICompatDriver.create({
    instanceId: "knowledge-eval", displayName: "Knowledge eval", enabled: true,
    environment: keyEnv ? { [keyEnv]: process.env[keyEnv] ?? "" } : {},
    config: OpenAICompatDriver.decodeConfig({ url, provider: "", listModels: false, ownerModels: [{ id: model }],
      ...(keyEnv ? { apiKeyEnv: keyEnv, auth: { scheme: "bearer" } } : { auth: { scheme: "none" } }) }),
  });
  if (!instance.generateText) throw new Error("the endpoint's driver has no one-shot call");
  return async (prompt) => {
    let usage: { input?: number; output?: number } | undefined;
    const text = await instance.generateText!(prompt, { model, onUsage: (reported) => { usage = { input: reported.input, output: reported.output }; } });
    return { text, ...(usage ? { usage } : {}) };
  };
}

async function main(): Promise<void> {
  const dataDir = mkdtempSync(join(tmpdir(), "hattera-knowledge-eval-"));
  try {
    if (process.argv.includes("--record")) {
      if (process.env.KNOWLEDGE_EVAL_OWNER_GO !== "1") {
        throw new Error("Recording calls a real model: it needs the owner's go. Set KNOWLEDGE_EVAL_OWNER_GO=1 once the owner has said yes.");
      }
      const url = arg("url"), model = arg("model");
      if (!url || !model) throw new Error("Give --url <base url> and --model <model id as the provider lists it>.");
      const run = await runEval({ dataDir, model: await endpointModel(url, model, arg("key-env")) });
      const meta = { modelId: model, source: new URL(url).host, recordedAt: new Date().toISOString(), extractorVersion: EXTRACTOR_VERSION };
      const out = arg("out") ?? DEFAULT_FIXTURE;
      writeFileSync(out, `${JSON.stringify(fixtureOf(run, meta), null, 2)}\n`);
      const report = formatReport(run.report, meta);
      const reportPath = arg("report");
      if (reportPath) writeFileSync(reportPath, report);
      process.stdout.write(`${report}\nFixture saved to ${out}.\n`);
      return;
    }
    const path = arg("fixture") ?? DEFAULT_FIXTURE;
    if (!existsSync(path)) {
      throw new Error(`No recording at ${path} yet. The real run needs the owner's go: KNOWLEDGE_EVAL_OWNER_GO=1 pnpm eval:knowledge --record --url <base url> --model <id>.`);
    }
    const fixture = JSON.parse(readFileSync(path, "utf8")) as EvalFixture;
    const run = await runEval({ dataDir, model: replayModel(fixture), batchSize: fixture.batchSize });
    process.stdout.write(formatReport(run.report, fixture));
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
