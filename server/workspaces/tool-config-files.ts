// The files and folders at the top of a work copy that configure what later
// runs outside any sandbox: the engines' tool servers, hooks, settings and
// standing instructions, and an editor's tasks. Hattera or an engine reads
// them at the next start, so whoever writes one decides what runs then.
//
// One list, for every rule that has to leave them out: a confined command may
// not write them (sandbox.ts), and the rule that lets a worker's file tool
// write in its own work copy without asking is to exclude the same ones.
// Names are compared without regard to case, as the disks of macOS and
// Windows do.
export const TOOL_CONFIG_NAMES: readonly string[] = [
  // Tool servers and settings, by engine.
  ".mcp.json", "mcp.json", ".claude", ".codex", ".gemini", ".qwen", ".cursor", ".cursorrules", ".opencode", "opencode.json", "opencode.jsonc", ".pi", ".grok", ".kimi-code",
  ".cline", ".clinerules", ".goose", ".goosehints", ".copilot", ".agents",
  // What an engine reads as its instructions.
  "CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "AGENTS.override.md", "GEMINI.md", "QWEN.md",
  // Tasks and settings an editor runs.
  ".vscode",
];

/** The git folder, or a worktree's pointer to one. */
export const GIT_NAME = ".git";
