// Invariant 16: nothing about models is hardcoded. Selection, routing, role
// and default code must not decide by an engine, vendor or model name.
//
//   node scripts/check-model-literals.mjs
//
// Inside the guarded code below it fails on any string literal, or property
// key or property access name, that is
//   - a driver kind, read from the driver registry (server/drivers/builtIn.ts),
//   - a vendor, read from the bundled model catalog's provider ids, or
//   - shaped like a model id (MODEL_ID below).
// Comments are never code, so they are never read. Test files are never
// guarded. Inside a guarded folder, test helper folders and drivers' own
// folders are skipped: a driver names itself. A file listed by its own path
// is guarded wherever it lives, a drivers folder included.
//
// Known sites would wait in scripts/model-literal-exceptions.json, each with
// the slice that removes it (P1-10 emptied it). A listed literal that no
// longer appears fails the check too, so that list can only shrink.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { SNAPSHOT_PATH } from "./build-model-catalog.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const EXCEPTIONS_PATH = join(root, "scripts", "model-literal-exceptions.json");

/** What is guarded. A path ending in "/" is a folder (all of it, and it may
 * not exist yet); any other path is a file that must exist. `symbols` narrows
 * a file to the named declarations, each of which must exist, so a rename
 * cannot quietly drop the guard. */
export const GUARDS = [
  { name: "routing modules", paths: ["server/routing/"] },
  { name: "default engine for new bots", paths: ["server/default-model-selection.ts"] },
  { name: "hosted provider order", paths: ["server/hosted-models.ts"], symbols: ["providerOrder", "select"] },
  { name: "Company switch target", paths: ["src/lib/company-models.ts"], symbols: ["planCompanySwitch"] },
  { name: "CLI setup order", paths: ["server/cli-setup.ts"], symbols: ["setupOffers"] },
  // P1-11 seeds the roles in their migration, outside server/routing/.
  { name: "role seed data", paths: ["server/hdb/migrations/0006_roles.ts"] },
  // A6: the general role a bot with no role routes as, and the per-thread selections.
  { name: "general role and thread selections", paths: ["server/hdb/migrations/0013_thread_selections.ts"] },
  // P1-20: every engine, vendor and model name on these pages comes from the APIs.
  { name: "routing settings UI", paths: ["src/components/ModelRoutingSettings.tsx", "src/components/ModelPoolSettings.tsx", "src/components/RoutingRolesSettings.tsx", "src/components/RoutingRunsSettings.tsx", "server/routes/routing-runs.ts"] },
  // P1-25: the routing report's route and section name nothing either.
  { name: "routing report", paths: ["src/components/RoutingReportSettings.tsx", "server/routes/routing-report.ts"] },
  // Phase 1b: room thread records, their owner route, migration and UI.
  { name: "task threads", paths: ["server/routes/routing-room-threads.ts", "server/hdb/migrations/0009_room_threads.ts", "src/components/TaskCardPanel.tsx"] },
  // A4: the lead's room thread tools sit with the drivers but are no driver's own code.
  { name: "lead's room thread tools", paths: ["server/drivers/room-thread-tools.ts"] },
];

/** Model ids by shape, so an id newer than the bundled catalog is still
 * caught. A family name counts only with a version-like part after a hyphen
 * ("claude-opus-4-5", "gpt-5", "gemini-3-pro"): the bare word also names a
 * product or CLI in prose ("Claude Code"). OpenAI's o-series ids ("o3",
 * "o4-mini") and Claude Code's tier aliases ("opus", "sonnet", "haiku") are
 * model ids on their own. */
export const MODEL_ID = /(?<![a-z0-9])(?:(?:claude|gpt|gemini|gemma|grok|llama|mistral|mixtral|codestral|devstral|magistral|ministral|deepseek|qwen|kimi|glm|minimax|phi)-[a-z0-9]|(?:llama|qwen|qwq)\d|o[1-9](?:-[a-z]+)?(?![a-z0-9.])|(?:opus|sonnet|haiku)(?![a-z]))/i;

const TEST_FILE = /\.(?:test|spec|e2e\.test|node-test)\.[cm]?[jt]sx?$/;
const UNGUARDED_FOLDERS = new Set(["drivers", "testing", "__tests__", "__fixtures__"]);
const SOURCE = /\.(?:[cm]?[jt]sx?|json)$/;

/** Driver kinds come from the registry itself; vendors from the catalog
 * snapshot the app ships (models.dev provider ids). Nothing is typed here. */
export async function loadVocabulary() {
  const { BUILT_IN_DRIVERS } = await import(pathToFileURL(join(root, "server", "drivers", "builtIn.ts")).href);
  const driverKinds = BUILT_IN_DRIVERS.map((driver) => driver.driverKind);
  if (!driverKinds.length || driverKinds.some((kind) => typeof kind !== "string" || !kind)) throw new Error("The driver registry gave no usable driver kinds.");
  const vendors = Object.keys(JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")).providers ?? {});
  if (!vendors.length) throw new Error(`The model catalog at ${relative(root, SNAPSHOT_PATH)} lists no providers.`);
  return { driverKinds, vendors, modelId: MODEL_ID };
}

/** Parse and validate the exception file's text. */
export function loadExceptions(text) {
  const { exceptions } = JSON.parse(text);
  if (!Array.isArray(exceptions)) throw new Error("model-literal-exceptions.json: `exceptions` must be a list.");
  return exceptions.map((entry, index) => {
    const at = `model-literal-exceptions.json entry ${index + 1}`;
    const { file, lines, literals, slice, why } = entry ?? {};
    if (typeof file !== "string" || !file) throw new Error(`${at}: needs a file.`);
    if (!Array.isArray(lines) || lines.length !== 2 || !lines.every(Number.isInteger) || lines[0] < 1 || lines[1] < lines[0]) {
      throw new Error(`${at}: lines must be [first, last] with first <= last.`);
    }
    if (!Array.isArray(literals) || !literals.length || !literals.every((literal) => typeof literal === "string" && literal)) {
      throw new Error(`${at}: needs the literals it allows.`);
    }
    if (typeof slice !== "string" || !/^P\d+-\d+$/.test(slice)) throw new Error(`${at}: needs the slice id that removes it.`);
    if (typeof why !== "string" || !why.trim()) throw new Error(`${at}: needs a reason.`);
    return { file, lines, literals, slice, why };
  });
}

/** `listed`: the guard names this file by its path, not by a folder. */
function unguarded(path, listed) {
  const parts = path.split("/");
  return TEST_FILE.test(path) || (!listed && parts.slice(0, -1).some((part) => UNGUARDED_FOLDERS.has(part)));
}

function walk(dir) {
  return readdirSync(dir).sort().flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : SOURCE.test(name) ? [path] : [];
  });
}

const PROPERTY_NAMED = new Set([
  ts.SyntaxKind.PropertyAccessExpression, ts.SyntaxKind.PropertyAssignment, ts.SyntaxKind.ShorthandPropertyAssignment,
  ts.SyntaxKind.PropertySignature, ts.SyntaxKind.PropertyDeclaration,
]);

/** The value of every string literal and property name in the code. A node
 * is { text, start, node }; comments are trivia, never nodes. */
function literalsOf(source) {
  const found = [];
  const visit = (node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      found.push({ text: node.text, start: node.getStart(source) });
    } else if (ts.isIdentifier(node) && node.parent && PROPERTY_NAMED.has(node.parent.kind) && node.parent.name === node) {
      found.push({ text: node.text, start: node.getStart(source) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const DECLARATION_NAMED = new Set([
  ts.SyntaxKind.VariableDeclaration, ts.SyntaxKind.FunctionDeclaration, ts.SyntaxKind.ClassDeclaration,
  ts.SyntaxKind.MethodDeclaration, ts.SyntaxKind.PropertyAssignment, ts.SyntaxKind.ShorthandPropertyAssignment,
  ts.SyntaxKind.PropertyDeclaration,
]);

/** Text ranges of every declaration named `name`. */
function declarationRanges(source, name) {
  const ranges = [];
  const visit = (node) => {
    if (DECLARATION_NAMED.has(node.kind) && node.name && ts.isIdentifier(node.name) && node.name.text === name) {
      ranges.push([node.getStart(source), node.getEnd()]);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return ranges;
}

function classify(text, vocabulary) {
  const lower = text.toLowerCase();
  if (vocabulary.driverKinds.some((kind) => kind.toLowerCase() === lower)) return "driver kind";
  if (vocabulary.vendors.some((vendor) => vendor.toLowerCase() === lower)) return "vendor";
  if (vocabulary.modelId.test(text)) return "model id";
  return undefined;
}

/** Scan `root` with the given guards, exceptions and vocabulary. */
export function checkModelLiterals({ root: base, guards, exceptions, vocabulary }) {
  const errors = [];
  const hits = [];
  const seen = new Set();
  for (const guard of guards) {
    for (const guarded of guard.paths) {
      const full = join(base, guarded);
      let files;
      if (guarded.endsWith("/")) files = existsSync(full) ? walk(full) : [];
      else if (existsSync(full)) files = [full];
      else {
        errors.push(`${guarded}: guarded file is missing (${guard.name}). Update GUARDS in scripts/check-model-literals.mjs if it moved.`);
        continue;
      }
      for (const path of files) {
        const file = relative(base, path).split(sep).join("/");
        if (unguarded(file, !guarded.endsWith("/"))) continue;
        const kind = file.endsWith(".json") ? ts.ScriptKind.JSON : file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
        const source = ts.createSourceFile(file, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, kind);
        let ranges;
        if (guard.symbols) {
          ranges = [];
          for (const symbol of guard.symbols) {
            const found = declarationRanges(source, symbol);
            if (!found.length) errors.push(`${file}: guarded declaration ${symbol} is missing (${guard.name}). Update GUARDS in scripts/check-model-literals.mjs if it was renamed.`);
            ranges.push(...found);
          }
        }
        for (const { text, start } of literalsOf(source)) {
          if (ranges && !ranges.some(([from, to]) => start >= from && start < to)) continue;
          const category = classify(text, vocabulary);
          if (!category) continue;
          const line = source.getLineAndCharacterOfPosition(start).line + 1;
          const key = `${file}:${start}`;
          if (seen.has(key)) continue;
          seen.add(key);
          hits.push({ file, line, literal: text, kind: category, guard: guard.name });
        }
      }
    }
  }
  const covers = (exception, hit) => exception.file === hit.file && hit.line >= exception.lines[0] && hit.line <= exception.lines[1] && exception.literals.includes(hit.literal);
  const violations = hits.filter((hit) => !exceptions.some((exception) => covers(exception, hit)));
  const stale = exceptions.flatMap((exception) => exception.literals
    .filter((literal) => !hits.some((hit) => covers({ ...exception, literals: [literal] }, hit)))
    .map((literal) => ({ file: exception.file, lines: exception.lines, literal, slice: exception.slice })));
  const messages = [
    ...errors,
    ...violations.map((v) => `${v.file}:${v.line}: ${JSON.stringify(v.literal)} is a ${v.kind} in ${v.guard}. Decide from the pool or the person's order instead (invariant 16).`),
    ...stale.map((s) => `Stale exception ${s.file}:${s.lines[0]}-${s.lines[1]} ${JSON.stringify(s.literal)} (${s.slice}): it no longer matches. Remove it from scripts/model-literal-exceptions.json.`),
  ];
  return { ok: messages.length === 0, violations, stale, hits, messages };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const exceptions = loadExceptions(readFileSync(EXCEPTIONS_PATH, "utf8"));
  const result = checkModelLiterals({ root, guards: GUARDS, exceptions, vocabulary: await loadVocabulary() });
  if (!result.ok) {
    for (const message of result.messages) console.error(message);
    process.exit(1);
  }
  console.log(`No engine, vendor or model literals in guarded code (${exceptions.length} listed exceptions remain).`);
}
