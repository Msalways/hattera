// Bring your setup, piece 1: where each agent tool keeps what a person wrote
// for it. One entry per tool and nothing else: a new tool is a new entry, and
// no other file of this folder names one. Places are relative to the tool's
// own folder in the person's home (`home`) or to a project's root (`project`).
//
// A place is read with one of a few shapes; a tool that keeps its files in an
// odd way gets a shape, never a special case in the reader.
import { join } from "node:path";

import type { FoundKind } from "./found.ts";

export type PlaceShape =
  /** One text file. */
  | "file"
  /** Every text file with one of `ext` in a folder, and below it. */
  | "folder"
  /** Each folder below that holds a SKILL.md. */
  | "skills"
  /** A settings file whose `key` lists connections: names only are read. */
  | "connections"
  /** Each `<project's path, as a name>/memory/*.md`, one project per folder. */
  | "project-notes";

export interface Place {
  kind: FoundKind;
  shape: PlaceShape;
  at: string;
  /** For `folder`: the file endings that count. */
  ext?: readonly string[];
  /** For `connections`: where the list is, as a path of keys. */
  key?: readonly string[];
  /** For `file` in a project: also in the project's own subfolders, each
   * then about that subfolder. */
  nested?: boolean;
  /** `@path` lines pull in another text file. */
  imports?: boolean;
}

export interface ToolPlaces {
  id: string;
  label: string;
  /** The tool's folder in the person's home. */
  home(env: NodeJS.ProcessEnv, home: string): string;
  global: readonly Place[];
  project: readonly Place[];
  /** The tool's settings that name the projects it was used in. */
  projects?: readonly { at: string; key: readonly string[] }[];
  /** Words that only mean something in this tool: its own commands, settings
   * and built-in tools. A rule about them helps nobody elsewhere. */
  own?: RegExp;
}

const MD = [".md"] as const;
const skills = (at: string): Place => ({ kind: "skill", shape: "skills", at });
const commands = (at: string, ext: readonly string[] = MD): Place => ({ kind: "command", shape: "folder", at, ext });
const agents = (at: string): Place => ({ kind: "agent", shape: "folder", at, ext: MD });
const text = (at: string, more: Partial<Place> = {}): Place => ({ kind: "instructions", shape: "file", at, ...more });
const rules = (at: string, ext: readonly string[] = MD): Place => ({ kind: "instructions", shape: "folder", at, ext });
const connections = (at: string, ...key: string[]): Place => ({ kind: "connection", shape: "connections", at, key });

export const TOOL_PLACES: readonly ToolPlaces[] = [
  {
    id: "claude-code", label: "Claude Code",
    own: /\bCLAUDE_CODE_\w+|\.claude\/settings(?:\.local)?\.json|\bsubagent_type\b|\b(?:TodoWrite|ExitPlanMode|AskUserQuestion)\b|(?:^|[\s`(])\/(?:permissions|compact|hooks|statusline)\b/,
    home: (env, home) => env.CLAUDE_CONFIG_DIR || join(home, ".claude"),
    global: [
      text("CLAUDE.md", { imports: true }), rules("rules"), skills("skills"), commands("commands"), agents("agents"),
      { kind: "note", shape: "project-notes", at: "projects" }, connections("../.claude.json", "mcpServers"),
    ],
    project: [
      text("CLAUDE.md", { imports: true, nested: true }), text(".claude/CLAUDE.md", { imports: true }), text("CLAUDE.local.md", { imports: true }),
      rules(".claude/rules"), skills(".claude/skills"), commands(".claude/commands"), agents(".claude/agents"), connections(".mcp.json", "mcpServers"),
    ],
    projects: [{ at: "../.claude.json", key: ["projects"] }],
  },
  {
    id: "codex", label: "Codex",
    own: /\.codex\/config\.toml|\bapproval_policy\b|\bsandbox_mode\b|\bmodel_reasoning_effort\b/,
    home: (env, home) => env.CODEX_HOME || join(home, ".codex"),
    global: [
      text("AGENTS.md"), text("AGENTS.override.md"), skills("skills"), commands("prompts"),
      { kind: "note", shape: "folder", at: "memories", ext: MD }, connections("config.toml", "mcp_servers"),
    ],
    project: [text("AGENTS.override.md"), skills(".codex/skills"), connections(".codex/config.toml", "mcp_servers")],
    projects: [{ at: "config.toml", key: ["projects"] }],
  },
  {
    id: "gemini-cli", label: "Gemini CLI",
    own: /\.gemini\/settings\.json|\bsave_memory\b|(?:^|[\s`(])\/memory (?:show|refresh|add)\b/,
    home: (_env, home) => join(home, ".gemini"),
    global: [text("GEMINI.md", { imports: true }), skills("skills"), commands("commands", [".toml"]), agents("agents"), connections("settings.json", "mcpServers")],
    project: [
      text("GEMINI.md", { imports: true, nested: true }), skills(".gemini/skills"), commands(".gemini/commands", [".toml"]), agents(".gemini/agents"),
      connections(".gemini/settings.json", "mcpServers"),
    ],
  },
  {
    id: "cursor", label: "Cursor",
    own: /\.cursor\/(?:mcp|cli-config|settings)\.json|\bCursor (?:Tab|Composer)\b/,
    home: (_env, home) => join(home, ".cursor"),
    global: [rules("rules", [".mdc", ".md"]), skills("skills"), commands("commands"), agents("agents"), connections("mcp.json", "mcpServers")],
    project: [
      text(".cursorrules"), rules(".cursor/rules", [".mdc", ".md"]), skills(".cursor/skills"), commands(".cursor/commands"), agents(".cursor/agents"),
      connections(".cursor/mcp.json", "mcpServers"),
    ],
  },
  {
    id: "copilot", label: "GitHub Copilot",
    own: /\.vscode\/mcp\.json|\bcopilot-setup-steps\b/,
    home: (env, home) => env.COPILOT_HOME || join(home, ".copilot"),
    global: [text("copilot-instructions.md"), skills("skills"), agents("agents"), connections("mcp-config.json", "mcpServers")],
    project: [
      text(".github/copilot-instructions.md"), rules(".github/instructions", [".instructions.md"]), skills(".github/skills"),
      commands(".github/prompts", [".prompt.md"]), agents(".github/agents"), connections(".vscode/mcp.json", "servers"),
    ],
  },
  {
    id: "opencode", label: "OpenCode",
    own: /\bopencode\.jsonc?\b/,
    home: (env, home) => join(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode"),
    global: [
      text("AGENTS.md"), skills("skills"), skills("skill"), commands("commands"), commands("command"), agents("agents"), agents("agent"),
      connections("opencode.json", "mcp"),
    ],
    project: [
      skills(".opencode/skills"), skills(".opencode/skill"), commands(".opencode/commands"), commands(".opencode/command"),
      agents(".opencode/agents"), agents(".opencode/agent"), connections("opencode.json", "mcp"),
    ],
  },
  {
    id: "windsurf", label: "Windsurf",
    own: /\bmcp_config\.json\b|\bCascade\b/,
    home: (_env, home) => join(home, ".codeium", "windsurf"),
    global: [text("memories/global_rules.md"), skills("skills"), commands("global_workflows"), connections("mcp_config.json", "mcpServers")],
    project: [text(".windsurfrules"), rules(".windsurf/rules"), skills(".windsurf/skills"), commands(".windsurf/workflows")],
  },
  {
    // The places several tools agreed on. Last, so a file two tools read is
    // listed under the tool it was written for.
    id: "shared", label: "AGENTS.md",
    home: (_env, home) => join(home, ".agents"),
    global: [text("AGENTS.md"), skills("skills")],
    project: [text("AGENTS.md", { nested: true }), skills(".agents/skills")],
  },
];
