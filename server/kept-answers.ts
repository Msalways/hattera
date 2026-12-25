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
// - records go when the level of their bot or conversation is lowered, when
//   the conversation starts over or is deleted, and with the bot.
//
// In memory: a restart forgets them, as the card says. Everything that reads
// or changes a record goes through this class, so saving them is one change.
//
// An option the agent keeps itself is listed too, as something Hattera cannot
// remove. Clearing one only stops Hattera from repeating it.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ApprovalMode } from "../shared/approval-mode.ts";
import type { AllowScope, LastingAllow } from "../shared/lasting-allow.ts";
import { isOutboundTool } from "../shared/outbound.ts";
import { isLowerLevel } from "./auto-approve.ts";
import type { NewDecisionRow } from "./decision-log.ts";
import { redactSecretsInText } from "./redact.ts";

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
  /** Another name the engine gives the tool, when `tool` is only its kind. */
  alsoNamed?: string;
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
  used: boolean;
  unlogged: number;
  last: AskedAction;
  timer?: ReturnType<typeof setTimeout>;
}

export interface KeptAnswersHost {
  /** The level this bot has in this conversation now; "gone" when either was
   * deleted; null when it cannot be told. */
  levelOf(botId: string, threadId: string): ApprovalMode | "gone" | null;
  log(row: NewDecisionRow): void;
}

/** Repeated uses of one kept answer are counted into one row per this long. */
const LOG_EVERY_MS = 60_000;

const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
/** Anything that can make one shell line run more than the one command, or
 * send its output somewhere: such a line is always asked about. */
export const NOT_ONE_COMMAND = /[;&|<>`$()\r\n]/;

/** The path with its links followed, for a file that may not exist yet. */
function landing(path: string): string {
  const missing: string[] = [];
  for (let at = path; ; at = dirname(at)) {
    try {
      return join(realpathSync(at), ...missing);
    } catch {
      if (dirname(at) === at) return path;
      missing.unshift(basename(at));
    }
  }
}

function editsVisibleFileIn(folder: string, input: Record<string, unknown>): boolean {
  const named = input.file_path ?? input.notebook_path;
  if (typeof named !== "string" || !named || named.includes("\0")) return false;
  const inside = relative(landing(folder), landing(resolve(folder, named)));
  return Boolean(inside) && !isAbsolute(inside) && !inside.split(sep).some((part) => part.startsWith("."));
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

/** A request that sends something on the owner's behalf. A second name counts
 * only when it is a tool's name: a command line is not one. */
function isSend(asked: Pick<AskedAction, "tool" | "alsoNamed">): boolean {
  return isOutboundTool(asked.tool) || (/^[\w.-]+$/.test(asked.alsoNamed ?? "") && isOutboundTool(asked.alsoNamed!));
}

export class KeptAnswers {
  private readonly entries = new Map<string, Entry>();
  private host: KeptAnswersHost | null = null;

  /** The server says what the store cannot know. Without it (a driver on its
   * own, a test) answers are kept and used the same, and nothing is logged. */
  bind(host: KeptAnswersHost): void {
    this.host = host;
  }

  /** The store as one engine's driver sees it. */
  forEngine(engine: string) {
    const mayUse = (turn: AskingTurn, asked: AskedAction) => turn.guestConfined !== true && !isSend(asked);
    const held = (turn: AskingTurn) => [...this.entries.values()].filter(({ answer }) =>
      answer.engine === engine && answer.threadId === turn.threadId && answer.botId === (turn.botId ?? null));
    return {
      /** Of the lasting choices a card could offer, the ones it may. */
      offers: (turn: AskingTurn, asked: AskedAction, choices: LastingAllow[]): LastingAllow[] => (mayUse(turn, asked) ? choices : []),
      /** File what the owner picked. `match` ties it to requests with that key. */
      keep: (turn: AskingTurn, asked: AskedAction, picked: LastingAllow, requestId: string, match?: string): void => {
        if (!mayUse(turn, asked)) return;
        const same = held(turn).find(({ answer }) => answer.active && answer.match === match && JSON.stringify(answer.covers) === JSON.stringify(picked.scope));
        if (same) return;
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
        this.entries.set(answer.id, { answer, level: level === "gone" ? null : level, used: false, unlogged: 0, last: asked });
      },
      /** The kept answer that covers this request, if one does. */
      covering: (turn: AskingTurn, asked: AskedAction): KeptAnswer | null =>
        mayUse(turn, asked)
          ? held(turn).find(({ answer }) => answer.active &&
            (answer.match === undefined ? scopeCovers(answer.covers, asked) : asked.keys.includes(answer.match)))?.answer ?? null
          : null,
      /** A kept answer answered this request. `requestId`: a card that was
       * already waiting for it. */
      used: (answer: KeptAnswer, asked: AskedAction, requestId?: string): void => this.noteUse(answer.id, asked, requestId),
      /** The engine's session starts from nothing. */
      startOver: (turn: AskingTurn): void => { for (const entry of held(turn)) this.end(entry); },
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

  /** The bot is gone, and with it every record of it. */
  forgetBot(botId: string): void {
    for (const entry of this.entries.values()) {
      if (entry.answer.botId !== botId) continue;
      this.end(entry);
      this.entries.delete(entry.answer.id);
    }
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
    if (entry.timer) return;
    entry.timer = setTimeout(() => this.flush(entry), LOG_EVERY_MS);
    entry.timer.unref?.();
  }

  private flush(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = undefined;
    if (!entry.unlogged) return;
    this.write(entry, entry.last, entry.unlogged);
    entry.unlogged = 0;
  }

  private write({ answer }: Entry, asked: AskedAction, uses: number, requestId?: string): void {
    this.host?.log({
      threadId: answer.threadId,
      ...(answer.botId !== null ? { botId: answer.botId } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      tool: asked.tool, summary: asked.summary, decision: "auto-approved", source: "kept-answer", rule: answer.id,
      reach: { covers: answer.covers, lasts: answer.lasts }, uses,
    });
  }
}

export type EngineKeptAnswers = ReturnType<KeptAnswers["forEngine"]>;
