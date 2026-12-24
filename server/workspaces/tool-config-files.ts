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
// which hold such files of their authors' and are filled by a setup, and
// which a check may not change at all. Names are compared without regard to case, as the disks of macOS and Windows do.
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

/** Installed packages: node's, found by its name at any depth of a work copy
 * and never the check's to make either, since what is in a new one comes
 * before the real one for the code beside it. */
export const PACKAGES_FOLDER = "node_modules";

/** The usual names of installed packages. Where one is, a check may not change
 * it: git ignores these folders, so nobody would see that a tool in one was
 * replaced, and the next to run that tool does so outside the sandbox. What
 * a project's setup filled is protected whatever it is called
 * (sandboxed-setup.ts); these are for packages that came another way. */
export const PACKAGES_NAMES = [PACKAGES_FOLDER, ".venv", "venv", "vendor"] as const;

/** What tools write in PACKAGES_FOLDER while they run, so a check may too.
 * It is code kept for a later run, so what a check wrote is removed when it
 * has ended. */
export const PACKAGES_CACHES: readonly ToolConfigName[] = [
  { name: ".vite", why: "vite's prepared packages and vitest's results" },
  { name: ".vite-temp", why: "vite puts its settings file there as JavaScript, and loads it" },
  { name: ".cache", why: "the place tools agreed on (babel, webpack, prettier, eslint)" },
];

/** Files that say what a common command runs. A check may write them: where
 * git sees them, the clean check after it does too. One that git ignores is
 * taken out like a protected file. */
export const COMMAND_FILES: readonly ToolConfigName[] = [
  { name: "package.json", why: "the scripts npm and its like run" },
  { name: ".npmrc", why: "which shell and which scripts npm uses" },
  { name: ".yarnrc", why: "which program yarn is" },
  { name: ".yarnrc.yml", why: "which program yarn is, and its plugins" },
  { name: ".pnpmfile.cjs", why: "code pnpm runs at an install" },
  { name: "Makefile", why: "what make runs" },
  { name: "GNUmakefile", why: "what make runs, before a Makefile" },
];
