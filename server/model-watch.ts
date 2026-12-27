// The one change that can stop a bot from working at all is its model. After
// a checked change of model (checked-changes.ts) the bot's next run on it is
// watched: if that run cannot start, the model it had before comes back by
// itself, and the notice of the change says so.
//
// A run counts as started once the model did anything: it called a tool, it
// wrote something, or its turn ended well. What a run could not start for
// another reason (its place, a stop, a wait for a computer) says nothing
// about the model, and the watch goes on. The watch is kept on the bot, so a
// restart does not end it.
import { sameModelSelection } from "../shared/thread-model.ts";
import type { ModelSelection } from "./contracts.ts";

export interface ModelOnTrial {
  from: ModelSelection;
  to: ModelSelection;
  /** The notice of the change: who made it, and where it stands. */
  byBotId: string;
  threadId: string;
  requestId: string;
}

export interface ModelWatchDeps {
  trial(botId: string): ModelOnTrial | undefined;
  setTrial(botId: string, trial: ModelOnTrial | undefined): void;
  /** Puts the old model back unless the default changed since, and says so
   * on the notice. */
  putBack(botId: string, trial: ModelOnTrial): void;
}

type Model = Pick<ModelSelection, "instanceId" | "model">;
const same = (a: Model, b: Model) => a.instanceId === b.instanceId && a.model === b.model;

export function createModelWatch(deps: ModelWatchDeps) {
  /** The conversations a run on a watched model goes on in. */
  const runs = new Map<string, string>();
  const failed = (botId: string) => {
    const trial = deps.trial(botId);
    if (!trial) return;
    deps.setTrial(botId, undefined);
    deps.putBack(botId, trial);
  };
  return {
    /** A bot can get a second new model before it ran on the first
     * (`before`): the one to come back to is still the last it worked with. */
    changed: (botId: string, trial: ModelOnTrial, before?: ModelOnTrial): void => {
      for (const [threadId, id] of runs) if (id === botId) runs.delete(threadId);
      const from = before && same(before.to, trial.from) ? before.from : trial.from;
      // Back on what it last worked with: nothing is on trial. Another
      // variant of the same model is, since a run can fail on that alone.
      deps.setTrial(botId, sameModelSelection(from, trial.to) ? undefined : { ...trial, from });
    },
    /** A run is sent to its engine. */
    sent: (threadId: string, botId: string, model: Model): void => {
      const trial = deps.trial(botId);
      if (trial && same(trial.to, model)) runs.set(threadId, botId);
      else runs.delete(threadId);
    },
    /** The model did something. */
    worked: (threadId: string): void => {
      const botId = runs.get(threadId);
      if (botId === undefined) return;
      runs.delete(threadId);
      deps.setTrial(botId, undefined);
    },
    /** The turn ended without the model having done anything. */
    ended: (threadId: string, how: "well" | "failed" | "for another reason"): void => {
      const botId = runs.get(threadId);
      if (botId === undefined) return;
      runs.delete(threadId);
      if (how === "well") deps.setTrial(botId, undefined);
      else if (how === "failed") failed(botId);
    },
    /** A run on this model could not even be sent. */
    neverStarted: (threadId: string, botId: string, model: Model): void => {
      runs.delete(threadId);
      const trial = deps.trial(botId);
      if (trial && same(trial.to, model)) failed(botId);
    },
  };
}
