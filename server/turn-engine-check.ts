// A turn never starts on an engine the harness already knows cannot run it:
// one that is turned off, refused by the organisation, unavailable or signed
// out. Such a turn ends at once and says which engine and what to do, instead
// of waiting on a CLI that may never answer. Every turn goes through this
// check: a bot thread's (startTurn: a person's message, a rerun, a routine, a
// webhook, a delegation) and a room member's (runGroupMemberTurn).
//
// What the harness knows is the engine's last read state, and a person may
// have signed in since that read. So a last read that says "cannot run" is
// never the answer by itself: that one engine is read again first. A ready
// engine is not read again, so an ordinary turn pays nothing.
import { signedOut, type DefaultSelectionContext, type SelectableInstance } from "./default-model-selection.ts";
import { injectedApiModel } from "./drivers/local-inject.ts";

/** An engine as a turn's start sees it, with the name a person knows it by. */
export type TurnEngine = SelectableInstance & { displayName: string };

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

/** The model is served by a host on this computer with its own key, so the
 * engine's own sign-in is not what the turn runs on. An engine may keep such
 * a model under its bare id (resolveInjectId). */
function runsOnLocalHost(engine: SelectableInstance, model: string): boolean {
  return injectedApiModel(model) !== null || engine.models.options.some((option) => injectedApiModel(option.id) === model);
}

const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);

/** Why this engine, as last read, cannot run a turn on this model; null when
 * it can, or when only a turn can tell (ProviderSnapshot.signInUnconfirmed). */
export function turnEngineProblem(engine: TurnEngine, model: string, context: DefaultSelectionContext = {}): EngineNotReadyError | null {
  const name = engine.displayName;
  const refusal = context.refusal?.(engine);
  if (refusal !== undefined) return new EngineNotReadyError(refusal, false);
  if (engine.enabled === false) {
    return new EngineNotReadyError(`${name} is turned off. Turn it on in Settings → Model providers, or choose another model for this bot.`, false);
  }
  const { state, reason, signInUnconfirmed } = engine.snapshot;
  if (state !== "available") {
    // An engine someone else provides is not the person's to set up: its own
    // words already say what is wrong and what to do.
    if (reason && context.company?.(engine.instanceId)) return new EngineNotReadyError(reason, false);
    return new EngineNotReadyError(
      `${name} is unavailable${reason ? `: ${sentence(reason)}` : "."} Set it up in Settings → Model providers, or choose another model for this bot.`, true);
  }
  if (signedOut(engine) && !signInUnconfirmed && !runsOnLocalHost(engine, model)) {
    return new EngineNotReadyError(
      `${name} is signed out. ${reason ? sentence(reason) : "Sign in to it in Settings → Model providers, or choose another model for this bot."}`, true);
  }
  return null;
}

/** The check a turn makes before it starts. `lastRead` is the engine as last
 * read (undefined once it is gone), `readAgain` reads that one engine now. */
export async function checkTurnEngine(input: {
  lastRead: () => TurnEngine | undefined;
  readAgain: () => Promise<unknown>;
  model: string;
  context?: DefaultSelectionContext;
}): Promise<EngineNotReadyError | null> {
  const problem = () => {
    const engine = input.lastRead();
    return engine ? turnEngineProblem(engine, input.model, input.context)
      : new EngineNotReadyError("This bot's model provider is not here any more. Choose another model for this bot.", false);
  };
  if (!problem()) return null;
  await input.readAgain();
  return problem();
}
