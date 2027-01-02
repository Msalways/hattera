// The stable/volatile prompt split, shared by the drivers that deliver it.
// The stable half is everything that must stay byte-identical for a
// provider's cached prefix (or a spawned CLI's session contract) to
// survive; the volatile half (the sections in VOLATILE_SECTIONS,
// system-prompt.ts) legitimately changes mid-conversation and reaches the
// model inside the turn that changed it, after the cacheable prefix.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DATA_DIR } from "../config.ts";
import { writeFileAtomic } from "../atomic.ts";
import type { SendTurnInput, VolatilePart } from "../contracts.ts";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export const isToldParts = (value: unknown): value is ToldParts =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((print) => typeof print === "string");

/** The halves of a turn's system prompt. The stable half is null for a
 * legacy single-block turn, so callers keep their pre-split behaviour. */
export interface PromptHalves {
  stable: string | null;
  volatile: string;
}

/** Read the split off a turn. Both halves must be present: a driver that
 * receives only the unsplit system field was called through a path that
 * never split it. */
export function promptHalves(
  turn: Pick<SendTurnInput, "system" | "systemStable" | "systemVolatile">,
): PromptHalves {
  const { systemStable, systemVolatile } = turn;
  if (typeof systemStable !== "string" || typeof systemVolatile !== "string") {
    return { stable: null, volatile: "" };
  }
  return { stable: systemStable, volatile: systemVolatile };
}

export const VOLATILE_CONTEXT_NOTE_PREFIX =
  "Context from Hattera updated since this conversation started; it replaces any earlier copy:";

export const VOLATILE_CONTEXT_CLEARED_NOTE =
  "The Hattera context notes from earlier in this conversation have been cleared; the standing instructions still apply.";

/** What a conversation was told of each section, by section id: a short hash,
 * and the words it began with. The sections stand in the instructions without
 * a name, so a section that is gone or replaced is pointed at by those. */
export type ToldParts = Readonly<Record<string, string>>;
const OPENING_CHARS = 60;
const openingOf = (told: string): string => told.slice(HASH_CHARS + 1);
const HASH_CHARS = 16;

/** Describes the message it rides with, so it is told on every such turn. */
const MENTIONS = "mentions";

export const toldParts = (parts: readonly VolatilePart[]): ToldParts =>
  Object.fromEntries(parts.filter((part) => part.text.trim()).map((part) => [part.id, `${digest(part.text.trim()).slice(0, HASH_CHARS)} ${part.text.trim().split("\n", 1)[0]!.slice(0, OPENING_CHARS).trim()}`]));

/** What to tell a conversation that holds `told` already: the sections that
 * are new or changed, and the ids of those that are gone. Everything else
 * still stands where it was said, and saying it again costs the same as new
 * text. Null when the sections, or what was told of them, are not known: then
 * the half goes whole. `mentionTurn`: SendTurnInput.mentionTurn. */
export function changedParts(parts: readonly VolatilePart[] | undefined, told: ToldParts | undefined, mentionTurn = false): { changed: VolatilePart[]; gone: string[] } | null {
  if (!parts || !told) return null;
  const now = toldParts(parts);
  return {
    changed: parts.filter((part) => now[part.id] !== undefined && (told[part.id] !== now[part.id] || (mentionTurn && part.id === MENTIONS))),
    gone: Object.keys(told).filter((id) => now[id] === undefined),
  };
}

export const CHANGED_PARTS_NOTE = "Only these parts of the context from Hattera changed. Each replaces its earlier copy; the other parts still stand:";

/** changedParts in words, or null when the half goes whole: it is not known
 * what was told, or nothing of it is left. */
export function changedPartsText(parts: readonly VolatilePart[] | undefined, told: ToldParts | undefined, mentionTurn = false): string | null {
  const found = changedParts(parts, told, mentionTurn);
  if (!found || Object.keys(told!).length === 0) return null;
  const { changed, gone } = found;
  const held = parts!.filter((part) => part.text.trim()).length - changed.length;
  if (held <= 0 || (!changed.length && !gone.length) || gone.some((id) => !openingOf(told![id]!))) return null;
  const now = toldParts(parts!);
  const began = (id: string) => openingOf(told![id] ?? "");
  // Known by its opening words where those are still the same.
  const replaces = (id: string) => (began(id) && began(id) !== openingOf(now[id]!) ? ` (in place of what began "${began(id)}")` : "");
  return [CHANGED_PARTS_NOTE, ...changed.map((part) => `[${part.label}]${replaces(part.id)}\n${part.text.trim()}`),
    ...(gone.length ? [`No longer true, and nothing takes its place: ${gone.map((id) => `what began "${began(id)}"`).join("; ")}.`] : [])].join("\n\n");
}

/** The labelled block that carries a changed volatile half inside a user
 * turn. A half that is empty and always was needs no note; one that was
 * cleared announces the removal so the model stops relying on it. */
export function volatileContextNote(volatile: string, hadVolatile: boolean): string {
  const text = volatile.trim();
  if (text) return VOLATILE_CONTEXT_NOTE_PREFIX + "\n\n" + text;
  return hadVolatile ? VOLATILE_CONTEXT_CLEARED_NOTE : "";
}

/** A conversation goes on with instructions made afresh (LaunchPrompts): notes
 * told in it earlier stand later in it than those, and would be taken for the
 * newer word. */
export const FRESH_INSTRUCTIONS_NOTE = "The instructions at the start of this conversation were renewed just now. They hold over every earlier note about changes to them.";

/** Prepend a delivered note to the turn text: the one composition shape
 * every split-aware driver uses. */
export function withContextNote(note: string, text: string): string {
  if (!note) return text;
  return text ? note + "\n\n" + text : note;
}

/** The instructions a conversation's process was launched with, for an engine
 * that takes them at launch and nowhere else (Claude Code). */
export interface LaunchPrompt {
  sessionId: string;
  /** what has to be unchanged for the same bytes to be right, and of any use */
  sameFor: string;
  system: string;
  /** the volatile half as it stands inside `system` */
  volatile: string;
  /** the volatile half the conversation was told last */
  told: string;
  /** the sections of `volatile`, and of `told`, when the turn named them */
  parts?: ToldParts;
  toldParts?: ToldParts;
  /** The conversation has yet to hear that these instructions are newer than
   * the notes told in it before (FRESH_INSTRUCTIONS_NOTE). */
  renewed?: boolean;
  /** A note about changes was told in the conversation since its instructions
   * were last made or said to be newer. */
  noted?: boolean;
  usedAt: number;
}

/** A provider keeps a cached prefix for an hour at most. After that nothing is
 * saved by old instructions, so the next process gets fresh ones. */
export const LAUNCH_PROMPT_REUSE_MS = 55 * 60_000;

/** The contract above, for those engines. The other drivers keep the volatile
 * half out of the instructions from the start; these engines get it in them,
 * where it survives a compaction. So the next process on the same conversation
 * has to start from the same bytes: the provider's cached prefix is tools, then
 * instructions, then messages, and one changed note in the instructions makes
 * it store the whole conversation again. The driver sends what changed with
 * the turn's message, when `volatile` differs from `told`. */
export class LaunchPrompts {
  private readonly kept = new Map<string, LaunchPrompt>();
  /** By key, the conversation known to hold no note that new instructions
   * would have to overrule. Outlives `kept`; one not known here may hold one. */
  private readonly withoutNotes = new Map<string, string>();

  /** What to launch the next process with: the last launch's own instructions
   * (`again`) when it resumes that conversation, soon enough and with nothing
   * lasting changed, else the turn's. A turn without the split has nothing to
   * tell a note by, and always gets its own. */
  next(
    key: string,
    turn: Pick<SendTurnInput, "system" | "systemStable" | "systemVolatile" | "systemVolatileParts">,
    session: { id: string; resumed: boolean; sameFor: string },
    now = Date.now(),
  ): { launch: LaunchPrompt; again: boolean } {
    for (const [other, launch] of this.kept) if (now - launch.usedAt >= LAUNCH_PROMPT_REUSE_MS) this.kept.delete(other);
    const { stable, volatile } = promptHalves(turn);
    const sameFor = JSON.stringify([stable, session.sameFor]);
    const before = this.kept.get(key);
    if (before && stable !== null && session.resumed && before.sessionId === session.id && before.sameFor === sameFor) return { launch: before, again: true };
    const parts = turn.systemVolatileParts ? toldParts(turn.systemVolatileParts) : undefined;
    return { launch: { sessionId: session.id, sameFor, system: turn.system ?? "", volatile, told: volatile, ...(parts ? { parts, toldParts: parts } : {}), ...(session.resumed && stable !== null && this.withoutNotes.get(key) !== session.id ? { renewed: true } : {}), usedAt: now }, again: false };
  }

  /** The engine took a turn on these instructions. */
  used(key: string, launch: LaunchPrompt, sessionId: string, now = Date.now()): void {
    launch.sessionId = sessionId;
    launch.usedAt = now;
    this.kept.set(key, launch);
    if (launch.noted || launch.renewed) this.withoutNotes.delete(key);
    else this.withoutNotes.set(key, sessionId);
  }
}

/** Fingerprints of the halves a durable native session last carried. */
export interface PromptSplitReceipt {
  stable: string;
  volatile: string;
  /** What was told of each section; absent when the turn did not name them. */
  parts?: ToldParts;
  /** Turns delivered since the full prompt last rode. Re-anchor
   * bookkeeping; absent on receipts written before the counter existed. */
  turnsSinceFull?: number;
  /** Last reported context size, for compaction detection; absent on
   * receipts written before it existed. */
  lastUsed?: number;
  /** Highest reported context size since the last detected compaction. */
  peakUsed?: number;
}

const EMPTY_FINGERPRINT = digest("");

export function promptSplitFingerprints(stable: string, volatile: string): PromptSplitReceipt {
  return { stable: digest(stable), volatile: digest(volatile) };
}

const receiptPath = (scope: string, key: string) =>
  join(DATA_DIR, "prompt-split", digest(JSON.stringify([scope, key])) + ".json");

/** Which halves a native session (an ACP session id, a pi session file)
 * last carried. Unknown - never tracked, or tracked before this file
 * existed - reads as null, and the caller re-delivers the full prompt
 * once. */
export function readPromptSplitReceipt(scope: string, key: string): PromptSplitReceipt | null {
  try {
    const raw = JSON.parse(readFileSync(receiptPath(scope, key), "utf8")) as unknown;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const record = raw as { stable?: unknown; volatile?: unknown; parts?: unknown; turnsSinceFull?: unknown; lastUsed?: unknown; peakUsed?: unknown };
      if (typeof record.stable === "string" && typeof record.volatile === "string") {
        return {
          stable: record.stable,
          volatile: record.volatile,
          ...(isToldParts(record.parts) ? { parts: record.parts } : {}),
          ...(typeof record.turnsSinceFull === "number" ? { turnsSinceFull: record.turnsSinceFull } : {}),
          ...(typeof record.lastUsed === "number" && record.lastUsed > 0 ? { lastUsed: record.lastUsed } : {}),
          ...(typeof record.peakUsed === "number" && record.peakUsed > 0 ? { peakUsed: record.peakUsed } : {}),
        };
      }
    }
  } catch {
    /* a missing or corrupt receipt is simply unknown */
  }
  return null;
}

export function writePromptSplitReceipt(scope: string, key: string, receipt: PromptSplitReceipt): void {
  mkdirSync(join(DATA_DIR, "prompt-split"), { recursive: true });
  writeFileAtomic(receiptPath(scope, key), JSON.stringify(receipt), { mode: 0o600 });
}

/** Drop a session's receipt: its history was rewritten (pi compaction
 * summarizes older messages), so what it last carried is unknown and the
 * next turn re-delivers the full prompt. A missing receipt already reads
 * as unknown, so deleting one is always safe. */
export function deletePromptSplitReceipt(scope: string, key: string): void {
  try {
    rmSync(receiptPath(scope, key));
  } catch {
    /* a missing receipt is already unknown */
  }
}

/** Compose the prompt for a session that persists its own history (ACP
 * agents, pi): the full system block rides only when this native session
 * has not carried it - or carried a different one, which re-delivers the
 * current copy the way a pre-split turn always did - and a changed
 * volatile half rides as a labelled note. Otherwise the turn text goes
 * through bare, so an ordinary memory write neither appends a second copy
 * of the prompt to the session nor re-prices its cached prefix.
 * perTurnVolatile marks a turn whose volatile half describes this very
 * turn (a mention): its note is delivered even when the text is unchanged.
 * reAnchorAfterTurns, when positive, re-sends the full prompt after that
 * many consecutive bare turns: a session that rewrites its own history
 * without an observable event (an older pi, a missed compaction) still
 * gets its standing instructions back within a bounded number of turns. */
export function splitSessionPrompt(
  stable: string,
  volatile: string,
  previous: PromptSplitReceipt | null,
  fullSystem: string | undefined,
  text: string,
  perTurnVolatile = false,
  reAnchorAfterTurns = 0,
  parts?: readonly VolatilePart[],
): { text: string; receipt: PromptSplitReceipt } {
  const fingerprints: PromptSplitReceipt = { ...promptSplitFingerprints(stable, volatile), ...(parts ? { parts: toldParts(parts) } : {}) };
  // Legacy receipts predate the turn counter; count them from zero.
  const turnsSinceFull = typeof previous?.turnsSinceFull === "number" ? previous.turnsSinceFull : 0;
  const reAnchor = reAnchorAfterTurns > 0 && previous !== null && turnsSinceFull >= reAnchorAfterTurns;
  if (previous === null || previous.stable !== fingerprints.stable || reAnchor) {
    return { text: fullSystem ? fullSystem + "\n\n" + text : text, receipt: { ...fingerprints, turnsSinceFull: 0 } };
  }
  const note = previous.volatile === fingerprints.volatile && !perTurnVolatile
    ? ""
    : changedPartsText(parts, previous.parts, perTurnVolatile) ?? volatileContextNote(volatile, previous.volatile !== EMPTY_FINGERPRINT);
  return { text: withContextNote(note, text), receipt: { ...fingerprints, turnsSinceFull: turnsSinceFull + 1 } };
}
