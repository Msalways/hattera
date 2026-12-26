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
//
// UI-09 adds the UI code guard: every file in src/ and the view code in
// shared/, so no view is written with an engine, vendor or model name. The
// UI's route contracts in shared/api/ are guarded with it: UI-02 moved the
// config shape there from src/state/store.tsx, and a contract must not start
// deciding by a name the view may not use. A view
// reads the name from data (the pool, the catalog, the engine's own fields)
// and shows "vendor unknown" when there is none. Sites that are not routing
// or view decisions (an engine's own sign-in screen, brand icons keyed by
// data, a word that only looks like a vendor id) are listed with a reason in
// scripts/ui-model-literal-allowlist.json, counted per file and literal: one
// more occurrence fails, and so does a count that no longer matches.
//
// Invariant 15 (thin desktop shell): UI features add no new Electron IPC
// handlers (ipcMain.handle / ipcMain.on in electron/). A UI feature is built
// in the web UI over the server's HTTP API, so it works the same in a browser,
// on the phone and in the desktop app.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { SNAPSHOT_PATH } from "./build-model-catalog.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const EXCEPTIONS_PATH = join(root, "scripts", "model-literal-exceptions.json");
export const UI_ALLOWLIST_PATH = join(root, "scripts", "ui-model-literal-allowlist.json");

/** What is guarded. A path ending in "/" is a folder (all of it, and it may
 * not exist yet); any other path is a file that must exist. `symbols` narrows
 * a file to the named declarations, each of which must exist, so a rename
 * cannot quietly drop the guard. `skip` leaves out folders under a guarded
 * one. `allowlisted` lets the UI allowlist count a hit; every other guard
 * is strict, and a file a strict guard names stays strict. */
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
  // P2-23: each role's writer class, seeded by role id.
  { name: "role writer class seed", paths: ["server/hdb/migrations/0029_role_writer_class.ts"] },
  // P2-16: the versioned role definitions, carried over by role id.
  { name: "role definitions seed", paths: ["server/hdb/migrations/0066_role_definitions.ts"] },
  // K-04: the knowledge role's seed, and the knowledge modules that route
  // their model calls through the router.
  { name: "knowledge role and knowledge modules", paths: ["server/hdb/migrations/0050_knowledge_role.ts", "server/knowledge/"] },
  // P1-20: every engine, vendor and model name on these pages comes from the APIs.
  { name: "routing settings UI", paths: ["src/components/ModelRoutingSettings.tsx", "src/components/ModelPoolSettings.tsx", "src/components/RoutingRolesSettings.tsx", "src/components/RoutingRunsSettings.tsx", "server/routes/routing-runs.ts"] },
  // P1-25: the routing report's route and section name nothing either.
  { name: "routing report", paths: ["src/components/RoutingReportSettings.tsx", "server/routes/routing-report.ts"] },
  // Phase 1b: room thread records, their owner route, migration and UI.
  { name: "task threads", paths: ["server/routes/routing-room-threads.ts", "server/hdb/migrations/0009_room_threads.ts", "src/components/TaskCardPanel.tsx"] },
  // A4: the lead's room thread tools sit with the drivers but are no driver's own code.
  { name: "lead's room thread tools", paths: ["server/drivers/room-thread-tools.ts"] },
  // UI-09: all UI code. Last, so the strict guards above keep their files.
  // Locale files and the given-name lists are copy a person reads, not code
  // that decides; the locale check (pnpm i18n:check) owns the copy.
  { name: "UI code", paths: ["src/", "shared/api/", "shared/place-view.ts", "shared/provider-icon.ts"], skip: ["src/locales/", "src/data/"], allowlisted: true },
];

/** Model ids by shape, so an id newer than the bundled catalog is still
 * caught. A family name counts only with a version-like part after a hyphen
 * ("claude-opus-4-5", "gpt-5", "gemini-3-pro"): the bare word also names a
 * product or CLI in prose ("Claude Code"). OpenAI's o-series ids ("o3",
 * "o4-mini") and Claude Code's tier aliases ("opus", "sonnet", "haiku") are
 * model ids on their own. */
export const MODEL_ID = /(?<![a-z0-9])(?:(?:claude|gpt|gemini|gemma|grok|llama|mistral|mixtral|codestral|devstral|magistral|ministral|deepseek|qwen|kimi|glm|minimax|phi)-[a-z0-9]|(?:llama|qwen|qwq)\d|o[1-9](?:-[a-z]+)?(?![a-z0-9.])|(?:opus|sonnet|haiku)(?![a-z]))/i;

/** Provider ids of the catalog that are ordinary words in this code. A
 * literal of one says nothing about a vendor, so it is not read as one. */
export const ORDINARY_WORDS = new Set(["phase"]);

const TEST_FILE = /\.(?:test|spec|e2e\.test|node-test)\.[cm]?[jt]sx?$/;
const UNGUARDED_FOLDERS = new Set(["drivers", "testing", "__tests__", "__fixtures__"]);
const SOURCE = /\.(?:[cm]?[jt]sx?|json)$/;

/** Driver kinds come from the registry itself; vendors from the catalog
 * snapshot the app ships (models.dev provider ids). Nothing is typed here. */
export async function loadVocabulary() {
  const { BUILT_IN_DRIVERS } = await import(pathToFileURL(join(root, "server", "drivers", "builtIn.ts")).href);
  const driverKinds = BUILT_IN_DRIVERS.map((driver) => driver.driverKind);
  if (!driverKinds.length || driverKinds.some((kind) => typeof kind !== "string" || !kind)) throw new Error("The driver registry gave no usable driver kinds.");
  const vendors = Object.keys(JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8")).providers ?? {}).filter((vendor) => !ORDINARY_WORDS.has(vendor));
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

/** Parse and validate the UI allowlist's text: { file, literals: { literal:
 * count }, why } per entry. A file may have several entries (one reason
 * each); their counts add up. */
export function loadUiAllowlist(text) {
  const { allowed } = JSON.parse(text);
  if (!Array.isArray(allowed)) throw new Error("ui-model-literal-allowlist.json: `allowed` must be a list.");
  return allowed.map((entry, index) => {
    const at = `ui-model-literal-allowlist.json entry ${index + 1}`;
    const { file, literals, why } = entry ?? {};
    if (typeof file !== "string" || !file) throw new Error(`${at}: needs a file.`);
    if (!literals || typeof literals !== "object" || Array.isArray(literals) || !Object.keys(literals).length
      || !Object.values(literals).every((count) => Number.isInteger(count) && count > 0)) {
      throw new Error(`${at}: literals must map each literal to how many times it may appear.`);
    }
    if (typeof why !== "string" || !why.trim()) throw new Error(`${at}: needs a reason.`);
    return { file, literals, why };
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
export function checkModelLiterals({ root: base, guards, exceptions, allowlist = [], vocabulary }) {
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
        if (guard.skip?.some((folder) => file.startsWith(folder))) continue;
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
          hits.push({ file, line, literal: text, kind: category, guard: guard.name, allowlisted: guard.allowlisted === true });
        }
      }
    }
  }
  const covers = (exception, hit) => exception.file === hit.file && hit.line >= exception.lines[0] && hit.line <= exception.lines[1] && exception.literals.includes(hit.literal);
  const unexcepted = hits.filter((hit) => !exceptions.some((exception) => covers(exception, hit)));
  const stale = exceptions.flatMap((exception) => exception.literals
    .filter((literal) => !hits.some((hit) => covers({ ...exception, literals: [literal] }, hit)))
    .map((literal) => ({ file: exception.file, lines: exception.lines, literal, slice: exception.slice })));
  // The UI allowlist counts occurrences per file and literal, so it survives
  // edits that move lines but not a new occurrence.
  const allowedCount = new Map();
  for (const entry of allowlist) {
    for (const [literal, count] of Object.entries(entry.literals)) {
      const key = `${entry.file}\0${literal}`;
      allowedCount.set(key, (allowedCount.get(key) ?? 0) + count);
    }
  }
  const foundCount = new Map();
  for (const hit of unexcepted) {
    if (!hit.allowlisted) continue;
    const key = `${hit.file}\0${hit.literal}`;
    foundCount.set(key, (foundCount.get(key) ?? 0) + 1);
  }
  const violations = unexcepted.filter((hit) => !hit.allowlisted
    || (foundCount.get(`${hit.file}\0${hit.literal}`) ?? 0) > (allowedCount.get(`${hit.file}\0${hit.literal}`) ?? 0));
  const staleAllowed = [...allowedCount].filter(([key, count]) => (foundCount.get(key) ?? 0) < count)
    .map(([key, allowed]) => {
      const [file, literal] = key.split("\0");
      return { file, literal, allowed, found: foundCount.get(key) ?? 0 };
    });
  const messages = [
    ...errors,
    ...violations.map((v) => v.allowlisted
      ? `${v.file}:${v.line}: ${JSON.stringify(v.literal)} is a ${v.kind} in ${v.guard}. Read the name from data (the pool, the catalog or the engine's own fields) and show "vendor unknown" when there is none (UI-09, invariant 16).`
      : `${v.file}:${v.line}: ${JSON.stringify(v.literal)} is a ${v.kind} in ${v.guard}. Decide from the pool or the person's order instead (invariant 16).`),
    ...stale.map((s) => `Stale exception ${s.file}:${s.lines[0]}-${s.lines[1]} ${JSON.stringify(s.literal)} (${s.slice}): it no longer matches. Remove it from scripts/model-literal-exceptions.json.`),
    ...staleAllowed.map((s) => `Stale allowance ${s.file} ${JSON.stringify(s.literal)}: ${s.allowed} allowed, ${s.found} found. Lower it in scripts/ui-model-literal-allowlist.json.`),
  ];
  return { ok: messages.length === 0, violations, stale, staleAllowed, hits, messages };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const exceptions = loadExceptions(readFileSync(EXCEPTIONS_PATH, "utf8"));
  const allowlist = loadUiAllowlist(readFileSync(UI_ALLOWLIST_PATH, "utf8"));
  const result = checkModelLiterals({ root, guards: GUARDS, exceptions, allowlist, vocabulary: await loadVocabulary() });
  if (!result.ok) {
    for (const message of result.messages) console.error(message);
    process.exit(1);
  }
  console.log(`No engine, vendor or model literals in guarded code (${exceptions.length} listed exceptions remain; ${allowlist.length} UI allowances with reasons).`);
}
