// The files and folders in a work copy that decide what runs later, outside
// any sandbox, without anyone starting it: git's, the engines' tool servers,
// hooks and settings, an editor's tasks, a shell's. Who writes one decides
// what runs then.
//
// One list, for every rule that has to leave them out: a confined command may
// not write them (sandbox.ts), and the rule that lets a worker's file tool
// write in its own work copy without asking is to exclude the same ones.
// They count at every depth, since an engine or a shell may be started in a
// folder of the work copy; but not in installed packages (PACKAGES_FOLDER),
// which hold such files of their authors' and are filled by a setup. Names
// are compared without regard to case, as the disks of macOS and Windows do.
//
// A folder of git hooks a project names in its settings (core.hooksPath) is
// protected beside these (sandbox.ts).
export interface ToolConfigName {
  name: string;
  why: string;
}

const SERVERS = "tool servers an engine starts";
const SETTINGS = "an engine's settings, hooks and commands";
const INSTRUCTIONS = "what an engine reads as its instructions";

export const TOOL_CONFIG_FILES: readonly ToolConfigName[] = [
  { name: ".git", why: "git's settings and hooks name programs git starts; a work copy's pointer says where they are" },
  { name: ".mcp.json", why: SERVERS },
  { name: "mcp.json", why: SERVERS },
  { name: ".claude", why: SETTINGS },
  { name: ".codex", why: SETTINGS },
  { name: ".gemini", why: SETTINGS },
  { name: ".qwen", why: SETTINGS },
  { name: ".cursor", why: SETTINGS },
  { name: ".cursorrules", why: INSTRUCTIONS },
  { name: ".opencode", why: SETTINGS },
  { name: "opencode.json", why: SETTINGS },
  { name: "opencode.jsonc", why: SETTINGS },
  { name: ".pi", why: SETTINGS },
  { name: ".grok", why: SETTINGS },
  { name: ".kimi-code", why: SETTINGS },
  { name: ".cline", why: SETTINGS },
  { name: ".clinerules", why: INSTRUCTIONS },
  { name: ".goose", why: SETTINGS },
  { name: ".goosehints", why: INSTRUCTIONS },
  { name: ".copilot", why: SETTINGS },
  { name: ".agents", why: "skills several engines load" },
  { name: "CLAUDE.md", why: INSTRUCTIONS },
  { name: "CLAUDE.local.md", why: INSTRUCTIONS },
  { name: "AGENTS.md", why: INSTRUCTIONS },
  { name: "AGENTS.override.md", why: INSTRUCTIONS },
  { name: "GEMINI.md", why: INSTRUCTIONS },
  { name: "QWEN.md", why: INSTRUCTIONS },
  { name: ".vscode", why: "tasks and settings an editor runs when the folder is opened" },
  { name: ".envrc", why: "direnv runs it when a shell enters the folder" },
  { name: ".husky", why: "husky's git hooks: git runs them at a commit or a push" },
  { name: ".githooks", why: "the usual name of a folder git's hooks are pointed at" },
];

export const TOOL_CONFIG_NAMES: readonly string[] = TOOL_CONFIG_FILES.map(({ name }) => name);

/** Installed packages, where the names above are not protected. */
export const PACKAGES_FOLDER = "node_modules";
