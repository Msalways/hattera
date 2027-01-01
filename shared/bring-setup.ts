// Bring your setup: what Hattera proposes to do with the rules, skills and
// notes a person already has in their agent tools. Shared by the server that
// makes the proposal (server/bring-setup/) and the screen that shows it.

export type SetupScope = { kind: "everywhere" } | { kind: "project"; path: string };

/** Where a proposed thing comes from: one or more files of one or more tools. */
export interface SetupSource {
  tool: string;
  toolLabel: string;
  path: string;
}

/** Something the person should know about a thing before it is kept. */
export type SetupMark =
  /** A key, password or personal number was taken out of it. */
  | { kind: "key-removed"; count: number }
  /** It names files that are not there any more. */
  | { kind: "names-gone"; names: string[] }
  /** It has text a person cannot see, or a download run straight away. */
  | { kind: "warning"; text: string }
  /** Files of a skill that were not taken. */
  | { kind: "files-left"; names: string[] };

interface SetupEntry {
  /** Stable while its words, its scope and its kind stay the same. */
  id: string;
  scope: SetupScope;
  sources: SetupSource[];
  marks: SetupMark[];
}

/** Read in every conversation it applies to. In the person's own words. */
export interface SetupRule extends SetupEntry {
  text: string;
  /** The headings it stood under. */
  topic: string;
}

/** Read only when a task needs it. */
export interface SetupSkill extends SetupEntry {
  name: string;
  description: string;
  text: string;
  /** What it was: a skill, or something Hattera keeps as one. */
  was: "skill" | "command" | "agent" | "instructions";
  files: { path: string; bytes: number; executable: boolean }[];
}

/** Found when it is asked for. */
export interface SetupNote extends SetupEntry {
  title: string;
  text: string;
}

export type LeftOutReason =
  /** The same words are kept already; `keptAs` names the entry. */
  | "repeat"
  /** Hattera has it from before. */
  | "already-here"
  /** It is about one tool's own commands or settings. */
  | "only-for-tool"
  /** A connection: set up in Connections, its keys are never copied. */
  | "connection";

export interface SetupLeftOut extends SetupEntry {
  kind: "rule" | "skill" | "note" | "connection";
  title: string;
  text: string;
  reason: LeftOutReason;
  keptAs?: string;
}

/** Two rules that cannot both be followed, as far as Hattera can tell. */
export interface SetupQuestion {
  id: string;
  /** Ids of the two rules or skills' parts, in the order found. */
  between: [string, string];
  texts: [string, string];
  sources: [SetupSource[], SetupSource[]];
}

export interface SetupPlan {
  rules: SetupRule[];
  skills: SetupSkill[];
  notes: SetupNote[];
  leftOut: SetupLeftOut[];
  questions: SetupQuestion[];
  /** Characters the person's tools read in every conversation, and the ones
   * Hattera will: the rest is read when needed. Nothing is cut for it. */
  always: { before: number; after: number };
}

// ── saying it clearer ──

/** One rule, one part of a skill made from instructions, or the line that
 * says when a skill is used: what a rewrite looks at, one at a time. */
export interface SetupPiece {
  id: string;
  kind: "rule" | "part" | "description";
  scope: SetupScope;
  /** The headings it stood under, or the name of its skill. */
  topic: string;
  /** The person's own words, never an earlier rewrite. */
  text: string;
  /** For a description: the skill it describes, which its words may use. */
  about?: string;
  /** The most characters it may have where it is kept. */
  max: number;
}

/** What is wrong with a piece. Without one of these it is left alone. */
export const REWRITE_DEFECTS = ["vague", "no-trigger", "several-in-one", "one-tool", "shouting", "hard-to-read"] as const;
export type RewriteDefect = (typeof REWRITE_DEFECTS)[number];

export interface SetupRewording {
  id: string;
  before: string;
  after: string;
  defects: RewriteDefect[];
}

/** Two pieces the model found to clash, or to say the same. The person
 * decides; neither is rewritten until they have. */
export interface SetupPair {
  id: string;
  kind: "clash" | "same";
  between: [string, string];
  texts: [string, string];
  /** A clash: when they cannot both be followed. */
  when: string;
}

export type KeptAsWritten =
  /** Nothing was wrong with it. */
  | "fine"
  /** A new wording lost or changed something, twice. */
  | "not-proven"
  /** The person has to decide about it first. */
  | "asked"
  /** The model gave no usable answer, or the run reached its limit. */
  | "no-answer";

export interface SetupRewrite {
  rewordings: SetupRewording[];
  pairs: SetupPair[];
  kept: { id: string; why: KeptAsWritten }[];
  calls: number;
}
