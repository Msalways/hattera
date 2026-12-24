import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import type { ProviderSnapshot } from "./contracts.ts";
import { checkTurnEngine, EngineNotReadyError, turnEngineProblem, type TurnEngine } from "./turn-engine-check.ts";

const READY: ProviderSnapshot = { state: "available", authenticated: true };
const SIGNED_OUT: ProviderSnapshot = { state: "available", authenticated: false };
const engine = (snapshot: ProviderSnapshot, more: Partial<TurnEngine> = {}): TurnEngine => ({
  instanceId: "one", driverKind: "fixture", displayName: "Fixture One", enabled: true, snapshot,
  models: { default: "model-a", options: [{ id: "model-a", label: "Model A" }] }, ...more,
});

/** An engine whose next read gives `next`, and the check a turn on it makes. */
function turnOn(last: TurnEngine | undefined, next: TurnEngine | undefined = last, model = "model-a") {
  let current = last;
  const readAgain = vi.fn(async () => { current = next; });
  return { readAgain, check: () => checkTurnEngine({ lastRead: () => current, readAgain, model }) };
}

describe("the engine check every turn makes before it starts", () => {
  it("lets a ready engine run without reading it again", async () => {
    const turn = turnOn(engine(READY));
    expect(await turn.check()).toBeNull();
    expect(turn.readAgain).not.toHaveBeenCalled();
  });

  it("ends a turn on a signed-out engine, naming it and what to do", async () => {
    const turn = turnOn(engine(SIGNED_OUT));
    const refusal = await turn.check();
    expect(refusal).toBeInstanceOf(EngineNotReadyError);
    expect(refusal).toMatchObject({ setup: true,
      message: "Fixture One is signed out. Sign in to it in Settings → Model providers, or choose another model for this bot." });
    expect(turn.readAgain).toHaveBeenCalledTimes(1);
  });

  it("runs the turn when the person signed in since the last read", async () => {
    const turn = turnOn(engine(SIGNED_OUT), engine(READY));
    expect(await turn.check()).toBeNull();
    expect(turn.readAgain).toHaveBeenCalledTimes(1);
  });

  it("answers from the new read, not the old one", async () => {
    const turn = turnOn(engine({ state: "unavailable", reason: "old reason" }), engine(SIGNED_OUT));
    expect((await turn.check())?.message).toContain("Fixture One is signed out.");
  });

  it("ends a turn on an unavailable, disabled or removed engine", async () => {
    expect(await turnOn(engine({ state: "unavailable", reason: "`fixture` CLI not found" })).check()).toMatchObject({ setup: true,
      message: "Fixture One is unavailable: `fixture` CLI not found. Set it up in Settings → Model providers, or choose another model for this bot." });
    expect(await turnOn(engine(READY, { enabled: false })).check()).toMatchObject({ setup: false, message: expect.stringContaining("Fixture One is turned off.") });
    expect(await turnOn(undefined).check()).toMatchObject({ setup: false, message: expect.stringContaining("not here any more") });
  });

  it("keeps the words of the organisation, and of an engine someone else provides", () => {
    expect(turnEngineProblem(engine(READY), "model-a", { refusal: () => "Fixture Company does not allow this engine." }))
      .toMatchObject({ setup: false, message: "Fixture Company does not allow this engine." });
    // A client matches these words whole (shared/trial-credit.ts).
    expect(turnEngineProblem(engine({ state: "unavailable", reason: "The credit is used up." }), "model-a", { company: () => true }))
      .toMatchObject({ setup: false, message: "The credit is used up." });
  });

  it("lets a turn try an engine whose sign-in only a turn can tell", async () => {
    // A refused key counts as refused until a later use of it works, so
    // refusing the turn here would lock the engine out for good.
    expect(await turnOn(engine({ ...SIGNED_OUT, signInUnconfirmed: true })).check()).toBeNull();
    expect(await turnOn(engine(SIGNED_OUT, { access: "custom" })).check()).toBeNull();
  });

  it("lets a signed-out engine run a model served on this computer", async () => {
    expect(await turnOn(engine(SIGNED_OUT), undefined, "ollama::qwen3").check()).toBeNull();
    const listed = engine(SIGNED_OUT, { models: { default: "model-a", options: [{ id: "ollama::qwen3", label: "qwen3", custom: true }] } });
    expect(await turnOn(listed, listed, "qwen3").check()).toBeNull();
    expect(await turnOn(listed, listed, "model-a").check()).not.toBeNull();
    // The engine itself still has to be there.
    expect(await turnOn(engine({ state: "unavailable" }), undefined, "ollama::qwen3").check()).not.toBeNull();
  });
});

describe("the check in runtime.ts", () => {
  const source = readFileSync(new URL("./runtime.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const extract = (signature: string) => {
    const start = source.indexOf(`\n${signature}`), end = source.indexOf("\n}\n", start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    return source.slice(start + 1, end + 2);
  };

  it("runs before each place a turn is sent to an engine", () => {
    const sends = [...source.matchAll(/instance\.adapter\.sendTurn\(\{/g)].map((match) => match.index);
    const checks = [...source.matchAll(/await turnEngineRefusal\(instance, /g)].map((match) => match.index);
    // The bot thread's and the room member's. A new place needs its own check.
    expect(sends).toHaveLength(2);
    expect(checks).toHaveLength(2);
    expect(checks[0]!).toBeLessThan(sends[0]!);
    expect(checks[1]!).toBeGreaterThan(sends[0]!);
    expect(checks[1]!).toBeLessThan(sends[1]!);
  });

  it("reads only the turn's own engine again, and lets it run before the first read", async () => {
    const code = ts.transpileModule(["function selectableInstances<", "function threadEngine(", "function turnEngineRefusal("].map(extract).join("\n"),
      { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
    const live = { instanceId: "one", driverKind: "fixture", displayName: "Fixture One", enabled: true,
      models: { default: "model-a", options: [] }, adapter: { capabilities: {} } };
    const wired = (last: ProviderSnapshot | undefined, next: ProviderSnapshot, config: { enabled?: boolean } = {}) => {
      let known = last;
      const snapshot = vi.fn(async () => (known = next));
      const registry = { get: () => live, lastSnapshot: () => known, access: () => "subscription", snapshot };
      const refusal = new Function("registry", "providerConfigs", "checkTurnEngine", "selectionContext", `${code}; return turnEngineRefusal;`)(
        registry, () => ({ one: config }), checkTurnEngine, {}) as (instance: typeof live, model: string) => Promise<EngineNotReadyError | null>;
      return { snapshot, check: () => refusal(live, "model-a") };
    };
    const signedOut = wired(SIGNED_OUT, SIGNED_OUT);
    expect((await signedOut.check())?.message).toContain("Fixture One is signed out.");
    expect(signedOut.snapshot).toHaveBeenCalledExactlyOnceWith("one");
    expect(await wired(SIGNED_OUT, READY).check()).toBeNull();
    const unread = wired(undefined, SIGNED_OUT);
    expect(await unread.check()).toBeNull();
    expect(unread.snapshot).not.toHaveBeenCalled();
    expect((await wired(READY, READY, { enabled: false }).check())?.message).toContain("turned off");
  });
});
