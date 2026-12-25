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
// - a yes for a folder never reaches out of it, to a hidden file, or into
//   Hattera's own folders;
// - a yes for a folder is for the folder the person saw: once another one is in
//   its place, it asks again;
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
// - a folder that is a whole disk or share, or was deleted and made again;
// - a volume that gives files no identity, or whose names on disk cannot be read;
// - a second way to the same folder that the system does not report as the
//   same path: a Linux bind mount, /System/Volumes/Data on macOS;
// - a file with a second name (a hard link).
//
// An option the agent keeps itself is listed too, as something Hattera cannot
// remove. Clearing one only stops Hattera from repeating it. Those are saved
// (AgentHeldFile), because the agent does not forget them when Hattera restarts.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { posix, win32 } from "node:path";
import type { ApprovalMode } from "../shared/approval-mode.ts";
import type { AllowScope, LastingAllow } from "../shared/lasting-allow.ts";
import { isOutboundTool, outboundCallsIn } from "../shared/outbound.ts";
import { writeFileAtomic } from "./atomic.ts";
import { isLowerLevel } from "./auto-approve.ts";
import type { NewDecisionRow } from "./decision-log.ts";
import { resolvePhysical, type Landed, type ResolveFs } from "./lead-review/data-folder.ts";
import { redactSecretsInText } from "./redact.ts";
import { pathOnDisk, type PathSystem } from "./workspaces/real-path.ts";

/** The turn that asks (a SendTurnInput fits). */
export interface AskingTurn {
  threadId: string;
  botId?: string;
  guestConfined?: boolean;
}

export interface AskedAction {
  tool: string;
  input: Record<string, unknown>;
  /** What identifies this request exactly, for answers kept against it. */
  keys: readonly string[];
  /** The names in the request, when `tool` is only its kind or a label (an ACP
   * agent, acp/tool-name.ts). null: nothing in it names the tool. */
  names?: readonly string[] | null;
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
  /** The folder a yes for one was given for; null when it could not be told,
   * and then nothing is covered. */
  folder: SeenFolder | null;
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
  /** Whether a path is in one of Hattera's own folders, or cannot be placed.
   * `holds`: also a folder that has one of them inside. */
  protects(botId: string | null, threadId: string, path: string, holds: boolean): boolean;
  log(row: NewDecisionRow): void;
}

/** Repeated uses of one kept answer are counted into one row per this long. */
const LOG_EVERY_MS = 60_000;
/** Distinct actions one such row names; the rest are counted. */
const LOG_ACTIONS = 20;
/** Where the counting itself stops, so a runaway loop cannot fill memory. */
const COUNTED_ACTIONS = 5_000;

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

/** A folder as it is now: its identity and its path on disk. */
interface SeenFolder {
  id: string;
  root: string;
  names: string[];
}
type Disk = { fs: ResolveFs; system: PathSystem };

/** null for one that cannot be told for certain, and for a whole disk. */
function seenFolder(folder: string, disk?: Disk): SeenFolder | null {
  const platform = disk?.system.platform ?? process.platform;
  if (!placed(folder, platform)) return null;
  const landed = resolvePhysical(folder, disk?.fs, platform);
  if ("unknown" in landed || !landed.exists || landed.file || landed.ids.length < 2) return null;
  const at = onDisk(landed, disk?.system, platform);
  return at?.names.length ? { id: landed.ids[landed.ids.length - 1]!, ...at } : null;
}
const folderOf = (scope: AllowScope) => (scope.kind === "folder-edits" ? seenFolder(scope.folder) : null);
const sameFolder = (a: SeenFolder | null, b: SeenFolder | null) => JSON.stringify(a) === JSON.stringify(b);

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

export class KeptAnswers {
  private readonly entries = new Map<string, Entry>();
  private host: KeptAnswersHost | null = null;
  private readonly file: AgentHeldFile | undefined;
  /** The folder of each choice when its card was made: what the person saw. */
  private readonly shown = new WeakMap<LastingAllow, SeenFolder | null>();

  constructor(file?: AgentHeldFile) {
    this.file = file;
    // listed again, not repeated: Hattera's own part ended with the restart
    for (const answer of file?.saved ?? []) this.add({ ...answer, active: false }, null);
  }

  /** False when the saved agent-held records could not be read. */
  get readable(): boolean {
    return this.file?.readable ?? true;
  }

  private add(answer: KeptAnswer, level: ApprovalMode | null, last?: AskedAction, folder: SeenFolder | null = null): void {
    this.entries.set(answer.id, { answer, level, folder, used: false, unlogged: 0, actions: new Set(),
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
    /** Hattera's own folders are never part of a yes for a folder. */
    const reachesOwn = (turn: AskingTurn, asked: AskedAction, scope: AllowScope): boolean => {
      if (scope.kind !== "folder-edits" || !this.host) return false;
      const path = editedPath(asked.input);
      // no file that can be placed (an engine asks for the folder itself): the whole folder counts
      return this.host.protects(turn.botId ?? null, turn.threadId, path ?? scope.folder, path === null);
    };
    const held = (turn: AskingTurn) => [...this.entries.values()].filter(({ answer }) =>
      answer.engine === engine && answer.threadId === turn.threadId && answer.botId === (turn.botId ?? null));
    return {
      /** Of the lasting choices a card could offer, the ones it may. */
      offers: (turn: AskingTurn, asked: AskedAction, choices: LastingAllow[]): LastingAllow[] => {
        const offered = mayUse(turn, asked) ? choices.filter((choice) => !reachesOwn(turn, asked, choice.scope)) : [];
        for (const choice of offered) if (choice.scope.kind === "folder-edits") this.shown.set(choice, folderOf(choice.scope));
        return offered;
      },
      /** File what the owner picked. `match` ties it to requests with that key. */
      keep: (turn: AskingTurn, asked: AskedAction, picked: LastingAllow, requestId: string, match?: string): void => {
        if (!mayUse(turn, asked) || reachesOwn(turn, asked, picked.scope)) return;
        const folder = this.shown.has(picked) ? this.shown.get(picked)! : folderOf(picked.scope);
        const same = held(turn).find(({ answer }) => answer.active && answer.match === match && JSON.stringify(answer.covers) === JSON.stringify(picked.scope));
        if (same && sameFolder(same.folder, folder)) return;
        // a yes for the folder that was there before is replaced, not kept beside
        if (same) this.end(same);
        // the same agent option picked again replaces the one no longer used
        for (const old of held(turn)) if (!old.answer.active && old.answer.match === match) this.entries.delete(old.answer.id);
        const botId = turn.botId ?? null;
        const level = botId === null ? null : this.host?.levelOf(botId, turn.threadId) ?? null;
        const answer: KeptAnswer = {
          id: randomUUID(), botId, threadId: turn.threadId, engine, covers: picked.scope, lasts: picked.lasts,
          ...(match !== undefined ? { match } : {}),
          given: { at: Date.now(), requestId, tool: asked.tool, summary: redactSecretsInText(asked.summary).slice(0, 200) },
          heldBy: picked.lasts === "agent" ? "agent" : "hattera", active: true,
        };
        this.add(answer, level === "gone" ? null : level, asked, folder);
        if (answer.heldBy === "agent") this.saveAgentHeld();
      },
      /** The kept answer that covers this request, if one does. */
      covering: (turn: AskingTurn, asked: AskedAction): KeptAnswer | null =>
        mayUse(turn, asked)
          ? held(turn).find(({ answer, folder }) => answer.active &&
            (answer.covers.kind !== "folder-edits" || (folder !== null && sameFolder(folder, folderOf(answer.covers)))) &&
            (answer.match === undefined ? scopeCovers(answer.covers, asked) : asked.keys.includes(answer.match)) &&
            !reachesOwn(turn, asked, answer.covers))?.answer ?? null
          : null,
      /** A kept answer answered this request. `requestId`: a card that was
       * already waiting for it. */
      used: (answer: KeptAnswer, asked: AskedAction, requestId?: string): void => this.noteUse(answer.id, asked, requestId),
      endTurn: (turn: AskingTurn): void => { for (const entry of held(turn)) if (entry.answer.lasts === "turn") this.end(entry); },
    };
  }

  list(): KeptAnswer[] {
    return [...this.entries.values()].map(({ answer }) => structuredClone(answer));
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

export type EngineKeptAnswers = ReturnType<KeptAnswers["forEngine"]>;
