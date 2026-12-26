// A turn never starts on an engine the harness already knows cannot run it:
// one that is turned off, refused by the organisation, unavailable or signed
// out. Such a turn ends at once and says which engine and what to do, instead
// of waiting on a CLI that may never answer.
//
// A turn is sent through a CheckedEngine, and only passing the check gives
// one, so no turn can skip it: a bot thread's (startTurn: a person's message,
// a rerun, a routine, a webhook, a delegation) and a room member's
// (runGroupMemberTurn). Hattera's own check turns (routing/check-turn.ts) are
// apart: they test an engine, with their own time limit, and their callers
// require readyToRun first.
//
// What the harness knows is the engine's last read state, and a person may
// have signed in since. So a last read that says "cannot run" is read again
// first, and so is an engine never read or one whose last probe gave no
// answer. A ready engine is not read again.
//
// The read may say that the account now charges for each use, so the owner's
// yes to that is asked for after it, and once more as the turn is sent, since
// what is prepared in between can take minutes.
import type { ProviderAdapter, SendTurnInput } from "./contracts.ts";
import { signedOut, type DefaultSelectionContext, type SelectableInstance } from "./default-model-selection.ts";

/** An engine as a turn's start sees it. */
export type TurnEngine = SelectableInstance & {
  /** The name a person knows it by. */
  displayName: string;
  /** What the driver says about a model's sign-in (ProviderInstance). */
  usesOwnSignIn?: (model: string) => boolean;
};

/** The refusal of a turn whose engine cannot run it. `setup`: installing or
 * signing in fixes it, so the failed row offers the engine's setup. */
export class EngineNotReadyError extends Error {
  readonly setup: boolean;

  constructor(message: string, setup: boolean) {
    super(message);
    this.name = "EngineNotReadyError";
    this.setup = setup;
  }
}

/** The refusal of a turn whose account waits for the owner's yes to money. */
export class MoneyYesMissingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MoneyYesMissingError";
  }
}

/** How long a turn waits for the new read. An engine's own probes add up to
 * longer (a version check and two status calls of 8 s each). */
export const READ_AGAIN_LIMIT_MS = 10_000;

const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** Why this engine, as last read, cannot run a turn on this model; null when
 * it can, or when nobody knows (ProviderSnapshot.unconfirmed): then the turn
 * finds out.
 * `stands`: reading the engine again cannot change the answer. */
export function turnEngineProblem(engine: TurnEngine, model: string, context: DefaultSelectionContext = {}): { error: EngineNotReadyError; stands: boolean } | null {
  const name = engine.displayName;
  const refusal = context.refusal?.(engine);
  if (refusal !== undefined) return { error: new EngineNotReadyError(refusal, false), stands: true };
  if (engine.enabled === false) {
    return { error: new EngineNotReadyError(`${name} is turned off. Turn it on in Settings → Model providers, or choose another model for this bot.`, false), stands: true };
  }
  const { state, reason, unconfirmed } = engine.snapshot;
  if (unconfirmed) return null;
  if (state !== "available") {
    // An engine someone else provides is not the person's to set up: its own
    // words already say what is wrong and what to do.
    const error = reason && context.company?.(engine.instanceId) ? new EngineNotReadyError(reason, false) : new EngineNotReadyError(
      `${name} is unavailable${reason ? `: ${sentence(reason)}` : "."} Set it up in Settings → Model providers, or choose another model for this bot.`, true);
    return { error, stands: false };
  }
  if (signedOut(engine) && (engine.usesOwnSignIn?.(model) ?? true)) {
    return { error: new EngineNotReadyError(
      `${name} is signed out. ${reason ? sentence(reason) : "Sign in to it in Settings → Model providers, or choose another model for this bot."}`, true), stands: false };
  }
  return null;
}

/** The last probe gave no answer to what this turn depends on, so another
 * read may. Not so for a refused last use: only a use can tell. */
function unanswered(engine: TurnEngine, model: string): boolean {
  return engine.snapshot.unconfirmed === "no-answer" &&
    (engine.snapshot.state !== "available" || (signedOut(engine) && (engine.usesOwnSignIn?.(model) ?? true)));
}

/** An engine that passed the check for one turn on one model. */
export class CheckedEngine {
  readonly #adapter: Pick<ProviderAdapter, "sendTurn">;
  readonly #model: string;
  readonly #missingYes: () => string | null;

  private constructor(adapter: Pick<ProviderAdapter, "sendTurn">, model: string, missingYes: () => string | null) {
    this.#adapter = adapter;
    this.#model = model;
    this.#missingYes = missingYes;
  }

  sendTurn(input: SendTurnInput): ReturnType<ProviderAdapter["sendTurn"]> {
    if (input.model !== undefined && input.model !== this.#model) throw new Error(`This engine was checked for ${this.#model}, not ${input.model}.`);
    const waits = this.#missingYes();
    if (waits !== null) return Promise.reject(new MoneyYesMissingError(waits));
    return this.#adapter.sendTurn(input);
  }

  /** Check the engine a turn is about to run on. Throws EngineNotReadyError
   * when it cannot run it, MoneyYesMissingError when the owner has not said
   * yes to what it costs, and gives null when the turn was stopped while the
   * engine was read again.
   *
   * The new read has READ_AGAIN_LIMIT_MS. Past it the turn goes by what is
   * known: an engine last read as unable to run is refused, one never read or
   * that gave no answer is tried. The read goes on, and the next turn sees its answer, so a slow CLI
   * that works refuses one turn at most. */
  static async pass(input: {
    adapter: Pick<ProviderAdapter, "sendTurn">;
    model: string;
    /** The engine as last read; undefined once it is gone. */
    lastRead: () => { engine: TurnEngine; read: boolean } | undefined;
    /** Read that one engine now. */
    readAgain: () => Promise<unknown>;
    context?: DefaultSelectionContext;
    /** Why the model waits for the owner's yes to money, by the engine as last
     * read; null when it does not. */
    missingYes: () => string | null;
    /** The turn was not stopped or replaced. */
    current: () => boolean;
    limitMs?: number;
  }): Promise<CheckedEngine | null> {
    const look = () => {
      const last = input.lastRead();
      if (!last) return { answered: true, problem: { error: new EngineNotReadyError("This bot's model provider is not here any more. Choose another model for this bot.", false), stands: true } };
      return { answered: last.read && !unanswered(last.engine, input.model), problem: turnEngineProblem(last.engine, input.model, input.context) };
    };
    let { answered, problem } = look();
    let late = false;
    if (!problem?.stands && (problem || !answered)) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      late = await Promise.race([
        input.readAgain().then(() => false),
        new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(true), input.limitMs ?? READ_AGAIN_LIMIT_MS); }),
      ]).finally(() => clearTimeout(timer));
      ({ problem } = look());
    }
    if (!input.current()) return null;
    if (!problem) {
      const waits = input.missingYes();
      if (waits !== null) throw new MoneyYesMissingError(waits);
      return new CheckedEngine(input.adapter, input.model, input.missingYes);
    }
    if (late) throw new EngineNotReadyError(`${problem.error.message} It is still being checked: if you just fixed this, send the message again in a moment.`, problem.error.setup);
    throw problem.error;
  }
}
