// Which of an engine's rows are models, and that every driver which lists its
// program's own choice says so itself.
import { describe, expect, it } from "vitest";

import type { ModelCatalog } from "./contracts.ts";
import { CLAUDE_CLI_DEFAULT_MODEL } from "./drivers/claude-models.ts";
import { readClaudeModelCatalog } from "./drivers/claude.ts";
import { ClineAgentDriver } from "./drivers/acp/cline.ts";
import { decodeCursorModelText, STATIC_CURSOR_MODELS } from "./drivers/acp/cursor.ts";
import { CustomAcpDriver } from "./drivers/acp/custom.ts";
import { DroidAgentDriver } from "./drivers/acp/droid.ts";
import { BUILT_IN_DRIVERS } from "./drivers/builtIn.ts";
import { offeredModels, ownChoiceOf, startModel } from "./listed-models.ts";

const own = { id: "own", label: "Recommended", ownChoice: true as const };
const catalog = (starts: string, ...options: ModelCatalog["options"]): ModelCatalog => ({ default: starts, options });
const row = (id: string, resolvesTo?: string) => ({ id, label: id, ...(resolvesTo ? { resolvesTo } : {}) });

describe("the models an engine lists", () => {
  it("are its rows without its own choice, unless it lists nothing else", () => {
    expect(offeredModels(catalog("own", own, row("a"), row("b"))).map(({ id }) => id)).toEqual(["a", "b"]);
    expect(offeredModels(catalog("own", own)).map(({ id }) => id)).toEqual(["own"]);
    expect([ownChoiceOf(catalog("own", own, row("a")))?.id, ownChoiceOf(catalog("own", own)), ownChoiceOf(catalog("a", row("a")))]).toEqual(["own", null, null]);
  });

  it("start on the default, the model its own choice stands for, its own choice while nobody knows, or the first", () => {
    expect(startModel(catalog("b", own, row("a"), row("b")))).toBe("b");
    expect(startModel(catalog("own", { ...own, resolvesTo: "b-2" }, row("a"), row("short", "b-2"), row("b-2", "b-2")))).toBe("b-2");
    expect(startModel(catalog("own", { ...own, resolvesTo: "b-2" }, row("a"), row("short", "b-2")))).toBe("short");
    expect(startModel(catalog("own", own, row("a")))).toBe("own");
    expect([startModel(catalog("", row("a"))), startModel(catalog("own", own)), startModel(catalog(""))]).toEqual(["a", "own", ""]);
  });
});

describe("the drivers' own rows", () => {
  const ownRows = (models: Pick<ModelCatalog, "options">) => models.options.filter((option) => option.ownChoice).map((option) => option.id);

  it("are marked where a program lists one, also in a list read from it", () => {
    expect(ownRows(readClaudeModelCatalog({ HOME: "/nonexistent" }, { options: [{ id: CLAUDE_CLI_DEFAULT_MODEL, label: "Default" }, { id: "opus", label: "Opus" }] }, () => undefined))).toEqual([CLAUDE_CLI_DEFAULT_MODEL]);
    expect(ownRows(STATIC_CURSOR_MODELS)).toEqual(["auto"]);
    expect(ownRows(decodeCursorModelText("auto - Auto (default)\nsome-model - Some Model")!)).toEqual(["auto"]);
    expect([ownRows(DroidAgentDriver.models), ownRows(ClineAgentDriver.models), ownRows(CustomAcpDriver.models)]).toEqual([["auto"], ["cline-default"], ["agent-default"]]);
  });

  it("no built-in driver ships a row that says it is the program's pick without marking it", () => {
    const unmarked = BUILT_IN_DRIVERS.flatMap((driver) => driver.models.options.filter((option) => !option.ownChoice && /\b(auto|default)\b/i.test(`${option.id} ${option.label}`)).map((option) => `${driver.driverKind}/${option.id}`));
    expect(unmarked).toEqual([]);
  });
});
