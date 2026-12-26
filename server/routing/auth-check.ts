// Hattera's sign-in check of one model (model facts, rule 3). A run that
// fails on sign-in blocks its model (model-auth.ts); before this, only a
// later run on the same model could clear that, and the router and explicit
// picks refuse a blocked model, so once the owner fixed the key nothing ever
// asked again. The check asks: one minimal real turn on the model through
// the generic adapter contract (check-turn.ts), in an empty temporary
// folder, in Ask mode with every ask denied.
//
// - signed-in: the turn finished, so the engine answered on the model. It
//   is recorded as a sign-in that got through, which clears the block.
// - refused: the turn failed on sign-in, in the same vocabulary a delegated
//   run's failure is classed in (delegate.ts failureClassOf): a fresh
//   refusal.
// - error: anything else (another failure, no start, out of time). Recorded
//   as the last check only; the model's sign-in fact does not change.
//
// When it runs:
// - on demand, from the pool page ("Check sign-in");
// - automatically, when the engine's credentials may have changed: Hattera
//   (re)loads the engine (its settings, keys or environment were edited, it
//   was set up again, or Hattera started), its account or signed-in state
//   reads differently, or a catalog refresh reports different sign-in facts
//   for its models. Only models blocked by a refusal are checked, one check
//   at a time, and a model checked automatically in the last
//   AUTO_CHECK_INTERVAL_MS is left alone (the owner's own checks do not
//   count), as is one that waits for the owner's yes to spending money.
//   features.authAutoCheck false turns these off.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ProviderError } from "../contracts.ts";
import { readyToRun, signedOut, type DefaultSelectionContext, type SelectableInstance } from "../default-model-selection.ts";
import type { ModelAuthCheck } from "../../shared/routing.ts";
import type { AuthCheckStore } from "./auth-check-store.ts";
import { errorMessage, removeCheckFolder, runCheckTurn, type CheckAdapter } from "./check-turn.ts";
import { failureClassOf } from "./delegate.ts";
import { AUTH_FAILURE_CLASS, modelKey, type AuthCheckState, type ModelRef, type ObservedAuth } from "./model-auth.ts";

const DEFAULT_TIMEOUT_MS = 2 * 60_000;
/** An automatic check leaves a model checked automatically this recently alone. */
export const AUTO_CHECK_INTERVAL_MS = 10 * 60_000;
const DENIAL = "Denied on purpose: this is Hattera's sign-in check. Reply without tools.";
const PROMPT = "This is Hattera's sign-in check. Reply with the single word OK. Do not use any tools and do not ask questions.";

export type AuthCheckVerdict = Pick<ModelAuthCheck, "outcome" | "detail">;

/** Run one check of `model`. Resolves with the verdict; never throws for
 * the engine's failure. `signedOut` reads the engine's state after a
 * failure: a signed-out engine failed on sign-in, whatever the words. */
export async function runAuthCheck(options: {
  adapter: CheckAdapter;
  model: string;
  signedOut?: () => boolean;
  timeoutMs?: number;
  /** Where the temporary folder is made; the system's by default. */
  tmpRoot?: string;
}): Promise<AuthCheckVerdict> {
  const { model } = options;
  const work = realpathSync(mkdtempSync(join(options.tmpRoot ?? tmpdir(), "hattera-sign-in-check-")));
  const refusedOn = (said: string) => failureClassOf(said, options.signedOut?.() === true) === AUTH_FAILURE_CLASS;
  try {
    const turn = await runCheckTurn({
      adapter: options.adapter,
      purpose: "sign-in-check",
      denial: DENIAL,
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      turn: { text: PROMPT, approvalMode: "ask", cwd: work, model },
    });
    if (turn.startError !== null) {
      const said = errorMessage(turn.startError);
      if ((turn.startError instanceof ProviderError && turn.startError.code === "invalid_credentials") || refusedOn(said)) {
        return { outcome: "refused", detail: `The engine refused the sign-in on ${model}: ${said}` };
      }
      return { outcome: "error", detail: `The engine did not start the check's turn: ${said}` };
    }
    if (turn.ok) return { outcome: "signed-in", detail: `The engine answered on ${model}, so its sign-in works.` };
    if (turn.timedOut) return { outcome: "error", detail: "The check's turn did not finish in time." };
    const said = [...new Set(turn.errors)].join(" ") || turn.failure || "";
    if (refusedOn(said)) return { outcome: "refused", detail: `The engine refused the sign-in on ${model}: ${said || "it is signed out"}` };
    return { outcome: "error", detail: turn.failure ?? "The check's turn failed without saying why." };
  } finally {
    await removeCheckFolder(work);
  }
}

export interface AuthCheckDeps {
  /** The store, or null while the routing spine is off. */
  store(): AuthCheckStore | null;
  /** Each model's latest sign-in observation, runs and checks together. */
  seen(): ObservedAuth;
  /** The engine an instance runs, as its state was last read; null when it
   * is not live. */
  engine(instanceId: string): SelectableInstance | null;
  /** The live adapter of an instance, or null. */
  adapter(instanceId: string): CheckAdapter | null;
  /** What the engine's credentials look like now: anything that differs
   * from the last reading means they may have changed. Null when the
   * instance is not live. Never the credentials themselves. */
  credentials(instanceId: string): string | null;
  context: Pick<DefaultSelectionContext, "refusal">;
  /** False when the owner turned automatic checks off. */
  automatic(): boolean;
  /** Whether the model waits for the owner's yes to spending money: then
   * only the owner's own check of it runs. */
  waitsForYes?(engine: SelectableInstance, model: string): boolean;
  check?: (input: { adapter: CheckAdapter; model: string; signedOut: () => boolean }) => Promise<AuthCheckVerdict>;
  now?: () => number;
}

export interface AuthChecks {
  /** Check one model now (after any queued check). Throws AuthCheckRefused
   * when it cannot be checked, and the store's error when the result cannot
   * be recorded; null while the spine is off. */
  check(key: ModelRef): Promise<ModelAuthCheck | null>;
  /** The engine's state was read again (a snapshot, a catalog refresh): when
   * its credentials may have changed, queue its blocked models. */
  noted(instanceId: string): void;
  /** What the pool page shows of each model's checks. */
  state: AuthCheckState;
  automatic(): boolean;
  /** Resolves when nothing is queued or running. */
  idle(): Promise<void>;
}

/** The model cannot be checked now: its engine cannot run a turn or does not
 * offer it. */
export class AuthCheckRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthCheckRefused";
  }
}

export function createAuthChecks(deps: AuthCheckDeps): AuthChecks {
  const now = deps.now ?? Date.now;
  const check = deps.check ?? ((input) => runAuthCheck(input));
  /** Checks queued or running, by model. */
  const pending = new Map<string, Promise<ModelAuthCheck | null>>();
  /** Each instance's credentials as last read. */
  const lastCredentials = new Map<string, string>();
  /** When each model was last checked automatically, since this start. */
  const lastAutomatic = new Map<string, number>();
  /** The stored last check's time, when it was an automatic one (a check
   * from before this start). */
  const storedAutomatic = (store: AuthCheckStore, key: ModelRef) => {
    const last = store.get(key)?.last;
    return last?.automatic ? last.checkedAt : undefined;
  };
  /** Queued checks the owner asked for: those run without the yes. */
  const asked = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();
  const engineSignedOut = (instanceId: string) => {
    const engine = deps.engine(instanceId);
    return engine ? signedOut(engine) : false;
  };

  const enqueue = (key: ModelRef, automatic: boolean): Promise<ModelAuthCheck | null> => {
    const id = modelKey(key);
    const queued = pending.get(id);
    if (queued) return queued;
    const run = queue.then(async (): Promise<ModelAuthCheck | null> => {
      try {
        const store = deps.store();
        if (!store) return null;
        // The account may have started to charge while the check was queued.
        const engine = deps.engine(key.instanceId);
        if (!asked.has(id) && engine && deps.waitsForYes?.(engine, key.model)) return null;
        const adapter = deps.adapter(key.instanceId);
        const verdict: AuthCheckVerdict = adapter
          ? await check({ adapter, model: key.model, signedOut: () => engineSignedOut(key.instanceId) }).catch((error: unknown) => ({
            outcome: "error" as const, detail: `The check could not run: ${errorMessage(error)}`,
          }))
          : { outcome: "error", detail: "The engine is not running in Hattera." };
        const recorded: ModelAuthCheck = { ...verdict, checkedAt: now(), automatic };
        if (automatic) lastAutomatic.set(id, recorded.checkedAt);
        store.record(key, recorded);
        console.log(`[sign-in-check] ${key.instanceId} ${key.model}${automatic ? " (automatic)" : ""}: ${verdict.outcome}`);
        return recorded;
      } finally {
        pending.delete(id);
        asked.delete(id);
      }
    });
    pending.set(id, run);
    // The next check runs after this one, however this one ends.
    queue = run.then(() => undefined, () => undefined);
    return run;
  };

  /** An automatic check: nobody waits on it, so a failure to record it is logged. */
  const enqueueAutomatic = (key: ModelRef) => {
    void enqueue(key, true).catch((error: unknown) => {
      console.error(`[sign-in-check] could not record the automatic check of ${key.instanceId} ${key.model}: ${errorMessage(error)}`);
    });
  };

  /** The engine can run a turn and offers the model. */
  const checkable = (key: ModelRef): string | null => {
    const engine = deps.engine(key.instanceId);
    if (!engine || !deps.adapter(key.instanceId)) return `No running engine ${key.instanceId}.`;
    if (!readyToRun(engine, deps.context)) {
      return `${key.instanceId} cannot run a turn now (${engine.snapshot.reason ?? engine.snapshot.state}), so its models cannot be checked. Sign it in or turn it on first.`;
    }
    if (!engine.models.options.some((option) => option.id === key.model)) return `${key.instanceId} does not offer ${key.model}.`;
    return null;
  };

  /** The instance's models a refusal blocks now, not checked lately. */
  const blocked = (instanceId: string): ModelRef[] => {
    const engine = deps.engine(instanceId);
    const store = deps.store();
    if (!engine || !store) return [];
    const seen = deps.seen();
    return engine.models.options.flatMap((option) => {
      const key = { instanceId, model: option.id };
      if (seen(key)?.outcome !== "refused" || checkable(key) !== null || deps.waitsForYes?.(engine, option.id)) return [];
      const last = lastAutomatic.get(modelKey(key)) ?? storedAutomatic(store, key);
      return last !== undefined && now() - last < AUTO_CHECK_INTERVAL_MS ? [] : [key];
    });
  };

  return {
    async check(key) {
      if (!deps.store()) return null;
      const why = checkable(key);
      if (why) throw new AuthCheckRefused(why);
      asked.add(modelKey(key));
      return enqueue({ instanceId: key.instanceId, model: key.model }, false);
    },
    noted(instanceId) {
      const reading = deps.credentials(instanceId);
      if (reading === null) {
        lastCredentials.delete(instanceId);
        return;
      }
      if (lastCredentials.get(instanceId) === reading) return;
      lastCredentials.set(instanceId, reading);
      if (!deps.automatic()) return;
      for (const key of blocked(instanceId)) enqueueAutomatic(key);
    },
    state(key) {
      return { lastCheck: deps.store()?.get(key)?.last ?? null, checking: pending.has(modelKey(key)) };
    },
    automatic: () => deps.automatic(),
    async idle() {
      let last: Promise<unknown>;
      do {
        last = queue;
        await last;
      } while (last !== queue);
    },
  };
}
