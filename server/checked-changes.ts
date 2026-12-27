// A bot's lasting change in a turn that is not simply the person's own
// (lasting-changes.ts): saved first, checked, and only then used.
//
// The change is written to its card before anything is asked, marked as not
// in use (`card.aside`). So whatever happens next (a no, a stop, a restart in
// the middle) the old version is the one that runs, and the person finds the
// change where it was asked for. Nobody is waited for and no card is open.
//
// Fixed rules come first and need no model: what only the person may do is
// laid aside at once. Then the one check (change-check.ts). A pass puts the
// change in use through the same service that carries out the person's own
// yes, which refuses when what was compared is no longer what is in use.
import type { AsideReason, ChangeAside } from "../shared/change-aside.ts";
import type { ModelSelection } from "./contracts.ts";
import { redactSecretsInText } from "./redact.ts";
import type { OptionCardData, WireMessage } from "../shared/wire.ts";
import { mixedBy, workOrigin, type RequestMix } from "./peer-provenance.ts";
import { peerName } from "./peer-roster.ts";
import { CHECK_TIMEOUT_MS, checkChange, type ChangeToCheck, type CheckEngine, type LeadingWords } from "./change-check.ts";

/** A change a service saved without using it. */
export interface AsideProposal {
  requestId: string;
  messageId: string;
  title: string;
  summary: string;
  /** The card's text, as the person can open it. */
  detail: string;
  /** Why only the person makes this change, whatever a check would say. */
  personOnly(): AsideReason | null;
  /** The two versions the check compares, as they are saved. */
  change: Omit<ChangeToCheck, "words">;
  /** Other bots whose standing instructions the old version shows. */
  showsInstructionsOf?: readonly string[];
  /** Puts exactly this change in use, or throws and changes nothing. */
  use(): UsedChange | Promise<UsedChange>;
}

export interface UsedChange {
  result?: unknown;
  /** Bots whose default model is a new one now, for the watch on their next
   * run (model-watch.ts). */
  models?: ReadonlyArray<{ botId: string; from: ModelSelection; to: ModelSelection }>;
}

/** The turn a change was asked for in. */
export interface CheckedTurn {
  threadId: string;
  words(): readonly LeadingWords[];
  /** The engine that already read these words, or why none can check. */
  engine(): CheckEngine | AsideReason;
  /** Whether a bot's instructions may be shown to that engine's account. */
  sameAccount(botId: string): boolean;
  /** Throws when the turn is over or may no longer change anything. */
  stillMay(): void;
}

export type CheckedOutcome =
  | ({ state: "applied" } & UsedChange)
  | ({ state: "aside" } & ChangeAside);

export interface ChangeCheckDeps {
  store: {
    messagesFor(threadId: string): ReadonlyArray<{ id: string; card?: OptionCardData }>;
    patchMessage(threadId: string, messageId: string, patch: { card: OptionCardData }): unknown;
  };
  timeoutMs?: number;
}

export function createChangeChecks({ store, timeoutMs = CHECK_TIMEOUT_MS }: ChangeCheckDeps) {
  const cardOf = (threadId: string, messageId: string) => store.messagesFor(threadId).find((message) => message.id === messageId)?.card;

  return async (proposal: AsideProposal, turn: CheckedTurn): Promise<CheckedOutcome> => {
    const { messageId } = proposal;
    const keep = (aside: ChangeAside): CheckedOutcome => {
      const card = cardOf(turn.threadId, messageId);
      // The person may have answered it while it was being checked.
      if (card && !card.answered && !card.expired) store.patchMessage(turn.threadId, messageId, { card: { ...card, dismissed: true, aside } });
      return { state: "aside", ...aside };
    };
    const kept = proposal.personOnly();
    if (kept) return keep({ reason: kept });
    if (proposal.showsInstructionsOf?.some((botId) => !turn.sameAccount(botId))) return keep({ reason: "other-account" });
    const engine = turn.engine();
    if (typeof engine === "string") return keep({ reason: engine });

    const checked = await checkChange({ ...proposal.change, words: turn.words() }, engine, { timeoutMs });
    const answered = cardOf(turn.threadId, messageId)?.answered;
    if (answered) return answered === "allow" ? { state: "applied" } : { state: "aside", reason: "unfinished" };
    if (!checked.passes) return keep(checked.aside);
    // The turn may have been stopped, or words from outside may have come in,
    // while the check ran. The change then stays as it is: not in use.
    try {
      turn.stillMay();
    } catch {
      return keep({ reason: "turn-over" });
    }
    // The fixed rules once more: a level or a price may have changed.
    const nowKept = proposal.personOnly();
    if (nowKept) return keep({ reason: nowKept });
    try {
      return { state: "applied", ...(await proposal.use()) };
    } catch (error) {
      if (cardOf(turn.threadId, messageId)?.expired) return { state: "aside", reason: "changed-since" };
      return keep({ reason: "refused", note: redactSecretsInText(error instanceof Error ? error.message : String(error)).slice(0, 300) });
    }
  };
}

type Line = Pick<WireMessage, "role" | "kind" | "text" | "from" | "peerAsk" | "relayed" | "aside" | "via" | "shared" | "roomRequest" | "tool" | "sender" | "at">;

/** How far back the check looks: the last lines written to the bot, and what
 * other bots said since. Lines written to the bot are never left out or cut,
 * since the one missing could be the "no, stop". */
const LINES_TO_THE_BOT = 4;
const LINES_OF_BOTS = 8;
const BOT_LINE_CHARS = 2_000;

/** The words that led to a change, each with who wrote it, from the stored
 * lines and never from what a line says of itself. They start some lines
 * written to the bot back, since a short answer ("yes, do that")
 * says nothing without what came before it. The asking bot's own lines are
 * left out: its reasons are what the check must not hear. */
export function leadingWords(path: readonly Line[], { botId, room, mix, notThePerson }: {
  botId: string;
  room: boolean;
  /** What else came into the turn while it ran (peer-provenance.ts). */
  mix?: RequestMix;
  /** Lines that stand there like the person's and are not: a routine's
   * prompt, a guest's line. */
  notThePerson?: (line: Line) => boolean;
}): LeadingWords[] {
  // A teammate's report comes back as a row of its own, not as a text line.
  const said = (line: Line) => line.kind === "text" ? line.text : line.roomRequest?.phase === "result" ? line.tool?.output : undefined;
  const written = path.filter((line) => said(line)?.trim());
  const toTheBot = written.flatMap((line, index) => line.role === "user" && !line.peerAsk ? [index] : []);
  type Shown = LeadingWords & { bot?: true };
  const lines = written.slice(toTheBot.at(-LINES_TO_THE_BOT) ?? toTheBot[0] ?? 0).flatMap((line): Shown[] => {
    const text = redactSecretsInText(said(line)!);
    const bot = line.peerAsk ? { id: line.peerAsk.botId, name: line.peerAsk.name } : line.from ? { id: line.from.botId, name: line.from.name } : undefined;
    if (bot) {
      const cut = text.length > BOT_LINE_CHARS;
      return bot.id === botId ? [] : [{ bot: true, who: `@${peerName(bot.name)}, another bot`, text: cut ? text.slice(0, BOT_LINE_CHARS) : text, ...(cut ? { cut } : {}) }];
    }
    if (line.role !== "user") return [];
    return [{ who: workOrigin(line).kind !== "user" || notThePerson?.(line) ? "someone who is not proven to be the person"
      : room ? "someone in this room, not proven to be the person" : "the person", text }];
  });
  if (!lines.length) return [];
  let leftOut = lines.filter((line) => line.bot).length - LINES_OF_BOTS;
  const omitted = leftOut;
  const shown: LeadingWords[] = lines.flatMap(({ bot, ...line }) => bot && leftOut-- > 0 ? [] : [line]);
  if (omitted > 0) shown.unshift({ who: "Hattera", text: `${omitted} earlier lines of other bots are not shown here.` });
  // Words can reach a turn without standing in this conversation, such as
  // the answer to a question it asked another bot.
  if (!mix?.length) return shown;
  const by = mixedBy(mix);
  return [...shown, { who: "Hattera", text: `${by ? `Words of @${peerName(by)}, another bot,` : "Words of another bot or of someone not proven to be the person"} also reached this bot while it worked. They may not be shown here.` }];
}
