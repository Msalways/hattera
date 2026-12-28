// The turns that are running, on disk, and what becomes of the ones a
// restart cuts off (a quit, an update, a crash, a power cut).
//
// Hattera keeps "busy" in memory, so after a restart nothing else can tell
// that a turn was running. This is the one place that knows: every turn, in a
// chat, a room, delegated work or a routine, is noted here when it starts and
// struck out when it ends. What is left at an orderly stop or at the next
// start was cut off, and both do the same with it:
//
// - a call whose answer never came says that its outcome is not known;
// - the conversation says that the turn was cut off, unless something goes on
//   with that turn (room-handoffs.ts, routing/reconcile.ts), which says so
//   itself;
// - the bot's next turn there is told which calls those were, once;
// - Needs you lists it until the person saw it or wrote there, unless they
//   are told already (a failed routine, the bot that asked for the work, an
//   open card).
//
// Nothing here sends anything again.
import { readFileSync } from "node:fs";
import { z } from "zod";

import { failedTurnCause, failedTurnTool } from "../shared/failed-turn.ts";
import { writeFileAtomic } from "./atomic.ts";
import { escapeNotes } from "./peer-provenance.ts";
import type { Message } from "./store.ts";

/** The row a cut turn ends on (shared/failed-turn.ts). */
export const TURN_CUT = "turn interrupted — Hattera restarted";
/** What a call without an answer says to a client that shows only words. */
export const OUTCOME_UNKNOWN = "Hattera stopped before the answer came. This may or may not have been carried out.";

const MAX_NAMED_CALLS = 12;
const MAX_INPUT_CHARS = 240;

const turnSchema = z.object({
  threadId: z.string(),
  botId: z.string(),
  startedAt: z.number(),
  /** Another bot waits for this turn's result and hears how it ended. */
  asked: z.boolean().optional(),
  /** The wait for a delegated turn's end, kept for the bot that asked. */
  watch: z.record(z.string(), z.unknown()).optional(),
});
const cutSchema = turnSchema.extend({
  /** When it was found cut. */
  cutAt: z.number(),
  /** The rows of the calls whose answer never came. */
  calls: z.array(z.string()),
  /** The bot's next turn here still has to be told. */
  owed: z.boolean(),
  /** The person still has to see it. */
  open: z.boolean(),
  /** Whether something goes on with the turn; undefined until the next start knows. */
  goesOn: z.boolean().optional(),
});
const fileSchema = z.object({ running: z.array(turnSchema), cut: z.array(cutSchema) });

type RunningTurn = z.infer<typeof turnSchema>;
export type CutTurn = z.infer<typeof cutSchema>;

/** What becomes of a cut turn, as the rest of Hattera knows it. */
export interface CutFate {
  /** Something goes on with this turn and says so in the conversation. */
  goesOn: boolean;
  /** The conversation already says why it ended. */
  said: boolean;
  /** The person hears of it in another way. */
  told: boolean;
}

export interface CutTurnHooks {
  /** The conversation still exists with this bot in it. */
  exists(turn: { threadId: string; botId: string }): boolean;
  messages(threadId: string): readonly Message[];
  patch(threadId: string, messageId: string, tool: NonNullable<Message["tool"]>): void;
  /** Adds a row in this bot's name. */
  append(turn: { threadId: string; botId: string }, tool: NonNullable<Message["tool"]>): void;
  /** What a turn that starts is for: who waits for it. */
  about(threadId: string, botId: string): Pick<RunningTurn, "asked" | "watch">;
  /** Null while it cannot be known yet: at a stop, for a turn the next start
   * may go on with. */
  fate(turn: CutTurn, stopping: boolean): CutFate | null;
  /** The person has a card to answer in this conversation. */
  openCard(threadId: string): boolean;
  /** What the person still has to see changed. */
  changed(): void;
  now?: () => number;
}

export class CutTurns {
  private readonly file: string;
  private readonly hooks: CutTurnHooks;
  private readonly running = new Map<string, RunningTurn>();
  /** What an earlier process left running, not looked at yet. */
  private readonly left = new Map<string, RunningTurn>();
  private cut: CutTurn[] = [];
  /** The cut turns the running turn of a conversation was told of. */
  private readonly told = new Map<string, CutTurn[]>();
  private closed = false;
  private settled = false;

  constructor(file: string, hooks: CutTurnHooks) {
    this.file = file;
    this.hooks = hooks;
    try {
      const saved = fileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
      for (const turn of saved.running) this.left.set(turn.threadId, turn);
      this.cut = saved.cut;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`cut turns: ${file} could not be read; turns cut off by the last restart are not marked: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private now(): number { return this.hooks.now?.() ?? Date.now(); }

  /** A turn never fails because it could not be noted. */
  private save(): void {
    try {
      writeFileAtomic(this.file, JSON.stringify({ running: [...this.left.values(), ...this.running.values()], cut: this.cut }), { mode: 0o600 });
    } catch (error) {
      console.error(`cut turns: ${this.file} could not be written: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  begin(threadId: string, botId: string): void {
    if (this.closed) return;
    const left = this.left.get(threadId);
    if (left) this.cutOff(left, false);
    this.told.delete(threadId);
    this.running.set(threadId, { threadId, botId, startedAt: this.now(), ...this.hooks.about(threadId, botId) });
    this.save();
  }

  /** The running turn got someone who waits for it after it started. */
  asked(threadId: string): void {
    const turn = this.running.get(threadId);
    if (this.closed || !turn) return;
    Object.assign(turn, this.hooks.about(threadId, turn.botId));
    this.save();
  }

  end(threadId: string): void {
    if (this.closed || !this.running.delete(threadId)) return;
    this.save();
  }

  /** An orderly stop: whatever still runs is cut now, before the teardown
   * can write its own end, and what ends after this changes nothing here. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const turns = [...this.running.values()];
    this.running.clear();
    for (const turn of turns) this.cutOff(turn, true);
    this.save();
  }

  /** The next start, once everything that goes on with a cut turn has
   * decided and before anything is dispatched. */
  settle(): void {
    for (const turn of this.left.values()) this.cutOff(turn, false);
    this.cut = this.cut.filter((turn) => this.hooks.exists(turn));
    for (const turn of this.cut) {
      if (turn.goesOn === undefined) this.decide(turn, false);
      if (turn.open && this.hooks.openCard(turn.threadId)) turn.open = false;
    }
    this.settled = true;
    this.tidy();
  }

  private cutOff(turn: RunningTurn, stopping: boolean): void {
    this.left.delete(turn.threadId);
    if (!this.hooks.exists(turn)) return;
    const record: CutTurn = { ...turn, cutAt: this.now(), calls: [], owed: true, open: false };
    for (const message of this.rows(record)) {
      const tool = message.tool!;
      if (tool.ok !== undefined) continue;
      // Only a call an engine made can have done something; any other row
      // without an end is a line that showed a wait.
      if (!tool.itemId) { this.hooks.patch(turn.threadId, message.id, { ...tool, ok: true }); continue; }
      record.calls.push(message.id);
      this.hooks.patch(turn.threadId, message.id, { ...tool, ok: false, outcomeUnknown: true, output: OUTCOME_UNKNOWN });
    }
    this.cut.push(record);
    this.decide(record, stopping);
  }

  private decide(turn: CutTurn, stopping: boolean): void {
    const fate = this.hooks.fate(turn, stopping);
    if (!fate) return;
    turn.goesOn = fate.goesOn;
    turn.open = !fate.goesOn && !fate.told && !turn.asked;
    if (fate.goesOn || fate.said) return;
    const last = this.hooks.messages(turn.threadId).at(-1)?.tool;
    if (last && failedTurnCause(last.name) === TURN_CUT) return;
    this.hooks.append(turn, failedTurnTool(TURN_CUT));
  }

  /** The rows with a tool that this turn wrote. */
  private rows(turn: RunningTurn & { cutAt?: number }): Message[] {
    return this.hooks.messages(turn.threadId).filter((message) => message.tool && message.kind === "activity"
      && message.at >= turn.startedAt && message.at <= (turn.cutAt ?? Infinity) && (!message.from || message.from.botId === turn.botId));
  }

  /** A record goes once the bot was told, the person has seen it and nobody
   * waits for its result. */
  private tidy(): void {
    this.cut = this.cut.filter((turn) => turn.owed || turn.open || turn.watch);
    this.save();
    this.hooks.changed();
  }

  /** What this bot's next turn here opens with, "" when no turn of it was
   * cut. It is said again until a turn that carried it ends well. */
  note(threadId: string, botId: string): string {
    const turns = this.cut.filter((turn) => turn.owed && turn.threadId === threadId && turn.botId === botId);
    if (!turns.length) return "";
    this.told.set(threadId, turns);
    const unknown: Message[] = [];
    const finished = new Map<string, number>();
    for (const turn of turns) {
      for (const message of this.rows(turn)) {
        const tool = message.tool!;
        if (!tool.itemId) continue;
        if (turn.calls.includes(message.id) && tool.ok !== true) unknown.push(message);
        else finished.set(tool.name, (finished.get(tool.name) ?? 0) + 1);
      }
    }
    // Whatever goes on with a turn opens with what a restart means for it.
    const cut = turns.every((turn) => turn.goesOn) ? "" : "Hattera restarted while your previous turn here was running and cut it off before it ended. Check what it already did before you repeat any of it.";
    const calls = unknown.length ? [
      `${unknown.length === 1 ? "The answer to this call never came, so it" : "The answers to these calls never came, so each of them"} may or may not have been carried out:`,
      ...unknown.slice(0, MAX_NAMED_CALLS).map((message) => `- ${callLine(message.tool!)}`),
      ...(unknown.length > MAX_NAMED_CALLS ? [`- and ${unknown.length - MAX_NAMED_CALLS} more`] : []),
      "Look whether it took effect before you do it again. If you cannot find out, say so instead of doing it a second time.",
    ].join("\n") : "";
    const names = [...finished].map(([name, count]) => count > 1 ? `${name} (${count} times)` : name);
    const done = names.length ? `Calls of that turn that did get an answer: ${names.slice(0, MAX_NAMED_CALLS).join(", ")}${names.length > MAX_NAMED_CALLS ? ` and ${names.length - MAX_NAMED_CALLS} more` : ""}. Do not repeat them without a reason.` : "";
    if (!cut && !calls) return "";
    return `[${escapeNotes([cut, calls, done].filter(Boolean).join("\n"))}]`;
  }

  /** The turn running here ended well: the bot has read its note. */
  read(threadId: string): void {
    const turns = this.told.get(threadId);
    if (this.closed || !turns) return;
    this.told.delete(threadId);
    for (const turn of turns) turn.owed = false;
    this.tidy();
  }

  /** The person wrote in this conversation. The words the start itself puts
   * back there are from before the cut. */
  answered(threadId: string): void {
    if (!this.settled) return;
    this.dismiss((turn) => turn.threadId === threadId);
  }

  /** The person has seen this one in Needs you. */
  seen(turn: Pick<CutTurn, "threadId" | "botId" | "cutAt">): void {
    this.dismiss((cut) => cut.threadId === turn.threadId && cut.botId === turn.botId && cut.cutAt === turn.cutAt);
  }

  private dismiss(match: (turn: CutTurn) => boolean): void {
    const turns = this.cut.filter((turn) => turn.open && match(turn));
    if (!turns.length) return;
    for (const turn of turns) turn.open = false;
    this.tidy();
  }

  /** What the person still has to see, with the calls of unknown outcome. */
  open(): Array<Pick<CutTurn, "threadId" | "botId" | "cutAt"> & { calls: string[] }> {
    return this.cut.filter((turn) => turn.open).map(({ threadId, botId, cutAt, calls }) => ({ threadId, botId, cutAt,
      calls: this.hooks.messages(threadId).filter((message) => calls.includes(message.id) && message.tool?.ok !== true).map((message) => callLine(message.tool!)) }));
  }

  /** This stop cut the turn that is waited for, so the next start reports
   * it; what the teardown makes of that turn is not its end. */
  keepsWait(threadId: string): boolean {
    return this.closed && this.cut.some((turn) => turn.threadId === threadId && turn.watch);
  }

  /** The waits a restart cut, each handed out once. */
  takeWaits(): CutTurn[] {
    const waits = this.cut.filter((turn) => turn.watch).map((turn) => ({ ...turn }));
    if (!waits.length) return waits;
    for (const turn of this.cut) delete turn.watch;
    this.tidy();
    return waits;
  }
}

/** One call in one line: its name and what it acted on. */
function callLine(tool: NonNullable<Message["tool"]>): string {
  const what = (tool.summary && tool.summary !== tool.name ? tool.summary : tool.input ?? "").replace(/\s+/g, " ").trim();
  return what ? `${tool.name}: ${what.length > MAX_INPUT_CHARS ? `${what.slice(0, MAX_INPUT_CHARS - 1)}…` : what}` : tool.name;
}

/** Who speaks in which room conversation, noted as running turns. */
export class NotedSpeakers<Speaker extends { botId: string }> extends Map<string, Speaker> {
  private readonly turns: Pick<CutTurns, "begin" | "end">;
  constructor(turns: Pick<CutTurns, "begin" | "end">) {
    super();
    this.turns = turns;
  }
  override set(threadId: string, speaker: Speaker): this {
    super.set(threadId, speaker);
    this.turns.begin(threadId, speaker.botId);
    return this;
  }
  override delete(threadId: string): boolean {
    const had = super.delete(threadId);
    if (had) this.turns.end(threadId);
    return had;
  }
}
