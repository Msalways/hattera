// The one place Hattera keeps a lasting yes for a tool request. A driver keeps
// none of its own: it asks here before it shows a card, and files here what
// the owner picked on one. So every kept answer can be listed, removed,
// cleared and logged (Settings, Always allowed; the decision log).
//
// A record is held by one bot in one conversation on one engine, never by the
// conversation alone: a room's members share a thread, not each other's
// answers. It says only that a covered request need not ask again; it gives
// the bot no reach it did not have.
//
// Rules of the store, so that no driver has to remember them:
// - a guest's turn neither uses nor leaves a kept answer;
// - a send on the owner's behalf is never answered from here, nor offered a
//   lasting choice (the outbound guard decides sends);
// - a request whose tool cannot be named gets no lasting choice;
// - no kept answer, of any kind, answers a request that the data-folder guard
//   does not call free (lead-review/data-folder.ts). `lastingYes` asks the
//   guard first, before anything looks at a record, so a new kind is behind it
//   too. The commands an owner saved for a bot go through the same function;
//   they are a setting the owner manages, for every conversation of the bot, and
//   not an answer to one card, so they have their own list (command-allowlist.ts);
// - the guard reads a command in any form and under any tool's name
//   (tool-summary.ts toolInputCommands). A command it cannot read, or a shell
//   tool with none it can find, is not covered. It is judged from the folder the
//   engine started in and from every folder its input names, in any field;
// - a request with a protected path anywhere in its texts is not covered either:
//   an absolute path, or one from the home folder, also inside code or a longer
//   text. This does not catch a path that is put together when the text runs,
//   nor a relative one inside such a text, nor one written inside such a text
//   with quotes or backslashes within it, with a wildcard, or as an address;
// - a yes for a folder never reaches out of it or to a hidden file;
// - a yes for a tool whose input carries the path as data (a file tool's exact
//   action, edits in a folder, an option the agent keeps for one of these)
//   claims what Hattera can check: this is that file, this is inside that
//   folder. It keeps the place as it was when the card was made (`placesOf`)
//   and counts only while it is the same;
// - a yes for a shell command, exact or by its first words, claims nothing about
//   where the command's effects land: the program decides that, and the bot may
//   change a script it was allowed to run. What bounds it is who it was given to
//   (this bot, this conversation, this engine), its text, the folder it was
//   given in (the exact command and a prefix, as for a saved command), and the
//   guard. It is tied to no place its words name;
// - a yes for a connection's tool is for the connection as it was. It is asked
//   for again only when the request may be for a connection that is new or
//   another since the yes (connectionsOf), whichever engine asked;
// - records go when the level of their bot or conversation is lowered, when
//   the conversation is rewound or deleted, when the bot leaves the room, and
//   with the bot. An engine's process ending or starting ends none: "in this
//   conversation" is about the conversation, and no driver decides it.
//
// In memory: a restart forgets them, as the card says. Everything that reads
// or changes a record goes through this class, so saving them is one change.
//
// Where a yes for a folder asks again although the file is in it, because the
// file cannot be shown to be:
// - a relative path. No request says which folder the agent is working in, and
//   where it was started is not that. A working folder may come back into this
//   check only from the engine's own protocol for the session, never from a
//   tool's input, which the agent writes;
// - on Windows, a path without its drive, "/c/work/a.ts" included;
// - a folder that is a whole disk or share, or was deleted and made again, also
//   by a switch of branch or a build;
// - a disk that was mounted again and got another device number;
// - a volume that gives files no identity, or whose names on disk cannot be read;
// - a second way to the same folder that the system does not report as the
//   same path: a Linux bind mount, /System/Volumes/Data on macOS;
// - a file with a second name (a hard link).
// A file tool's exact action asks again for the same reasons, and when its file
// was replaced by another.
// Every kind asks where the guard reads more than there is to fear:
// - most commands of a bot that works in a folder with Hattera's own inside,
//   such as the home folder;
// - in a project, a move to a folder only a variable names, and a tool's
//   relative path;
// - in a bot's own folder, loops and commands put into other commands.
//
// What approves without a card and does not come through `lastingYes`:
// - a bot's always-allow for contacting another bot (peer-approval.ts), its
//   connected-app grants and its daily allowance for sends: no local file;
// - tools an engine is started with as allowed (the drivers), and options the
//   agent keeps: no request about them reaches Hattera.
// A file tool that an agent labels as a command is guarded, but its file is not
// kept as a place.
//
// An option the agent keeps itself is listed too, as something Hattera cannot
// remove. Clearing one only stops Hattera from repeating it. Those are saved
// (AgentHeldFile), because the agent does not forget them when Hattera restarts.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { ApprovalMode } from "../shared/approval-mode.ts";
import type { AllowScope, LastingAllow } from "../shared/lasting-allow.ts";
import { SHELL_TOOLS } from "../shared/destructive-command.ts";
import { isOutboundTool, outboundCallsIn } from "../shared/outbound.ts";
import { writeFileAtomic } from "./atomic.ts";
import { isLowerLevel } from "./auto-approve.ts";
import { connectionIdentity } from "./connections/types.ts";
import type { McpServerSpec } from "./contracts.ts";
import type { NewDecisionRow } from "./decision-log.ts";
import { resolvePhysical, type DataFolderGuard, type Landed, type ResolveFs } from "./lead-review/data-folder.ts";
import { landsFree } from "./lead-review/hard-stops.ts";
import { redactSecretsInText } from "./redact.ts";
import { sameCommandFolder } from "../shared/command-allowlist.ts";
import { toolInputCommands, FOLDER_FIELD, MAX_PATHS_IN_TEXT, pathsInText, toolInputPaths, toolInputTexts, withoutCommands } from "./tool-summary.ts";
import { pathOnDisk, type PathSystem } from "./workspaces/real-path.ts";

/** The turn that asks (a SendTurnInput fits). */
export interface AskingTurn {
  threadId: string;
  botId?: string;
  guestConfined?: boolean;
  /** The bot's own connections, as the engine was given them for this turn. */
  integrations?: { custom?: Record<string, McpServerSpec> };
}

export interface AskedAction {
  tool: string;
  input: Record<string, unknown>;
  /** Paths the request names outside `input`, or that only the driver can tell. */
  paths?: readonly string[];
  /** The folder the engine was started in for this turn: where a command runs.
   * It places nothing else: an agent moves, so a file is never read from it. */
  folder?: string;
  /** What identifies this request exactly, for answers kept against it. */
  keys: readonly string[];
  /** The names in the request, when `tool` is only its kind or a label (an ACP
   * agent, acp/tool-name.ts). null: nothing in it names the tool. */
  names?: readonly string[] | null;
  /** The MCP server the tool is on, where the driver knows it for certain;
   * null when it knows that the request is for none. */
  server?: string | null;
  /** The request in one line, as its card shows it. */
  summary: string;
}

export interface KeptAnswer {
  id: string;
  botId: string | null;
  threadId: string;
  engine: string;
  covers: AllowScope;
  lasts: LastingAllow["lasts"];
  /** Set: only a request with this key is covered. Unset: the scope decides. */
  match?: string;
  /** The request the owner was answering. */
  given: { at: number; requestId: string; tool: string; summary: string };
  heldBy: "hattera" | "agent";
  /** False on an agent-held one Hattera no longer repeats. */
  active: boolean;
}

interface Entry {
  answer: KeptAnswer;
  /** The level it was last seen under; null when nobody can say. */
  level: ApprovalMode | null;
  /** The places the yes names, as they were on its card; null when they could
   * not be told, and then a yes that names one covers nothing. */
  seen: SeenPlace[] | null;
  /** The folder its request came from (AskedAction.folder). */
  folder: string | undefined;
  /** What it hangs on (connectionsOf). */
  connections: Connections;
  used: boolean;
  unlogged: number;
  last: AskedAction;
  /** The distinct actions among the unlogged uses. */
  actions: Set<string>;
  timer?: ReturnType<typeof setTimeout>;
}

export interface KeptAnswersHost {
  /** The level this bot has in this conversation now; "gone" when either was
   * deleted; null when it cannot be told. */
  levelOf(botId: string, threadId: string): ApprovalMode | "gone" | null;
  /** What tells whether a path is in one of Hattera's own folders. */
  folders(botId: string, threadId: string): DataFolderGuard;
  /** What this connection is now (connectionIdentity), as this bot's engine
   * would be given it; undefined when the bot does not have it. */
  connectionNow(name: string, botId: string): string | undefined;
  log(row: NewDecisionRow): void;
}

/** Repeated uses of one kept answer are counted into one row per this long. */
const LOG_EVERY_MS = 60_000;
/** Distinct actions one such row names; the rest are counted. */
const LOG_ACTIONS = 20;
/** Where the counting itself stops, so a runaway loop cannot fill memory. */
const COUNTED_ACTIONS = 5_000;

/** The connections a request may be for, by name, with what each is. */
interface Connections {
  /** The request says which one. Otherwise it may be for any of them. */
  certain: boolean;
  of: ReadonlyMap<string, string>;
}
const NO_CONNECTIONS: Connections = { certain: true, of: new Map() };
/** In place of what it is: a server the bot was not given as a connection. */
const NOT_GIVEN = "";

/** The server a tool's input names, as a tool that reads from any server has it. */
function serverInInput(input: Record<string, unknown>): string | undefined {
  return [input.server, input.server_name, input.serverName].find((name): name is string => typeof name === "string" && name !== "");
}

/** The connections whose tool a request may be for, as its turn was given them.
 * The driver may know which one, or that it is none; a tool's full name
 * (mcp__server__tool) says it, and so does the input of an engine's own tool.
 * A request with only a kind and a label does not: it may be for any of them. */
function connectionsOf(turn: AskingTurn, { tool, names, server, input }: Pick<AskedAction, "tool" | "names" | "server" | "input">): Connections {
  if (server === null) return NO_CONNECTIONS;
  const given = Object.entries(turn.integrations?.custom ?? {});
  const what = (some: typeof given) => new Map(some.map(([name, spec]) => [name, connectionIdentity(spec)]));
  if (server === undefined && names !== undefined) return { certain: false, of: what(given) };
  const inName = server === undefined ? /^mcp__(.+?)__/.exec(tool)?.[1] : undefined;
  const named = server ?? inName ?? serverInInput(input);
  if (named === undefined) return NO_CONNECTIONS;
  const of = what(given.filter(([name]) => (inName !== undefined ? tool.startsWith(`mcp__${name}__`) : name === named)));
  return { certain: true, of: of.size ? of : new Map([[named, NOT_GIVEN]]) };
}

/** Whether a yes given for `kept` is for a request that may be for `now`: each
 * of those was there, and was the same. One that is missing now does no harm. */
const countsFor = (kept: Connections, now: Connections): boolean =>
  [...now.of].every(([name, identity]) => kept.of.get(name) === identity);

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
/** Anything that can make one shell line run more than the one command, or
 * send its output somewhere: such a line is always asked about. */
export const NOT_ONE_COMMAND = /[;&|<>`$()\r\n]/;

/** Whether a path says by itself where it is. On Windows "\a.ts" does not (it
 * is on whichever drive a program is on), nor does "D:a.ts" (it is in whatever
 * folder a program last used on that drive). */
const placed = (path: string, platform: NodeJS.Platform) =>
  platform === "win32" ? win32.isAbsolute(path) && !/^[\\/]$/.test(win32.parse(path).root) : posix.isAbsolute(path);

/** The file an edit names, as an absolute path not yet resolved; null when it
 * is not one that can be placed for certain: a relative one is in whatever
 * folder the agent works in, which nothing here knows. */
function editedPath(input: Record<string, unknown>, platform = process.platform): string | null {
  const named = input.file_path ?? input.notebook_path;
  // some tools expand "~", others make a folder of that name
  if (typeof named !== "string" || !named || /^~|[\0\r\n]/.test(named)) return null;
  // as named, not resolved: ".." after a link must be walked, not cancelled out
  return placed(named, platform) ? named : null;
}

/** Names Windows opens as a device from any folder, whatever extension follows. */
const DEVICE = /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9\u00b9\u00b2\u00b3]) *(?:\.|$)/i;

/** A landed path by the names on disk: what is there as the system spells it,
 * what is not there yet as written. null when a name cannot be established. */
function onDisk(landed: Landed, system: PathSystem | undefined, platform: NodeJS.Platform): { root: string; names: string[] } | null {
  const paths = platform === "win32" ? win32 : posix;
  const split = (path: string) => {
    const { root } = paths.parse(path);
    return { root, names: path.slice(root.length).split(platform === "win32" ? /[\\/]+/ : /\/+/).filter(Boolean) };
  };
  const { root, names } = split(landed.path);
  // Windows drops a dot or a space at the end of a name, and ":" names a part
  // of a file: the name written is not the name of what is opened
  if (platform === "win32" && names.some((name) => /[. ]$|:/.test(name) || DEVICE.test(name))) return null;
  // ids has one entry for the root, then one for each name that is there
  const there = landed.ids.length - 1;
  try {
    const real = split(pathOnDisk(paths.join(root, ...names.slice(0, there)), system));
    return { root: platform === "win32" ? real.root.toLowerCase() : real.root, names: [...real.names, ...names.slice(there)] };
  } catch {
    return null;
  }
}

type Disk = { fs: ResolveFs; system: PathSystem };

/** Where a path leads now; null when that cannot be told for certain. */
function look(path: string, disk?: Disk) {
  const platform = disk?.system.platform ?? process.platform;
  if (!placed(path, platform)) return null;
  const landed = resolvePhysical(path, disk?.fs, platform);
  if ("unknown" in landed) return null;
  const at = onDisk(landed, disk?.system, platform);
  return at && { landed, at };
}

/** A place as a card showed it. */
interface SeenPlace {
  /** As the request or the choice wrote it: looked up again at each use. */
  named: string;
  /** Its path on disk. */
  at: { root: string; names: string[] };
  /** The identity of what is there, or of the nearest folder that is, and how
   * many names down the path that one is. */
  id: string;
  depth: number;
}

function seePlace(named: string): SeenPlace | null {
  const now = look(named);
  if (!now) return null;
  const { landed, at } = now;
  const depth = landed.ids.length - 1;
  return { named, at, depth, id: landed.ids[depth]! };
}

/** The place is still the one that was seen. */
function stillThere({ named, at, id, depth }: SeenPlace): boolean {
  const now = look(named);
  return now !== null && now.landed.ids[depth] === id && JSON.stringify(now.at) === JSON.stringify(at);
}

/** A folder by its identity and its path on disk; null for one that cannot be
 * told for certain, and for a whole disk. */
function seenFolder(folder: string, disk?: Disk): { id: string; root: string; names: string[] } | null {
  const now = look(folder, disk);
  if (!now || !now.landed.exists || now.landed.file || now.landed.ids.length < 2 || !now.at.names.length) return null;
  return { id: now.landed.ids[now.landed.ids.length - 1]!, ...now.at };
}

/** The folder a choice is for, by its path on disk: what a card must name when
 * the engine named a link to it. As written when that cannot be told. */
function realFolder(folder: string): string {
  const at = look(folder)?.at;
  if (!at) return folder;
  return (process.platform === "win32" ? win32 : posix).join(at.root.replace(/^[a-z]:/, (drive) => drive.toUpperCase()), ...at.names);
}

const isFolder = (path: string): boolean => {
  const landed = resolvePhysical(path);
  return "ids" in landed && landed.exists && !landed.file;
};
const isShell = (tool: string) => SHELL_TOOLS.has(tool.replace(/^mcp__.*?__/, "").toLowerCase());
/** Tools whose input holds a file's text, which is not to be read as paths. */
const FILE_TOOLS = new Set([...EDIT_TOOLS, "Read"]);
/** Every path the request names; any text that reads as one, unless the tool's
 * path has a field of its own. */
const pathsOf = ({ tool, input, paths }: AskedAction): string[] =>
  [...new Set([...(toolInputPaths(withoutCommands(input), FILE_TOOLS.has(tool) ? tool : "mcp__") ?? []), ...(paths ?? [])])];

/** Whether a yes of this kind can be for a place, and not only for a tool, a
 * command or a site wherever it is used. */
function namesPlace(scope: AllowScope): boolean {
  switch (scope.kind) {
    case "folder-edits": case "action": case "agent": return true;
    case "tool": case "command-prefix": case "site": return false;
  }
}

/** The places a yes is for, as they are now; null when one cannot be told. A
 * shell command has none: what it touches is not in its input. */
function placesOf(scope: AllowScope, asked: AskedAction): SeenPlace[] | null {
  if (!namesPlace(scope)) return [];
  if (scope.kind === "folder-edits") {
    const folder = seenFolder(scope.folder) && seePlace(scope.folder);
    return folder ? [folder] : null;
  }
  const places = isShell(asked.tool) ? [] : pathsOf(asked).map(seePlace);
  return places.includes(null) ? null : places.filter((place) => place !== null);
}

/** The edit lands on a visible file under the folder, every link followed. A
 * path any part of which cannot be placed is not covered, nor is a file with
 * a second name (a hard link), which may be a file somewhere else. A folder
 * that is a whole disk covers nothing.
 *
 * Inside takes two things: the folder's identity on the way to the file, and
 * the folder's path on disk at the start of the file's. Neither is enough: two
 * folders may share an id, and a path as written may name another folder.
 * Both paths are compared by their names on disk, because one folder has
 * several spellings (its case, a Windows short name such as RUNNER~1). Hidden
 * is decided by those names too: a short name does not show the dot.
 * `disk`: a test's own system. */
export function editsVisibleFileIn(folder: string, input: Record<string, unknown>, disk?: Disk): boolean {
  const platform = disk?.system.platform ?? process.platform;
  const path = editedPath(input, platform);
  const outer = path === null ? null : seenFolder(folder, disk);
  if (path === null || outer === null) return false;
  const file = resolvePhysical(path, disk?.fs, platform);
  if ("unknown" in file || file.nlink > 1 || !file.ids.includes(outer.id)) return false;
  const inner = onDisk(file, disk?.system, platform);
  if (!inner || outer.root !== inner.root || !outer.names.every((name, index) => name === inner.names[index])) return false;
  const inside = inner.names.slice(outer.names.length);
  return inside.length > 0 && !inside.some((name) => name.startsWith("."));
}

/** Whether a lasting yes of this scope answers this action. Leaving the
 * sandbox is its own request and no scope covers it. */
export function scopeCovers(scope: AllowScope, asked: Pick<AskedAction, "tool" | "input">): boolean {
  if (asked.input.dangerouslyDisableSandbox === true) return false;
  switch (scope.kind) {
    case "tool": return asked.tool === scope.tool;
    case "command-prefix": {
      const command = asked.tool === "Bash" && typeof asked.input.command === "string" ? asked.input.command.trim() : "";
      return !NOT_ONE_COMMAND.test(command) && (command === scope.prefix || command.startsWith(`${scope.prefix} `));
    }
    case "site": {
      if (asked.tool !== "WebFetch" || typeof asked.input.url !== "string") return false;
      try {
        return new URL(asked.input.url).hostname === scope.host;
      } catch {
        return false;
      }
    }
    case "folder-edits": return EDIT_TOOLS.has(asked.tool) && editsVisibleFileIn(scope.folder, asked.input);
    // the exact action is matched by its key, and an agent's option is the agent's
    case "action": case "agent": return false;
  }
}

/** A request that sends something on the owner's behalf, by any of its names
 * or by the app calls inside it. */
function isSend(asked: Pick<AskedAction, "tool" | "names" | "input">): boolean {
  return (asked.names ?? [asked.tool]).some((name) =>
    // an app's meta tool is judged by the calls it carries, by its bare name
    isOutboundTool(name) || outboundCallsIn(name.split("__").at(-1)!, asked.input).length > 0);
}

/** The agent-held records on disk: what an agent keeps outlives a restart of
 * Hattera, so its line in Settings must too. A damaged file is left as it is
 * and reads as unreadable. */
export class AgentHeldFile {
  readonly readable: boolean = true;
  readonly saved: KeptAnswer[] = [];
  private readonly filename: string;

  constructor(filename: string) {
    this.filename = filename;
    try {
      const stored: unknown = JSON.parse(readFileSync(filename, "utf8"));
      const { version, answers } = stored as { version?: unknown; answers?: unknown };
      if (version !== 1 || !Array.isArray(answers) || !answers.every(isAgentHeld)) throw new Error("Invalid store.");
      this.saved = answers;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.readable = false;
    }
  }

  save(answers: KeptAnswer[]): void {
    if (!this.readable) return;
    try {
      writeFileAtomic(this.filename, JSON.stringify({ version: 1, answers }), { mode: 0o600 });
    } catch {
      console.error("[kept-answers] Could not save what an agent keeps.");
    }
  }
}

function isAgentHeld(value: unknown): value is KeptAnswer {
  const answer = value as Partial<KeptAnswer> | null;
  return typeof answer === "object" && answer !== null && typeof answer.id === "string" && typeof answer.threadId === "string" &&
    (answer.botId === null || typeof answer.botId === "string") && typeof answer.engine === "string" && answer.heldBy === "agent" &&
    answer.lasts === "agent" && answer.covers?.kind === "agent" && (answer.covers.label === undefined || typeof answer.covers.label === "string") &&
    typeof answer.given?.at === "number" && typeof answer.given.tool === "string" && typeof answer.given.summary === "string";
}

/** The places a yes is for are still the ones the person saw. */
const applies = ({ answer, seen }: Entry): boolean => !namesPlace(answer.covers) || (seen !== null && seen.every(stillThere));

/** The request comes from the folder a yes for a command was given in. A yes for
 * a whole tool, or for what is no command, has none. */
const fromItsFolder = ({ answer, folder }: Entry, asked: AskedAction): boolean =>
  answer.covers.kind === "tool" || answer.covers.kind === "folder-edits" || toolInputCommands(asked.input)?.length === 0 ||
  sameCommandFolder(folder, asked.folder);

export class KeptAnswers {
  private readonly entries = new Map<string, Entry>();
  private host: KeptAnswersHost | null = null;
  private readonly file: AgentHeldFile | undefined;
  /** The places of each choice offered, when its card was made: what the
   * person saw. Each card's choices are objects of its own. */
  private readonly shown = new WeakMap<LastingAllow, SeenPlace[] | null>();

  constructor(file?: AgentHeldFile) {
    this.file = file;
    // listed again, not repeated: Hattera's own part ended with the restart
    for (const answer of file?.saved ?? []) this.add({ ...answer, active: false }, null);
  }

  /** False when the saved agent-held records could not be read. */
  get readable(): boolean {
    return this.file?.readable ?? true;
  }

  private add(answer: KeptAnswer, level: ApprovalMode | null, last?: AskedAction, seen: SeenPlace[] | null = null, connections: Connections = NO_CONNECTIONS): void {
    this.entries.set(answer.id, { answer, level, seen, connections, folder: last?.folder, used: false, unlogged: 0, actions: new Set(),
      last: last ?? { tool: answer.given.tool, input: {}, keys: [], summary: answer.given.summary } });
  }

  private saveAgentHeld(): void {
    this.file?.save([...this.entries.values()].map(({ answer }) => answer).filter((answer) => answer.heldBy === "agent"));
  }

  /** The server says what the store cannot know. Without it (a driver on its
   * own, a test) answers are kept and used the same, and nothing is logged. */
  bind(host: KeptAnswersHost): void {
    this.host = host;
  }

  /** The store as one engine's driver sees it. */
  forEngine(engine: string) {
    const mayUse = (turn: AskingTurn, asked: AskedAction) => 
      turn.guestConfined !== true && asked.names !== null && !isSend(asked);
    const guardFor = (turn: AskingTurn) => {
      const { host } = this;
      return host ? () => (turn.botId === undefined ? null : host.folders(turn.botId, turn.threadId)) : undefined;
    };
    /** An engine that asks for a folder itself names no file: then the whole
     * folder must be free, and hold nothing that is not. */
    const folderLandsWell = (turn: AskingTurn, asked: AskedAction, scope: AllowScope): boolean =>
      scope.kind !== "folder-edits" || !this.host || editedPath(asked.input) !== null ||
      (turn.botId !== undefined && this.host.folders(turn.botId, turn.threadId).place(scope.folder, { write: true, contains: true }) === "free");
    /** What the agent keeps itself is only listed, wherever it leads. */
    const mayKeep = (turn: AskingTurn, asked: AskedAction, scope: AllowScope) =>
      mayUse(turn, asked) && (scope.kind === "agent" || (guardAllows(asked, guardFor(turn)) && folderLandsWell(turn, asked, scope)));
    const held = (turn: AskingTurn) => [...this.entries.values()].filter(({ answer }) =>
      answer.engine === engine && answer.threadId === turn.threadId && answer.botId === (turn.botId ?? null));
    return {
      /** Of the lasting choices a card could offer, the ones it may, with a
       * folder by its path on disk. What is offered is remembered as it is now,
       * so give `keep` the very choice the person picked. */
      offers: (turn: AskingTurn, asked: AskedAction, choices: LastingAllow[]): LastingAllow[] => {
        const folders = new Set<string>();
        return choices.flatMap((choice) => {
          if (!mayKeep(turn, asked, choice.scope)) return [];
          const { scope } = choice;
          const offered: LastingAllow = { ...choice, ...(carriesCommand(asked) ? { forCommand: true as const } : {}), scope: scope.kind === "folder-edits" ? { ...scope, folder: realFolder(scope.folder) } : scope };
          const words = JSON.stringify(offered.scope);
          if (scope.kind === "folder-edits" && folders.has(words)) return [];
          folders.add(words);
          this.shown.set(offered, placesOf(scope, asked));
          return [offered];
        });
      },
      /** File what the owner picked. `match` ties it to requests with that key. */
      keep: (turn: AskingTurn, asked: AskedAction, picked: LastingAllow, requestId: string, match?: string): void => {
        if (!mayKeep(turn, asked, picked.scope)) return;
        // a choice no card offered was for nothing anybody saw
        const seen = this.shown.get(picked) ?? null;
        // a folder by the name it was asked for: a link to it may lead elsewhere now
        const wordsOf = (scope: AllowScope, places: SeenPlace[] | null) => JSON.stringify(scope.kind === "folder-edits" && places ? { ...scope, folder: places[0]!.named } : scope);
        let connections = connectionsOf(turn, asked);
        // For what is not there any more it would never count. What an agent
        // holds is listed all the same, as not repeated.
        const { botId: by } = turn;
        const outdated = by !== undefined && [...connections.of].some(([name, was]) => this.outdated(connections.certain, name, was, by));
        if (outdated && picked.lasts !== "agent") return;
        const same = held(turn).find((entry) => entry.answer.active && entry.answer.match === match && fromItsFolder(entry, asked) && wordsOf(entry.answer.covers, entry.seen) === wordsOf(picked.scope, seen));
        if (same && (!namesPlace(picked.scope) || JSON.stringify(same.seen) === JSON.stringify(seen))) {
          if (countsFor(same.connections, connections)) return;
          // the same yes for another connection as well: one answer for both
          connections = { ...connections, of: new Map([...same.connections.of, ...connections.of]) };
        }
        // a yes for what was there before is replaced, not kept beside
        if (same) {
          this.flush(same);
          this.entries.delete(same.answer.id);
        }
        // the same agent option picked again replaces the one no longer used
        for (const old of held(turn)) if (!old.answer.active && old.answer.match === match) this.entries.delete(old.answer.id);
        const botId = turn.botId ?? null;
        const level = botId === null ? null : this.host?.levelOf(botId, turn.threadId) ?? null;
        const answer: KeptAnswer = {
          id: randomUUID(), botId, threadId: turn.threadId, engine, covers: picked.scope, lasts: picked.lasts,
          ...(match !== undefined ? { match } : {}),
          given: { at: Date.now(), requestId, tool: asked.tool, summary: redactSecretsInText(asked.summary).slice(0, 200) },
          heldBy: picked.lasts === "agent" ? "agent" : "hattera", active: !outdated,
        };
        this.add(answer, level === "gone" ? null : level, asked, seen, connections);
        if (answer.heldBy === "agent") this.saveAgentHeld();
      },
      /** The kept answer that covers this request, if one does. */
      covering: (turn: AskingTurn, asked: AskedAction): KeptAnswer | null =>
        mayUse(turn, asked)
          ? lastingYes(asked, guardFor(turn), () => held(turn).find((entry) => entry.answer.active &&
            (entry.answer.match === undefined ? scopeCovers(entry.answer.covers, asked) : asked.keys.includes(entry.answer.match)) &&
            countsFor(entry.connections, connectionsOf(turn, asked)) &&
            fromItsFolder(entry, asked) && applies(entry) && folderLandsWell(turn, asked, entry.answer.covers))?.answer ?? null)
          : null,
      /** A kept answer answered this request. `requestId`: a card that was
       * already waiting for it. */
      used: (answer: KeptAnswer, asked: AskedAction, requestId?: string): void => this.noteUse(answer.id, asked, requestId),
      endTurn: (turn: AskingTurn): void => { for (const entry of held(turn)) if (entry.answer.lasts === "turn") this.end(entry); },
    };
  }

  /** `applies`: false once the place it was given for is gone or another. What
   * the agent holds is the agent's to say. */
  list(): Array<KeptAnswer & { applies: boolean }> {
    return [...this.entries.values()].map((entry) => ({ ...structuredClone(entry.answer), applies: entry.answer.heldBy === "agent" || applies(entry) }));
  }

  /** Remove one the owner no longer wants. False when there is none, or when
   * the agent holds it: Hattera cannot take that back. */
  remove(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry || entry.answer.heldBy === "agent") return false;
    this.end(entry);
    return true;
  }

  /** Something about bots, rooms or conversations changed: drop what a
   * lowered level or a deleted conversation no longer allows. */
  levelsChanged(): void {
    for (const entry of this.entries.values()) {
      const { botId, threadId } = entry.answer;
      const now = botId === null ? null : this.host?.levelOf(botId, threadId) ?? null;
      if (now === null) continue;
      if (now === "gone" || (entry.level !== null && isLowerLevel(entry.level, now))) this.end(entry);
      if (now !== "gone") entry.level = now;
    }
  }

  /** Whether a yes for a connection as it `was` can no longer count. One that
   * may be for any connection goes on without this one, so only another in its
   * place ends it. */
  private outdated(certain: boolean, name: string, was: string, botId: string): boolean {
    if (!this.host || was === NOT_GIVEN) return false;
    const now = this.host.connectionNow(name, botId);
    return now === undefined ? certain : now !== was;
  }

  /** A connection was edited, removed, switched off or on, or signed in to
   * anew: what was allowed for its tools was allowed for what it was. */
  connectionChanged(name: string): void {
    let agents = false;
    for (const entry of this.entries.values()) {
      const { answer: { botId, heldBy }, connections: { certain, of } } = entry;
      const was = of.get(name);
      if (was === undefined || (botId !== null && !this.outdated(certain, name, was, botId))) continue;
      const others = new Map([...of].filter(([other]) => other !== name));
      if (certain && others.size) {
        entry.connections = { certain, of: others };
        continue;
      }
      agents ||= heldBy === "agent";
      this.end(entry);
    }
    if (agents) this.saveAgentHeld();
  }

  /** The conversation was taken back to an earlier point: what was allowed on
   * the way that is gone is not carried over. */
  startOver(botId: string, threadId: string): void {
    for (const entry of this.entries.values()) {
      if (entry.answer.botId === botId && entry.answer.threadId === threadId) this.end(entry);
    }
  }

  /** Write every use still being counted, before the server stops. */
  flushLog(): void {
    for (const entry of this.entries.values()) this.flush(entry);
  }

  /** The bot is gone, and with it every record of it. */
  forgetBot(botId: string): void {
    for (const entry of this.entries.values()) {
      if (entry.answer.botId !== botId) continue;
      this.end(entry);
      this.entries.delete(entry.answer.id);
    }
    this.saveAgentHeld();
  }

  /** Stop using an answer. One the agent holds stays listed. */
  private end(entry: Entry): void {
    this.flush(entry);
    if (entry.answer.heldBy === "agent") entry.answer.active = false;
    else this.entries.delete(entry.answer.id);
  }

  /** The first use is written at once, and so is every waiting card. Later
   * uses are counted into one row a minute, so a loop cannot flood the log
   * and no use goes uncounted. */
  private noteUse(id: string, asked: AskedAction, requestId?: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (requestId !== undefined || !entry.used) {
      entry.used = true;
      this.write(entry, asked, 1, requestId);
      return;
    }
    entry.unlogged += 1;
    entry.last = asked;
    if (entry.actions.size < COUNTED_ACTIONS) entry.actions.add(asked.summary.slice(0, 200));
    if (entry.timer) return;
    entry.timer = setTimeout(() => this.flush(entry), LOG_EVERY_MS);
    entry.timer.unref?.();
  }

  private flush(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    if (!entry.unlogged) return;
    const distinct = [...entry.actions];
    this.write(entry, entry.last, entry.unlogged, undefined, { named: distinct.slice(0, LOG_ACTIONS), more: Math.max(0, distinct.length - LOG_ACTIONS) });
    entry.unlogged = 0;
    entry.actions.clear();
  }

  private write({ answer }: Entry, asked: AskedAction, uses: number, requestId?: string, actions?: NewDecisionRow["actions"]): void {
    this.host?.log({
      threadId: answer.threadId,
      ...(answer.botId !== null ? { botId: answer.botId } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      tool: asked.tool, summary: asked.summary, decision: "auto-approved", source: "kept-answer", rule: answer.id,
      reach: { covers: answer.covers, lasts: answer.lasts }, uses, ...(actions ? { actions } : {}),
    });
  }
}

/** A path as written from a folder, or from home. */
const from = (path: string, folder: string, home: string): string =>
  /^~(?:[\\/]|$)/.test(path) ? `${home}${path.slice(1)}` : placed(path, process.platform) ? path : `${folder}/${path}`;

/** The folders a command's input says it may run in, whatever the field: every
 * text that is an existing folder, and any field that is there to name one. */
const foldersNamed = (texts: ReadonlyArray<{ field: string; text: string }>, folder: string, home: string): string[] =>
  [...new Set(texts.filter(({ text }) => text !== "" && text.length <= 4_096 && !/[\0\r\n]/.test(text))
    .map(({ field, text }) => ({ field, path: from(text, folder, home) }))
    .filter(({ field, path }) => FOLDER_FIELD.test(field) || isFolder(path)).map(({ path }) => path))];

/** Whether a protected path stands anywhere in these texts. Only "protected"
 * counts: most of what looks like a path in a text is none. A request with too
 * many to look at counts as naming one. */
function namesProtected(texts: readonly string[], dataFolders: DataFolderGuard): boolean {
  const paths = new Set(texts.flatMap((text) => pathsInText(text, dataFolders.home, dataFolders.platform)));
  return paths.size > MAX_PATHS_IN_TEXT || [...paths].some((path) => dataFolders.place(path) === "protected");
}

/** Whether a request carries a command, which decides itself what it does. */
export const carriesCommand = (asked: Pick<AskedAction, "tool" | "input">): boolean =>
  isShell(asked.tool) || toolInputCommands(asked.input)?.length !== 0;

/** Whether the data-folder guard calls everything a request names free: the
 * lead review's own check of where it lands. `guard` answers null when it
 * cannot be told whose folders to guard; undefined is a driver on its own, with
 * no server around it. */
export function guardAllows(asked: AskedAction, guard: (() => DataFolderGuard | null) | undefined): boolean {
  if (!guard) return true;
  const [dataFolders, commands, paths] = [guard(), toolInputCommands(asked.input), pathsOf(asked)];
  if (dataFolders === null || commands === null || (isShell(asked.tool) && !commands.length)) return false;
  const { folder } = asked;
  if (commands.length && folder === undefined) return false;
  const texts = toolInputTexts(asked.input);
  if (namesProtected(texts.map(({ text }) => text), dataFolders)) return false;
  const folders = commands.length ? [folder!, ...foldersNamed(texts, folder!, dataFolders.home)] : [];
  return commands.every((command) => folders.every((cwd) => landsFree({ tool: "command", summary: command, command, cwd, dataFolders }))) &&
    // a relative one that is a folder to run in was judged as that
    paths.every((path) => folders.includes(from(path, folder ?? "", dataFolders.home)) || landsFree({ tool: isShell(asked.tool) ? "other" : asked.tool, summary: asked.summary, paths: [path], dataFolders }));
}

/** The one way any lasting yes answers a request: the guard first, then
 * `find`, which looks for the yes. */
export function lastingYes<T>(asked: AskedAction, guard: (() => DataFolderGuard | null) | undefined, find: () => T | null): T | null {
  return guardAllows(asked, guard) ? find() : null;
}

export type EngineKeptAnswers = ReturnType<KeptAnswers["forEngine"]>;
