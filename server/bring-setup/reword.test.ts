import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createKnowledgeStore } from "../knowledge/store.ts";
import { librarySkillDirectory, librarySkillFilePath, listLibrarySkills, readLibrarySkillFile } from "../skill-library.ts";
import { findSetup } from "./find.ts";
import { keepSetup, readImports, undoSetup, writeImport, type KeepDeps } from "./keep.ts";
import { planSetup } from "./plan.ts";
import { keptPieces, rewordSetup } from "./reword.ts";
import { memoryRuleHome } from "../knowledge/setup-rules.ts";
import { aboutMeRuleHome, type RuleHome } from "./rule-homes.ts";

const opened: Hdb[] = [];
afterEach(() => { for (const hdb of opened.splice(0)) hdb.close(); });

const RULES = "# Shop\n\n- Prices in cents.\n- Keep it TIDY:\n  - no loose files\n\nAsk Sam about stock.";
async function kept(memory = false) {
  const home = mkdtempSync(join(tmpdir(), "reword-home-"));
  for (const [path, text] of Object.entries({
    ".claude/CLAUDE.md": "- Be BRIEF!!\n- Use metric units.", ".codex/skills/report/SKILL.md": "---\nname: report\ndescription: Reports\n---\nRun `make.sh` on Fridays.", ".codex/skills/report/make.sh": "echo hi\n",
    ".gemini/GEMINI.md": "Write dates as 3 May 2027.", "shop/AGENTS.md": RULES,
  })) {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), text);
  }
  const dataDir = mkdtempSync(join(tmpdir(), "reword-data-"));
  let about = "I live in Utrecht.";
  const aboutMe = aboutMeRuleHome({ read: () => about, save: (text) => { about = text; } });
  let rules: RuleHome = aboutMe;
  if (memory) {
    const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
    opened.push(hdb);
    rules = memoryRuleHome(hdb.db, createKnowledgeStore(hdb.db), () => []);
  }
  const deps: KeepDeps = { dataDir, libraryRoot: join(dataDir, "skills-library"), rules, homes: [aboutMe] };
  const found = await findSetup({ env: {}, home, projects: [join(home, "shop")] });
  const { importId } = await keepSetup(deps, found, planSetup(found, { home }));
  const pieces = () => keptPieces(deps, importId);
  const idOf = (text: string) => pieces().find((piece) => piece.text === text)!.id;
  const shop = () => readLibrarySkillFile("shop-rules", deps.libraryRoot);
  const all = () => [about, ...rules.held().map((rule) => rule.text), ...listLibrarySkills(deps.libraryRoot).map((skill) => readLibrarySkillFile(skill.name, deps.libraryRoot))].join("\n");
  return { deps, importId, pieces, idOf, shop, all, about: () => about, write: (text: string) => { about = text; } };
}

describe("a kept setup in other words", () => {
  it("looks at rules, at the parts of a project's rules, and at what skills are for", async () => {
    const { pieces } = await kept();
    expect(pieces().map((piece) => [piece.kind, piece.text])).toEqual([
      ["rule", "Be BRIEF!!"], ["rule", "Use metric units."], ["rule", "Write dates as 3 May 2027."],
      ["part", "Prices in cents."], ["part", "Keep it TIDY:\n  - no loose files"], ["part", "Ask Sam about stock."], ["description", "Reports"],
    ]);
    expect(pieces().at(-1)).toMatchObject({ about: "Run `make.sh` on Fridays.", topic: "report" });
  });

  it.each([["About me", false], ["memory", true]])("changes the words where they stand, and puts the person's back: %s", async (_where, memory) => {
    const { deps, importId, pieces, idOf, shop, all } = await kept(memory);
    const before = all();
    const [brief, tidy, reports] = [idOf("Be BRIEF!!"), idOf("Keep it TIDY:\n  - no loose files"), idOf("Reports")];
    expect(rewordSetup(deps, importId, [{ id: brief, text: "Be brief." }, { id: tidy, text: "Keep it tidy:\n- no loose files" }, { id: reports, text: "Makes the report. Use it on Fridays." }])).toEqual({ changed: 3, failed: [] });
    expect(all()).toContain("Be brief.");
    expect(all()).not.toContain("BRIEF");
    expect(shop()).toContain("Prices in cents.");
    expect(shop()).toContain("Keep it tidy:\n");
    const report = listLibrarySkills(deps.libraryRoot).find((skill) => skill.name === "report")!;
    expect([report.description, report.enabled]).toEqual(["Makes the report. Use it on Fridays.", true]);
    expect(readFileSync(join(librarySkillDirectory(deps.libraryRoot, "report"), "make.sh"), "utf8")).toBe("echo hi\n");
    // Always from the person's words, and a second change keeps the first.
    expect(pieces().map((piece) => piece.text)).toContain("Be BRIEF!!");
    expect(pieces().find((piece) => piece.id === brief)!.now).toBe("Be brief.");
    rewordSetup(deps, importId, [{ id: idOf("Prices in cents."), text: "Give prices in cents." }]);
    expect(shop()).toContain("Keep it tidy:\n");

    const back = pieces().filter((piece) => piece.now !== piece.text).map((piece) => ({ id: piece.id, text: piece.text }));
    expect(rewordSetup(deps, importId, back)).toEqual({ changed: 4, failed: [] });
    // Byte for byte, and in the same order in About me.
    if (memory) expect(all().split("\n").sort()).toEqual(before.split("\n").sort());
    else expect(all()).toBe(before);
  });

  it("takes one side of a clash out, and puts it back", async () => {
    const { deps, importId, idOf, all } = await kept();
    const ids = [idOf("Use metric units."), idOf("Ask Sam about stock.")];
    expect(rewordSetup(deps, importId, ids.map((id) => ({ id, text: null }))).changed).toBe(2);
    expect(all()).not.toMatch(/metric|Sam/);
    expect(rewordSetup(deps, importId, [{ id: ids[0]!, text: "Use metric units." }, { id: ids[1]!, text: "Ask Sam about stock." }]).changed).toBe(2);
    expect(all()).toMatch(/metric[\s\S]*Sam/);
  });

  it.each([["About me", false], ["memory", true]])("takes the whole import back in whatever words it has: %s", async (_where, memory) => {
    const { deps, importId, pieces, idOf, about } = await kept(memory);
    rewordSetup(deps, importId, pieces().map((piece) => ({ id: piece.id, text: `${piece.text} Please.` })));
    rewordSetup(deps, importId, [{ id: idOf("Use metric units."), text: null }]);
    expect(undoSetup(deps, importId)!.stayed).toEqual([]);
    expect([about(), deps.rules.held().map((rule) => rule.text).filter((text) => text !== "I live in Utrecht."), listLibrarySkills(deps.libraryRoot)]).toEqual(["I live in Utrecht.", [], []]);
  });

  it("leaves what the person changed since alone, and names what it could not change", async () => {
    const { deps, importId, idOf, pieces, write, about } = await kept();
    const id = idOf("Be BRIEF!!");
    write(about().replace("Be BRIEF!!", "Be brief, but kind."));
    expect(pieces().some((piece) => piece.id === id)).toBe(false);
    expect(rewordSetup(deps, importId, [{ id, text: "Be brief." }, { id: "nothing", text: "x" }]).failed.map((one) => one.why)).toEqual(["it was changed since", "it is not in this import"]);
    expect(about()).toContain("Be brief, but kind.");
    writeFileSync(librarySkillFilePath("report", deps.libraryRoot), "---\nname: report\ndescription: Mine now\n---\nx\n");
    expect(pieces().some((piece) => piece.kind === "description")).toBe(false);
  });

  it("finds rules in the home they were put in, after memory is switched on", async () => {
    const { deps, importId, about } = await kept();
    const hdb = openHdb({ dataDir: deps.dataDir, appVersion: "9.9.9" });
    opened.push(hdb);
    const later: KeepDeps = { ...deps, rules: memoryRuleHome(hdb.db, createKnowledgeStore(hdb.db), () => []) };
    expect(keptPieces(later, importId)).toHaveLength(7);
    expect(() => undoSetup({ ...later, homes: [] }, importId)).toThrow("cannot be read now");
    expect(undoSetup(later, importId)!.stayed).toEqual([]);
    expect(about()).toBe("I live in Utrecht.");
  });

  // A stop between two writes: the step is down, its words are or are not.
  it.each([["before the words changed", false], ["after the words changed", true]])("goes on from a stop %s", async (_when, wrote) => {
    const { deps, importId, pieces, idOf, about, write } = await kept();
    const [brief, reports] = [idOf("Be BRIEF!!"), idOf("Reports")];
    const before = structuredClone(readImports(deps.dataDir)[0]!);
    rewordSetup(deps, importId, [{ id: brief, text: "Be brief." }, { id: reports, text: "Makes the report." }]);
    const after = readImports(deps.dataDir)[0]!;
    const index = join(deps.libraryRoot, "index.json");
    const entry = JSON.parse(readFileSync(index, "utf8"));
    const old = before.steps.find((step) => step.kind === "skill" && step.name === "report")!;
    if (old.kind !== "skill") throw new Error("no skill");
    entry.report.sha256 = old.sha256;
    writeFileSync(index, JSON.stringify(entry));
    const was = after.steps.find((step) => step.kind === "skill" && step.name === "report")!;
    if (!wrote) {
      writeFileSync(librarySkillFilePath("report", deps.libraryRoot), was.kind === "skill" ? was.original! : "");
      write(about().replace("Be brief.", "Be BRIEF!!"));
    }
    const both = (entryId: string) => before.steps.flatMap((step, at) => step.entry === entryId || (step.kind === "skill" && `${step.entry}:description` === entryId) ? [step, after.steps[at]!] : [wrote ? after.steps[at]! : step]);
    writeImport(deps.dataDir, { ...after, steps: both(reports) });
    expect(pieces().find((piece) => piece.id === reports)!.now).toBe(wrote ? "Makes the report." : "Reports");
    expect(listLibrarySkills(deps.libraryRoot).find((skill) => skill.name === "report")!.enabled).toBe(true);
    writeImport(deps.dataDir, { ...readImports(deps.dataDir)[0]!, steps: both(brief) });
    expect(pieces().find((piece) => piece.id === brief)!.now).toBe(wrote ? "Be brief." : "Be BRIEF!!");
    expect(readImports(deps.dataDir)[0]!.steps).toHaveLength(before.steps.length);
    writeImport(deps.dataDir, { ...readImports(deps.dataDir)[0]!, steps: both(brief) });
    expect(undoSetup(deps, importId)!.stayed).toEqual([]);
    expect(about()).toBe("I live in Utrecht.");
  });
});
