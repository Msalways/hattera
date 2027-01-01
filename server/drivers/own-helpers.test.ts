import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { BUILT_IN_DRIVERS } from "./builtIn.ts";
import { claudeHasOwnHelpers, claudeSkillOverrides, codexHasOwnHelpers, hasHatteraHelpers, openCodeHasOwnHelpers } from "./own-helpers.ts";

/** Each engine and what is done about its own helpers. `off`: turned off where
 * Hattera's are there. `none`: it has none. `no_switch`: it has or may have
 * some, and no switch was tried on it; its own stay beside Hattera's. */
const DECIDED: Record<string, "off" | "none" | "no_switch"> = {
  claudeAgent: "off", codex: "off", opencodeGo: "off",
  piAgent: "none", grok: "none", groq: "none", cerebras: "none", mistral: "none", minimax: "none", "openai-compat": "none",
  grokAgent: "no_switch", geminiAgent: "no_switch", kimiAgent: "no_switch", droidAgent: "no_switch", cursorAgent: "no_switch",
  qwenAgent: "no_switch", hermesAgent: "no_switch", clineAgent: "no_switch", customAcp: "no_switch", antigravityAgent: "no_switch",
};

describe("an engine's own helpers beside Hattera's", () => {
  let home: string;
  let project: string;
  const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };

  beforeEach(() => { home = mkdtempSync(join(tmpdir(), "omb-own-helpers-")); project = join(home, "work", "app", "src"); mkdirSync(project, { recursive: true }); });
  afterEach(() => { rmSync(home, { recursive: true, force: true }); });

  it("is decided for every engine", () => {
    expect(BUILT_IN_DRIVERS.map((driver) => driver.driverKind).filter((kind) => !(kind in DECIDED))).toEqual([]);
  });

  it("knows a turn that has Hattera's helpers from one that has not", () => {
    expect(hasHatteraHelpers({ env: { OMB_ROUTING_SPINE: "1" } })).toBe(true);
    expect(hasHatteraHelpers({ env: {} })).toBe(false);
    expect(hasHatteraHelpers(undefined)).toBe(false);
  });

  it("sees the agents a person made for Claude Code: their own, a project's, a plugin's that is on", () => {
    const config = join(home, ".claude");
    expect(claudeHasOwnHelpers(config, project, true)).toBe(false);
    const plugin = join(home, "plugins", "review");
    put(join(plugin, "agents", "reviewer.md"), "x");
    put(join(config, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "review@shop": [{ installPath: plugin }] } }));
    put(join(config, "settings.json"), JSON.stringify({ enabledPlugins: { "review@shop": false } }));
    expect(claudeHasOwnHelpers(config, project, true)).toBe(false);
    put(join(config, "settings.json"), JSON.stringify({ enabledPlugins: { "review@shop": true } }));
    expect(claudeHasOwnHelpers(config, project, true)).toBe(true);
    // A turn that does not read the person's own folder has only the project's.
    expect(claudeHasOwnHelpers(config, project, false)).toBe(false);
    // A plugin that the project switches on is there either way.
    put(join(home, "work", ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "review@shop": true } }));
    expect(claudeHasOwnHelpers(config, project, false)).toBe(true);
    put(join(home, "work", ".claude", "settings.json"), "{}");
    expect(claudeHasOwnHelpers(config, project, false)).toBe(false);
    put(join(home, "work", "app", ".claude", "agents", "tester.md"), "x");
    expect(claudeHasOwnHelpers(config, project, false)).toBe(true);
  });

  it("sees the roles a person made for Codex, and not its plain settings", () => {
    const env = { CODEX_HOME: join(home, ".codex") };
    put(join(home, ".codex", "config.toml"), "[agents]\nmax_threads = 4\n");
    expect(codexHasOwnHelpers(env, project)).toBe(false);
    put(join(home, ".codex", "config.toml"), "[agents.reviewer]\ndescription = \"x\"\n");
    expect(codexHasOwnHelpers(env, project)).toBe(true);
    put(join(home, ".codex", "config.toml"), "");
    put(join(home, "work", ".codex", "agents", "tester.toml"), "x");
    expect(codexHasOwnHelpers(env, project)).toBe(true);
  });

  it("sees the agents a person made for OpenCode, and not its main ones", () => {
    const env = { HOME: home, XDG_CONFIG_HOME: join(home, "config") };
    const file = join(home, "config", "opencode", "opencode.json");
    put(file, JSON.stringify({ agent: { build: { model: "a/b" }, lead: { mode: "primary" }, gone: { disable: true } } }));
    expect(openCodeHasOwnHelpers(env, project, true)).toBe(false);
    put(file, JSON.stringify({ agent: { tester: { mode: "subagent" } } }));
    expect(openCodeHasOwnHelpers(env, project, true)).toBe(true);
    put(file, "{}");
    put(join(home, "work", "app", ".opencode", "agents", "tester.md"), "x");
    expect(openCodeHasOwnHelpers(env, project, true)).toBe(true);
    expect(openCodeHasOwnHelpers(env, project, false)).toBe(false);
  });

  it("takes only Claude Code's own skills out of the list, never one the person made or set", () => {
    const config = join(home, ".claude");
    expect(claudeSkillOverrides(config, project, true)).toMatchObject({ "update-config": "user-invocable-only", "code-review": "user-invocable-only" });
    expect(claudeSkillOverrides(config, project, false)).not.toHaveProperty("code-review");
    put(join(config, "skills", "loop", "SKILL.md"), "x");
    put(join(home, "work", "app", ".claude", "commands", "simplify.md"), "x");
    put(join(config, "settings.json"), JSON.stringify({ skillOverrides: { "code-review": "on" } }));
    put(join(home, "work", ".claude", "settings.json"), JSON.stringify({ skillOverrides: { "security-review": "on" } }));
    const left = claudeSkillOverrides(config, project, true);
    for (const name of ["loop", "simplify", "code-review", "security-review"]) expect(left).not.toHaveProperty(name);
    expect(Object.keys(left)).not.toEqual(expect.arrayContaining(["dataviz"]));
  });
});
