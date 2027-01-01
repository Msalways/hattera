// Bring your setup, piece 1: the one shape every agent tool's files are read
// into. What comes after (sorting, optimizing, keeping) knows only this shape,
// never a tool by name. Reading never writes: no module here opens a file for
// writing, and the originals stay as they are.

/** What a file is for the person who wrote it. */
export type FoundKind =
  /** Text the tool reads in every conversation: CLAUDE.md, AGENTS.md, rules. */
  | "instructions"
  /** A folder with a SKILL.md, read when a task needs it. */
  | "skill"
  /** Something the tool, or the person, wrote down to remember. */
  | "note"
  /** A saved prompt, started by its name. */
  | "command"
  /** A described helper with its own instructions. */
  | "agent"
  /** A connection to another program (an MCP server): its name only. */
  | "connection";

export type FoundScope = { kind: "everywhere" } | { kind: "project"; path: string };

export interface FoundFile {
  /** Relative to the skill's folder, with forward slashes. */
  path: string;
  /** Where it is read from. */
  source: string;
  bytes: number;
  executable: boolean;
}

export interface FoundItem {
  /** Stable for the same file of the same tool, whatever it says. */
  id: string;
  tool: string;
  kind: FoundKind;
  scope: FoundScope;
  /** The file it was read from. */
  path: string;
  name: string;
  description: string;
  /** The text without its frontmatter; empty for a connection. */
  text: string;
  /** A hash of what was read: another one means it changed since. */
  hash: string;
  /** Files it is about, when the tool says so (globs, from the project's root). */
  appliesTo: string[];
  /** A skill's other files. */
  files: FoundFile[];
  /** A skill's files that were not taken, each with the reason. */
  skipped: { path: string; why: SkipReason }[];
  /** Other tools that read the very same file. */
  alsoIn: string[];
}

export type SkipReason = "too-large" | "too-many" | "outside-folder" | "may-hold-keys" | "unreadable"
  /** Notes about a folder that is not on this computer any more. */
  | "folder-gone";

export interface FoundTool {
  id: string;
  label: string;
  items: FoundItem[];
  /** Places that could not be read or were cut, never silent. */
  problems: { path: string; why: SkipReason }[];
}

export interface FoundSetup {
  tools: FoundTool[];
  /** Project folders the tools themselves know of, that exist here. */
  projects: string[];
}
