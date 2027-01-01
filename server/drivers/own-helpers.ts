// One rule for every engine: what Hattera has its own of in a turn, the
// engine's own copy is not offered beside it. Two of the same cost their text
// at every start, and a model that takes the engine's gets work that Hattera
// neither shows nor counts. Here for helpers (run_helpers); how an engine's
// are turned off is its driver's. What the person made themself for an engine
// is never a copy: who has helpers of their own there keeps the engine's tool,
// which is the only way to them. Skills and connections are not touched.
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";
import { openCodeConfigs, opencodeConfigDir } from "./acp/opencode-config.ts";

type Env = Record<string, string | undefined>;

/** Whether this turn has Hattera's own helpers. */
export const hasHatteraHelpers = (agents: { env: Record<string, string> } | undefined): boolean =>
  agents !== undefined && availableTools(catalogProfileFromEnv(agents.env)).some((tool) => tool.name === "run_helpers");

const text = (path: string): string => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
const object = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const json = (path: string): Record<string, unknown> => { try { return object(JSON.parse(text(path))); } catch { return {}; } };
const holds = (folder: string, ending: string): boolean => {
  try { return readdirSync(folder, { recursive: true }).some((name) => String(name).endsWith(ending)); } catch { return false; }
};
/** The folder a turn works in and every one above it. */
function upwards(cwd: string): string[] {
  const folders = [resolve(cwd)];
  while (dirname(folders.at(-1)!) !== folders.at(-1)) folders.push(dirname(folders.at(-1)!));
  return folders;
}

/** A project's Claude Code folders. The person's own may lie above it too
 * (`~/.claude`), and is no project's. */
const claudeProjectFolders = (configDir: string, cwd: string): string[] =>
  upwards(cwd).map((folder) => join(folder, ".claude")).filter((folder) => folder !== resolve(configDir));

/** The Claude Code settings a turn reads: a project's, and the person's own
 * where the turn has those. */
const claudeSettings = (configDir: string, cwd: string, own: boolean): Record<string, unknown>[] =>
  [...(own ? [configDir] : []), ...claudeProjectFolders(configDir, cwd)]
    .flatMap((folder) => [json(join(folder, "settings.json")), ...(own ? [json(join(folder, "settings.local.json"))] : [])]);

/** Claude Code: agents in its folder, in a project's, or of a plugin that is
 * on in either. `own`: the turn reads the person's own folder. */
export function claudeHasOwnHelpers(configDir: string, cwd: string, own: boolean): boolean {
  if (claudeProjectFolders(configDir, cwd).some((folder) => holds(join(folder, "agents"), ".md"))) return true;
  if (own && holds(join(configDir, "agents"), ".md")) return true;
  const on = new Set(claudeSettings(configDir, cwd, own).flatMap((settings) => Object.entries(object(settings.enabledPlugins)).filter(([, value]) => value === true).map(([name]) => name)));
  return Object.entries(object(json(join(configDir, "plugins", "installed_plugins.json")).plugins)).some(([name, installs]) =>
    on.has(name) && (Array.isArray(installs) ? installs : [installs]).some((one) => {
      const path = object(one).installPath;
      return typeof path === "string" && holds(join(path, "agents"), ".md");
    }));
}

/** Codex: agent roles in its config.toml or its agents folder, or a project's. */
export function codexHasOwnHelpers(env: Env, cwd: string): boolean {
  const home = env.CODEX_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".codex");
  return [home, ...upwards(cwd).map((folder) => join(folder, ".codex"))].some((folder) =>
    holds(join(folder, "agents"), ".toml") || /^\s*(?:\[\s*agents\s*\.|agents\s*\.\s*[\w"'-]+\s*(?:\.|=\s*\{))/m.test(text(join(folder, "config.toml"))));
}

/** OpenCode's own agents that are no helpers, whatever a config says of them. */
const OPENCODE_MAIN_AGENTS = new Set(["build", "plan", "title", "summary", "compaction"]);

/** OpenCode: agents in any config it reads, or in its agent folders. */
export function openCodeHasOwnHelpers(env: Env, cwd: string, projectConfig: boolean): boolean {
  const named = openCodeConfigs(env, cwd, projectConfig).some((config) =>
    Object.entries(object(object(config).agent)).some(([name, agent]) => !OPENCODE_MAIN_AGENTS.has(name) && object(agent).mode !== "primary" && object(agent).disable !== true));
  const home = env.HOME || env.USERPROFILE || homedir();
  return named || [opencodeConfigDir(env), join(home, ".opencode"), ...(env.OPENCODE_CONFIG_DIR ? [env.OPENCODE_CONFIG_DIR] : []),
    ...(projectConfig ? upwards(cwd).map((folder) => join(folder, ".opencode")) : [])]
    .some((folder) => ["agent", "agents"].some((name) => holds(join(folder, name), ".md")));
}

/** Skills that come with Claude Code and set up or drive Claude Code itself,
 * which a bot's turn has nothing to do with; and those that send out its own
 * helpers. */
const CLAUDE_PROGRAM_SKILLS = ["update-config", "keybindings-help", "fewer-permission-prompts", "loop", "workflow-authoring", "plugin-authoring"] as const;
const CLAUDE_HELPER_SKILLS = ["code-review", "simplify", "security-review"] as const;

/** Claude Code's `skillOverrides` for those: out of the list the model reads
 * at every start, and still there when the person types the name. One the
 * person has made, or has set in Claude Code, stays as they have it. */
export function claudeSkillOverrides(configDir: string, cwd: string, helpersOff: boolean): Record<string, "user-invocable-only"> {
  const set = Object.assign({}, ...claudeSettings(configDir, cwd, true).map((settings) => object(settings.skillOverrides)));
  const folders = [configDir, ...upwards(cwd).map((folder) => join(folder, ".claude"))];
  const own = (name: string) => name in set || folders.some((folder) => text(join(folder, "skills", name, "SKILL.md")) !== "" || text(join(folder, "commands", `${name}.md`)) !== "");
  return Object.fromEntries([...CLAUDE_PROGRAM_SKILLS, ...(helpersOff ? CLAUDE_HELPER_SKILLS : [])].filter((name) => !own(name)).map((name) => [name, "user-invocable-only" as const]));
}
