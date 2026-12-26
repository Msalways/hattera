import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { SNAPSHOT_PATH } from "./build-model-catalog.mjs";
import { EXCEPTIONS_PATH, GUARDS, ORDINARY_WORDS, UI_ALLOWLIST_PATH, checkModelLiterals, loadExceptions, loadUiAllowlist, loadVocabulary } from "./check-model-literals.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let vocabulary;
const fixtures = [];

beforeAll(async () => {
  vocabulary = await loadVocabulary(root);
});

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A throwaway tree: { "relative/path.ts": "source" }. */
function fixture(files) {
  const dir = mkdtempSync(join(tmpdir(), "model-literals-"));
  fixtures.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const routingGuard = [{ name: "routing modules", paths: ["server/routing/"] }];
const ranking = `export function pick(instances) {\n  return instances.find((instance) => instance.driverKind === "claudeAgent");\n}\n`;

describe("vocabulary", () => {
  it("leaves out only words that are a provider id in the shipped catalog", () => {
    const { providers } = JSON.parse(readFileSync(SNAPSHOT_PATH, "utf8"));
    for (const word of ORDINARY_WORDS) expect(providers[word], word).toBeDefined();
    expect(vocabulary.vendors).not.toEqual(expect.arrayContaining([...ORDINARY_WORDS]));
  });

  it("reads driver kinds from the driver registry and vendors from the model catalog", () => {
    expect(vocabulary.driverKinds).toEqual(expect.arrayContaining(["claudeAgent", "codex", "opencodeGo", "openai-compat"]));
    expect(vocabulary.vendors).toEqual(expect.arrayContaining(["anthropic", "openai", "openrouter", "google"]));
  });

  it("recognises model ids by shape, including ones newer than the catalog", () => {
    for (const id of ["claude-opus-4-5", "anthropic/claude-sonnet-4", "gpt-5.1-codex", "gemini-3-pro", "o3", "o4-mini", "opus", "sonnet", "haiku", "qwen3-coder", "deepseek-v4"]) {
      expect(vocabulary.modelId.test(id), id).toBe(true);
    }
    for (const text of ["corpus", "Claude Code", "ChatGPT / Codex", "pool order", "o3d", "command-line", "default"]) {
      expect(vocabulary.modelId.test(text), text).toBe(false);
    }
  });
});

describe("guarded files", () => {
  it("fails a driver kind literal in a guarded path with its file and line", () => {
    const dir = fixture({ "server/routing/pick.ts": ranking });
    const result = checkModelLiterals({ root: dir, guards: routingGuard, exceptions: [], vocabulary });
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([expect.objectContaining({ file: "server/routing/pick.ts", line: 2, literal: "claudeAgent", kind: "driver kind" })]);
    expect(result.messages.join("\n")).toContain("server/routing/pick.ts:2");
  });

  it("flags vendor names, model ids and vendor or driver keys used as ranking data", () => {
    const dir = fixture({
      "server/routing/order.ts": [
        `const rank = { claudeAgent: 0, codex: 1 };`,
        `export const vendor = "anthropic";`,
        `export const fallback = \`anthropic/\${"claude-sonnet-4-5"}\`;`,
        `export const first = (pool) => pool.byVendor.openai[0];`,
        `export type Tier = "haiku" | "sonnet";`,
      ].join("\n"),
    });
    const result = checkModelLiterals({ root: dir, guards: routingGuard, exceptions: [], vocabulary });
    expect(result.violations.map((v) => [v.line, v.literal, v.kind])).toEqual([
      [1, "claudeAgent", "driver kind"],
      [1, "codex", "driver kind"],
      [2, "anthropic", "vendor"],
      [3, "claude-sonnet-4-5", "model id"],
      [4, "openai", "vendor"],
      [5, "haiku", "model id"],
      [5, "sonnet", "model id"],
    ]);
  });

  it("passes the same text in a test file, a driver's own folder and a test helper folder", () => {
    const dir = fixture({
      "server/routing/pick.test.ts": ranking,
      "server/routing/pick.node-test.mjs": ranking,
      "server/routing/drivers/claude.ts": ranking,
      "server/routing/testing/fake-pool.ts": ranking,
      "server/drivers/claude.ts": ranking,
    });
    const guards = [...routingGuard, { name: "drivers", paths: ["server/drivers/"] }];
    expect(checkModelLiterals({ root: dir, guards, exceptions: [], vocabulary })).toMatchObject({ ok: true, violations: [] });
  });

  // A4: a file outside the guarded folders is guarded by listing its path,
  // even inside a drivers folder.
  it("guards a file listed by its own path inside a drivers folder", () => {
    const dir = fixture({ "server/drivers/room-thread-tools.ts": ranking, "server/drivers/claude.ts": ranking });
    const guards = [{ name: "lead's room thread tools", paths: ["server/drivers/room-thread-tools.ts"] }, { name: "drivers", paths: ["server/drivers/"] }];
    const result = checkModelLiterals({ root: dir, guards, exceptions: [], vocabulary });
    expect(result.violations).toEqual([expect.objectContaining({ file: "server/drivers/room-thread-tools.ts", line: 2, literal: "claudeAgent" })]);
  });

  it("passes engine, vendor and model names inside comments", () => {
    const dir = fixture({
      "server/routing/pick.ts": `// Never rank "claudeAgent" first.\n/* anthropic, gpt-5, opus */\n/** codex */\nexport const none = 1;\n`,
    });
    expect(checkModelLiterals({ root: dir, guards: routingGuard, exceptions: [], vocabulary })).toMatchObject({ ok: true, violations: [] });
  });

  it("passes neutral strings that only mention a product in prose", () => {
    const dir = fixture({ "server/routing/text.ts": `export const hint = "Sign in to Claude Code or ChatGPT / Codex first.";\n` });
    expect(checkModelLiterals({ root: dir, guards: routingGuard, exceptions: [], vocabulary }).ok).toBe(true);
  });

  it("treats an absent guarded directory as empty, but an absent guarded file or symbol as an error", () => {
    const dir = fixture({ "server/selection.ts": `export const other = 1;\n` });
    expect(checkModelLiterals({ root: dir, guards: routingGuard, exceptions: [], vocabulary }).ok).toBe(true);
    const missingFile = checkModelLiterals({ root: dir, guards: [{ name: "gone", paths: ["server/gone.ts"] }], exceptions: [], vocabulary });
    expect(missingFile.ok).toBe(false);
    expect(missingFile.messages.join("\n")).toContain("server/gone.ts");
    const missingSymbol = checkModelLiterals({ root: dir, guards: [{ name: "order", paths: ["server/selection.ts"], symbols: ["NATIVE"] }], exceptions: [], vocabulary });
    expect(missingSymbol.ok).toBe(false);
    expect(missingSymbol.messages.join("\n")).toContain("NATIVE");
  });

  it("guards only the named declarations when a guard lists symbols", () => {
    const dir = fixture({
      "server/setup.ts": `const NATIVE = [\n  { driver: "codex" },\n] as const;\nexport const wiring = { driver: "claudeAgent" };\nexport { NATIVE };\n`,
    });
    const result = checkModelLiterals({ root: dir, guards: [{ name: "setup order", paths: ["server/setup.ts"], symbols: ["NATIVE"] }], exceptions: [], vocabulary });
    expect(result.violations.map((v) => [v.line, v.literal])).toEqual([[2, "codex"]]);
  });
});

describe("exceptions", () => {
  const listed = { file: "server/routing/pick.ts", lines: [1, 3], literals: ["claudeAgent"], slice: "P1-10", why: "fixture" };

  it("lets a listed literal through only inside its line range", () => {
    const dir = fixture({ "server/routing/pick.ts": ranking });
    expect(checkModelLiterals({ root: dir, guards: routingGuard, exceptions: [listed], vocabulary })).toMatchObject({ ok: true, violations: [], stale: [] });
    const moved = checkModelLiterals({ root: dir, guards: routingGuard, exceptions: [{ ...listed, lines: [3, 3] }], vocabulary });
    expect(moved.ok).toBe(false);
    expect(moved.violations).toHaveLength(1);
  });

  it("fails a stale exception whose literal is gone, so the list can only shrink", () => {
    const dir = fixture({ "server/routing/pick.ts": `export const pick = (instances) => instances[0];\n` });
    const result = checkModelLiterals({ root: dir, guards: routingGuard, exceptions: [listed], vocabulary });
    expect(result.ok).toBe(false);
    expect(result.stale).toEqual([expect.objectContaining({ file: "server/routing/pick.ts", literal: "claudeAgent" })]);
    expect(result.messages.join("\n")).toMatch(/stale.*server\/routing\/pick\.ts:1-3.*claudeAgent/i);
  });

  it("rejects an exception without a slice id that removes it", () => {
    expect(() => loadExceptions(JSON.stringify({ exceptions: [{ ...listed, slice: "" }] }))).toThrow(/slice/);
    expect(() => loadExceptions(JSON.stringify({ exceptions: [{ ...listed, lines: [3, 1] }] }))).toThrow(/lines/);
  });
});

// UI-09: the UI code guard, as configured in GUARDS.
describe("UI code", () => {
  const uiGuard = GUARDS.find((guard) => guard.name === "UI code");
  const planted = `export const isClaude = (bot) => bot.engine === "claudeAgent";\n`;

  it("covers src/, the shared view code and the route contracts, after every strict guard", () => {
    expect(uiGuard).toEqual(expect.objectContaining({ allowlisted: true }));
    expect(uiGuard.paths).toEqual(expect.arrayContaining(["src/", "shared/api/", "shared/place-view.ts"]));
    expect(GUARDS.at(-1)).toBe(uiGuard);
  });

  it("fails a literal planted in src/, and tells the author to read the name from data", () => {
    const dir = fixture({ "src/components/Planted.tsx": planted, "shared/place-view.ts": "export const none = 1;\n", "shared/provider-icon.ts": "export const none = 1;\n" });
    const result = checkModelLiterals({ root: dir, guards: [uiGuard], exceptions: [], vocabulary });
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([expect.objectContaining({ file: "src/components/Planted.tsx", line: 1, literal: "claudeAgent", kind: "driver kind" })]);
    expect(result.messages.join("\n")).toMatch(/src\/components\/Planted\.tsx:1.*vendor unknown/);
  });

  it("fails a vendor name planted in shared view code", () => {
    const dir = fixture({ "shared/place-view.ts": `export const vendor = "anthropic";\n`, "shared/provider-icon.ts": "export const none = 1;\n" });
    const result = checkModelLiterals({ root: dir, guards: [uiGuard], exceptions: [], vocabulary });
    expect(result.violations).toEqual([expect.objectContaining({ file: "shared/place-view.ts", literal: "anthropic", kind: "vendor" })]);
  });

  it("leaves locale copy and name lists to their own checks", () => {
    const dir = fixture({
      "src/locales/en.json": `{ "engine.grok": "Grok" }\n`,
      "src/data/given-names/female.json": `["Meta"]\n`,
      "shared/place-view.ts": "export const none = 1;\n",
      "shared/provider-icon.ts": "export const none = 1;\n",
    });
    expect(checkModelLiterals({ root: dir, guards: [uiGuard], exceptions: [], vocabulary })).toMatchObject({ ok: true, violations: [] });
  });

  describe("allowlist", () => {
    const files = { "src/components/Planted.tsx": planted, "shared/place-view.ts": "export const none = 1;\n", "shared/provider-icon.ts": "export const none = 1;\n" };
    const entry = { file: "src/components/Planted.tsx", literals: { claudeAgent: 1 }, why: "fixture" };

    it("lets a listed literal through up to its count, wherever it moves in the file", () => {
      const dir = fixture({ ...files, "src/components/Planted.tsx": `\n\n${planted}` });
      expect(checkModelLiterals({ root: dir, guards: [uiGuard], exceptions: [], allowlist: [entry], vocabulary })).toMatchObject({ ok: true, violations: [], staleAllowed: [] });
    });

    it("fails one occurrence more than the count allows", () => {
      const dir = fixture({ ...files, "src/components/Planted.tsx": planted + `export const again = "claudeAgent";\n` });
      const result = checkModelLiterals({ root: dir, guards: [uiGuard], exceptions: [], allowlist: [entry], vocabulary });
      expect(result.ok).toBe(false);
      expect(result.violations.map((v) => v.line)).toEqual([1, 2]);
    });

    it("fails a count above what is found, so the list can only shrink", () => {
      const dir = fixture({ ...files, "src/components/Planted.tsx": "export const none = 1;\n" });
      const result = checkModelLiterals({ root: dir, guards: [uiGuard], exceptions: [], allowlist: [entry], vocabulary });
      expect(result.ok).toBe(false);
      expect(result.staleAllowed).toEqual([{ file: "src/components/Planted.tsx", literal: "claudeAgent", allowed: 1, found: 0 }]);
      expect(result.messages.join("\n")).toMatch(/Stale allowance src\/components\/Planted\.tsx "claudeAgent"/);
    });

    it("never relaxes a file a strict guard names", () => {
      const dir = fixture({ ...files, "src/components/RoutingPage.tsx": planted });
      const guards = [{ name: "routing settings UI", paths: ["src/components/RoutingPage.tsx"] }, uiGuard];
      const allowlist = [entry, { ...entry, file: "src/components/RoutingPage.tsx" }];
      const result = checkModelLiterals({ root: dir, guards, exceptions: [], allowlist, vocabulary });
      expect(result.violations).toEqual([expect.objectContaining({ file: "src/components/RoutingPage.tsx", guard: "routing settings UI" })]);
    });

    it("rejects an entry without a reason or a count", () => {
      expect(() => loadUiAllowlist(JSON.stringify({ allowed: [{ ...entry, why: " " }] }))).toThrow(/reason/);
      expect(() => loadUiAllowlist(JSON.stringify({ allowed: [{ ...entry, literals: { claudeAgent: 0 } }] }))).toThrow(/literals/);
      expect(() => loadUiAllowlist(JSON.stringify({ allowed: [{ ...entry, literals: ["claudeAgent"] }] }))).toThrow(/literals/);
    });
  });
});

describe("today's tree", () => {
  const exceptions = loadExceptions(readFileSync(EXCEPTIONS_PATH, "utf8"));
  const allowlist = loadUiAllowlist(readFileSync(UI_ALLOWLIST_PATH, "utf8"));

  // P1-10 removed every engine-by-name ranking: nothing is excepted any more.
  it("lists no exceptions after P1-10", () => {
    expect(exceptions).toEqual([]);
  });

  it("passes with no exceptions and the UI allowlist", () => {
    expect(checkModelLiterals({ root, guards: GUARDS, exceptions: [], allowlist, vocabulary })).toMatchObject({ ok: true, violations: [], stale: [], staleAllowed: [] });
  });

  it("fails today's UI code without its allowlist", () => {
    const result = checkModelLiterals({ root, guards: GUARDS, exceptions: [], vocabulary });
    expect(result.ok).toBe(false);
    expect(result.violations.every((violation) => violation.guard === "UI code")).toBe(true);
  });

  it("guards the declarations that order engines in hosted selection and first-run setup", () => {
    expect(GUARDS.find((guard) => guard.name === "hosted provider order")).toEqual(expect.objectContaining({ symbols: ["providerOrder", "select"] }));
    expect(GUARDS.find((guard) => guard.name === "CLI setup order")).toEqual(expect.objectContaining({ symbols: ["setupOffers"] }));
  });

  it("guards the role seed data P1-11 keeps in its migration", () => {
    expect(GUARDS.find((guard) => guard.name === "role seed data")).toEqual(expect.objectContaining({ paths: ["server/hdb/migrations/0006_roles.ts"] }));
  });

  it("guards the routing settings pages and the runs route (P1-20)", () => {
    expect(GUARDS.find((guard) => guard.name === "routing settings UI")?.paths).toEqual(expect.arrayContaining(["src/components/ModelPoolSettings.tsx", "src/components/RoutingRunsSettings.tsx", "server/routes/routing-runs.ts"]));
  });

  it("guards the task thread route, migration and card panel (phase 1b)", () => {
    expect(GUARDS.find((guard) => guard.name === "task threads")?.paths).toEqual(expect.arrayContaining(["server/routes/routing-room-threads.ts", "server/hdb/migrations/0009_room_threads.ts", "src/components/TaskCardPanel.tsx"]));
  });

  it("guards the lead's room thread tools (A4)", () => {
    expect(GUARDS.find((guard) => guard.name === "lead's room thread tools")?.paths).toEqual(["server/drivers/room-thread-tools.ts"]);
  });

  it("runs as a command and exits 0 on today's tree", () => {
    const run = spawnSync(process.execPath, [join(root, "scripts/check-model-literals.mjs")], { cwd: root, encoding: "utf8", timeout: 60_000 });
    expect(run.stderr).not.toMatch(/Error/);
    expect(run.status).toBe(0);
    expect(run.stdout).toMatch(/0 listed exceptions/);
  });
});
