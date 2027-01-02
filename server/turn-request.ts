// What a bot is sent for a turn, put together in one place: Hattera's tools,
// the text that lasts, the text that changes, and what each part weighs.
//
// A chat, a room and the preview in a bot's settings each kept a list of
// sections of their own, and nothing counted the tools with them. Here the
// order stands once, and the text of a Hattera feature is decided by what is
// mounted. The callers bring what only they know: the bot's own words, its
// memory, its team.
import { availableTools, catalogProfileFromEnv, shownFrom } from "./drivers/agents-catalog.ts";
import { listedTools } from "./drivers/more-tools.ts";
import { BUILT_IN_BROWSER_SYSTEM_PROMPT } from "./browser-engine.ts";
import { BUILT_IN_DATA_SYSTEM_PROMPT } from "./data/instructions.ts";
import {
  buildSystemPrompt,
  computerPrompt,
  customMcpPrompt,
  stableFingerprint,
  type ComputerPromptKind,
  type PromptPart,
} from "./system-prompt.ts";
import { packOfTool, PACKS, THREADS_PROMPT, withoutMissingTools, type PackId } from "./packs.ts";
import type { PromptBytes } from "./usage-ledger.ts";
import { SESSION_SEARCH_SYSTEM_PROMPT } from "./workspace.ts";

/** Every section after the bot's identity and its instructions, in the order
 * it is sent. */
const SECTIONS = [
  ["outside-text", "Text from outside"],
  ["user-profile", "About the user"],
  // first after the instructions: it names agent tools, so it only goes to a
  // turn whose engine mounted them
  ["setup", "Setup"],
  ["files", "File locations"],
  ["computer", "Computer"],
  ["team-computer", "Team computer"],
  ["plan", "Surface"],
  // What only this turn has: whether it may switch places itself, and its own
  // notes. Volatile, so a teammate's result or a resumed card keeps the
  // stable half of the turn the person started.
  ["plan-turn", "Surface this turn"],
  ["cloud-home", "My Cloud"],
  ["composio", "Connected apps"],
  ["mcp", "MCP servers"],
  ["missing-apps", "Missing apps"],
  ["browser", "Browser"],
  ["data", "Data"],
  ["coordination", "Team"],
  ["assignment", "Teammate task"],
  ["outstanding", "Outstanding teammate work"],
  ["room", "The room this work is from"],
  ["jobs", "Jobs of this conversation"],
  ["threads", "Threads"],
  // the rules of the packs of tools this bot is shown from the start; the
  // others come with their tools, when the menu is asked for one
  ["credential", "Credentials"],
  ["recall", "Recall"],
  ["routine", "Routines"],
  ["routine-execution", "Routine execution"],
  ["profile", "Profile changes"],
  ["learn", "Skill authoring"],
  ["section-context", "Section context"],
  ["team-memory", "Team memory"],
  ["team-memory-rule", "Team memory changes"],
  // who on the team is busy right now; volatile, so a teammate starting or
  // finishing work never changes the stable half
  ["availability", "Team availability"],
  // what the bot said lately in its other conversations, so a task never
  // redoes, or forgets, what another one already did
  ["recent", "Recent work"],
  ["memory", "Memory"],
  ["skills", "Skills index"],
  ["skill-instructions", "Skill instructions"],
  ["playbooks", "Playbooks"],
  ["mentions", "Mentions"],
] as const;

export type SectionId = (typeof SECTIONS)[number][0];
/** The sections whose text is Hattera's own and follows from what is mounted. */
type MountedSection = "computer" | "mcp" | "browser" | "data" | "threads" | "recall" | PackSection;
/** Where the rules of a pack stand. */
const PACK_SECTIONS = { keys: "credential", routines: "routine", profile: "profile", skills: "learn", "team-memory": "team-memory-rule" } as const satisfies Partial<Record<PackId, SectionId>>;
type PackSection = (typeof PACK_SECTIONS)[keyof typeof PACK_SECTIONS];

/** What this turn has. A paragraph about a tool goes only to a turn that
 * mounted it: a bot is never told of a tool it cannot call. The rules of a pack
 * go where its tools are listed (packs.ts). */
export interface Mounted {
  /** Hattera's own tools, so their rules are sent. A run's worker has its few
   * tools and none of these rules: its brief says what it does. */
  agents?: boolean;
  /** The process that lists Hattera's tools, for what they weigh. */
  tools?: { env?: Record<string, string> };
  /** Its own threads are opened with start_thread, not through a bounded
   * coordination. */
  threads?: boolean;
  /** Its earlier conversations can be searched. */
  recall?: boolean;
  data?: boolean;
  browser?: boolean;
  computer?: ComputerPromptKind | null;
  /** The names of the connected servers. */
  servers?: readonly string[];
}

export interface TurnRequestInput {
  identity: string;
  /** The bot's own instructions (SOUL.md). */
  instructions: string;
  mounted: Mounted;
  /** What only the caller knows. An empty text is no section. */
  given: Partial<Record<Exclude<SectionId, MountedSection>, string>>;
  /** Memory's pinned part, which stands in for some sections. */
  pinned?: (parts: PromptPart[]) => PromptPart[];
}

export interface HatteraTools {
  /** What the engine is shown, by name and bytes. */
  listed: Array<{ name: string; bytes: number }>;
  /** What waits behind the menu. */
  waiting: string[];
  bytes: number;
}

export interface TurnRequest {
  /** The text in one piece, and as the halves an engine keeps apart. */
  text: string;
  stable: string;
  volatile: string;
  volatileParts: ReturnType<typeof buildSystemPrompt>["volatileParts"];
  sections: ReturnType<typeof buildSystemPrompt>["sections"];
  tools: HatteraTools;
  /** What the usage record keeps of all this. */
  weighs: PromptBytes;
}

const NO_TOOLS: HatteraTools = { listed: [], waiting: [], bytes: 0 };
const measured = new Map<string, HatteraTools>();
const MEASURED_MAX = 64;
/** What makes no difference to the list: who and where, and the turn's key. */
const NOT_THE_LIST = new Set(["OMB_HARNESS_URL", "OMB_THREAD_ID", "OMB_COMMS_TOKEN", "OMB_TURN_DEPTH", "ELECTRON_RUN_AS_NODE"]);

/** Hattera's tools as the process with this environment lists them, weighed. */
export function hatteraTools(env: Record<string, string>): HatteraTools {
  const key = JSON.stringify(Object.entries(env).filter(([name]) => !NOT_THE_LIST.has(name)).sort());
  const known = measured.get(key);
  if (known) return known;
  const profile = catalogProfileFromEnv(env);
  const all = availableTools(profile);
  const shown = listedTools(all, shownFrom(profile));
  const names = new Set(shown.map((tool) => tool.name));
  const listed = shown.map((tool) => ({ name: tool.name, bytes: Buffer.byteLength(JSON.stringify(tool), "utf8") }));
  const tools = { listed, waiting: all.filter((tool) => !names.has(tool.name)).map((tool) => tool.name), bytes: listed.reduce((sum, tool) => sum + tool.bytes, 0) };
  if (measured.size >= MEASURED_MAX) measured.delete(measured.keys().next().value!);
  measured.set(key, tools);
  return tools;
}

function mountedText(mounted: Mounted, tools: HatteraTools): Partial<Record<MountedSection, string>> {
  const agents = Boolean(mounted.agents);
  const shown = new Set(agents ? tools.listed.map((tool) => packOfTool(tool.name)) : []);
  // An owner may have chosen some tools of a pack only.
  const has = new Set([...tools.listed.map((tool) => tool.name), ...tools.waiting]);
  const said = (text: string) => (has.size ? withoutMissingTools(text, (name) => has.has(name)) : text);
  return {
    computer: computerPrompt(mounted.computer ?? null),
    mcp: customMcpPrompt([...(mounted.servers ?? [])]),
    browser: mounted.browser ? BUILT_IN_BROWSER_SYSTEM_PROMPT : "",
    data: mounted.data ? BUILT_IN_DATA_SYSTEM_PROMPT : "",
    threads: agents && mounted.threads ? said(THREADS_PROMPT) : "",
    recall: agents && mounted.recall ? said(SESSION_SEARCH_SYSTEM_PROMPT) : "",
    ...Object.fromEntries(Object.entries(PACK_SECTIONS).flatMap(([pack, section]) => shown.has(pack as PackId) ? [[section, said(PACKS[pack as PackId].rules!)]] : [])),
  };
}

/** Everything of Hattera's in one request. Pure, but for remembering how much
 * a list of tools weighs. */
export function turnRequest({ identity, instructions, mounted, given, pinned }: TurnRequestInput): TurnRequest {
  const tools = mounted.tools?.env ? hatteraTools(mounted.tools.env) : NO_TOOLS;
  const texts: Partial<Record<SectionId, string>> = { ...mountedText(mounted, tools), ...given };
  const parts = SECTIONS.map(([id, label]) => ({ id, label, text: texts[id] ?? "" }));
  const built = buildSystemPrompt(identity, instructions, pinned ? pinned(parts) : parts);
  return {
    ...built,
    tools,
    weighs: {
      stable: Buffer.byteLength(built.stable),
      volatile: Buffer.byteLength(built.volatile),
      tools: tools.bytes,
      ...stableFingerprint(built),
    },
  };
}
