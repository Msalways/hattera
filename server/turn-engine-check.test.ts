import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import type { ProviderSnapshot, SendTurnInput } from "./contracts.ts";
import { CheckedEngine, EngineNotReadyError, MoneyYesMissingError, turnEngineProblem, type TurnEngine } from "./turn-engine-check.ts";

const READY: ProviderSnapshot = { state: "available", authenticated: true };
const SIGNED_OUT: ProviderSnapshot = { state: "available", authenticated: false };
const engine = (snapshot: ProviderSnapshot, more: Partial<TurnEngine> = {}): TurnEngine => ({
  instanceId: "one", driverKind: "fixture", displayName: "Fixture One", enabled: true, snapshot,
  models: { default: "model-a", options: [{ id: "model-a", label: "Model A" }] }, ...more,
});

/** An engine whose next read gives `next`, and a turn on it. `last` is
 * "unread" for one nobody has read yet. */
function turnOn(last: TurnEngine | "unread" | undefined, next: TurnEngine | undefined, options: { model?: string; current?: () => boolean; slow?: boolean; waits?: () => boolean } = {}) {
  let known = last;
  const readAgain = vi.fn(async () => {
    if (options.slow) await new Promise(() => {});
    known = next;
  });
  const sendTurn = vi.fn(async (_input: SendTurnInput) => ({ turnId: "turn" }));
  const pass = () => CheckedEngine.pass({
    adapter: { sendTurn }, model: options.model ?? "model-a", readAgain, current: options.current ?? (() => true), limitMs: 20,
    missingYes: () => (options.waits?.() ? "Fixture One waits for a yes." : null),
    lastRead: () => (known === "unread" ? { engine: engine({ state: "available" }), read: false } : known && { engine: known, read: true }),
  });
  return { readAgain, sendTurn, pass, refusal: () => pass().then(() => null, (error: unknown) => error as EngineNotReadyError) };
}

describe("the engine check every turn passes before it is sent", () => {
  it("sends a turn on a ready engine without reading it again", async () => {
    const turn = turnOn(engine(READY), undefined);
    const checked = await turn.pass();
    await expect(checked!.sendTurn({ threadId: "t", text: "hi", model: "model-a" })).resolves.toEqual({ turnId: "turn" });
    expect(turn.readAgain).not.toHaveBeenCalled();
    // The pass is for the model that was checked.
    expect(() => checked!.sendTurn({ threadId: "t", text: "hi", model: "model-b" })).toThrow("was checked for model-a");
  });

  it("refuses a signed-out engine, naming it and what to do, and gives nothing to send with", async () => {
    const turn = turnOn(engine(SIGNED_OUT), engine(SIGNED_OUT));
    const refusal = await turn.refusal();
    expect(refusal).toBeInstanceOf(EngineNotReadyError);
    expect(refusal).toMatchObject({ setup: true,
      message: "Fixture One is signed out. Sign in to it in Settings → Model providers, or choose another model for this bot." });
    expect(turn.readAgain).toHaveBeenCalledTimes(1);
    expect(turn.sendTurn).not.toHaveBeenCalled();
  });

  it("goes by the new read: a sign-in since the last one counts, and so does a new reason", async () => {
    expect(await turnOn(engine(SIGNED_OUT), engine(READY)).refusal()).toBeNull();
    expect((await turnOn(engine({ state: "unavailable", reason: "old reason" }), engine(SIGNED_OUT)).refusal())?.message).toContain("is signed out.");
  });

  it("asks for the yes to money after the new read, and once more as the turn is sent; a signed-out engine asks for the sign-in", async () => {
    let charges = false;
    const out = turnOn(engine(SIGNED_OUT), engine(SIGNED_OUT), { waits: () => true });
    expect((await out.refusal())?.message).toContain("Fixture One is signed out.");
    const refused = turnOn(engine(READY), undefined, { waits: () => true });
    expect(await refused.refusal()).toBeInstanceOf(MoneyYesMissingError);
    // It starts to charge while the turn is prepared.
    const later = turnOn(engine(READY), undefined, { waits: () => charges });
    const checked = await later.pass();
    charges = true;
    await expect(checked!.sendTurn({ threadId: "t", text: "hi", model: "model-a" })).rejects.toThrow("waits for a yes");
    for (const turn of [out, refused, later]) expect(turn.sendTurn).not.toHaveBeenCalled();
  });

  it("reads an engine nobody has read yet before the turn", async () => {
    const out = turnOn("unread", engine(SIGNED_OUT));
    expect((await out.refusal())?.message).toContain("Fixture One is signed out.");
    expect(out.readAgain).toHaveBeenCalledTimes(1);
    expect(await turnOn("unread", engine(READY)).refusal()).toBeNull();
  });

  it("reads an engine again when its last probe gave no answer, and tries it when there is still none", async () => {
    for (const silent of [engine({ ...SIGNED_OUT, unconfirmed: "no-answer" }), engine({ state: "unavailable", unconfirmed: "no-answer" })]) {
      expect((await turnOn(silent, engine(SIGNED_OUT)).refusal())?.message).toContain("Fixture One is signed out.");
      const still = turnOn(silent, silent);
      expect(await still.refusal()).toBeNull();
      expect(still.readAgain).toHaveBeenCalledTimes(1);
      expect(await turnOn(silent, engine(READY), { slow: true }).refusal()).toBeNull();
    }
    // Only a use can clear a refused one, and a model with its own key does not ask.
    const refused = turnOn(engine({ ...SIGNED_OUT, unconfirmed: "last-use-refused" }), undefined);
    const ownKey = turnOn(engine({ ...SIGNED_OUT, unconfirmed: "no-answer" }, { usesOwnSignIn: () => false }), undefined);
    for (const turn of [refused, ownKey]) {
      expect(await turn.refusal()).toBeNull();
      expect(turn.readAgain).not.toHaveBeenCalled();
    }
  });

  it("waits for the new read only so long, and then goes by what is known", async () => {
    const known = await turnOn(engine(SIGNED_OUT), engine(READY), { slow: true }).refusal();
    expect(known).toMatchObject({ setup: true, message: expect.stringContaining("It is still being checked") });
    // Never read: nothing says it cannot run, so a slow CLI is not locked out.
    expect(await turnOn("unread", engine(READY), { slow: true }).refusal()).toBeNull();
  });

  it("gives nothing when the turn was stopped meanwhile, whatever the engine's state", async () => {
    expect(await turnOn(engine(SIGNED_OUT), engine(SIGNED_OUT), { current: () => false }).pass()).toBeNull();
    expect(await turnOn(engine(SIGNED_OUT), engine(READY), { current: () => false }).pass()).toBeNull();
  });

  it("refuses an unavailable, disabled or removed engine; a setting is not read again", async () => {
    const missing = engine({ state: "unavailable", reason: "`fixture` CLI not found" });
    expect(await turnOn(missing, missing).refusal()).toMatchObject({ setup: true,
      message: "Fixture One is unavailable: `fixture` CLI not found. Set it up in Settings → Model providers, or choose another model for this bot." });
    const off = turnOn(engine(READY, { enabled: false }), undefined);
    expect(await off.refusal()).toMatchObject({ setup: false, message: expect.stringContaining("Fixture One is turned off.") });
    expect(off.readAgain).not.toHaveBeenCalled();
    expect(await turnOn(undefined, undefined).refusal()).toMatchObject({ setup: false, message: expect.stringContaining("not here any more") });
  });

  it("keeps the words of the organisation, and of an engine someone else provides", () => {
    expect(turnEngineProblem(engine(READY), "model-a", { refusal: () => "Fixture Company does not allow this engine." })?.error)
      .toMatchObject({ setup: false, message: "Fixture Company does not allow this engine." });
    // A client matches these words whole (shared/trial-credit.ts).
    expect(turnEngineProblem(engine({ state: "unavailable", reason: "The credit is used up." }), "model-a", { company: () => true })?.error)
      .toMatchObject({ setup: false, message: "The credit is used up." });
  });

  it("lets a turn try an engine nobody could read, and one with its own endpoint", () => {
    // A refused key counts as refused until a later use of it works, so
    // refusing the turn here would lock the engine out for good.
    expect(turnEngineProblem(engine({ ...SIGNED_OUT, unconfirmed: "last-use-refused" }), "model-a")).toBeNull();
    expect(turnEngineProblem(engine({ state: "unavailable", unconfirmed: "no-answer", reason: "too slow" }), "model-a")).toBeNull();
    expect(turnEngineProblem(engine(SIGNED_OUT, { access: "custom" }), "model-a")).toBeNull();
  });

  it("asks the driver whether the model runs on the engine's sign-in", () => {
    const mixed = (snapshot: ProviderSnapshot) => engine(snapshot, { usesOwnSignIn: (model) => model === "model-a" });
    expect(turnEngineProblem(mixed(SIGNED_OUT), "own-provider-model")).toBeNull();
    expect(turnEngineProblem(mixed(SIGNED_OUT), "model-a")).not.toBeNull();
    // The engine itself still has to be there.
    expect(turnEngineProblem(mixed({ state: "unavailable" }), "own-provider-model")).not.toBeNull();
  });
});

describe("the check in the server", () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");

  const code = (path: string) => read(path).replace(/^\s*(?:\/\/|\*).*$/gm, "");

  it("is the only way a turn reaches an engine", () => {
    const root = fileURLToPath(new URL(".", import.meta.url));
    const senders = (readdirSync(root, { recursive: true }) as string[]).map((path) => path.replaceAll("\\", "/"))
      .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts") && !/^(?:drivers|testing)\//.test(path))
      .filter((path) => /\.sendTurn\(/.test(code(`./${path}`))).sort();
    expect(senders).toEqual([
      // Wrappers of one provider's own adapter, which the check hands on to.
      "cloud-credit-provider.ts", "hosted-models.ts", "managed-desktop.ts",
      // Hattera's own check turns: their callers require readyToRun first.
      "routing/check-turn.ts",
      "runtime.ts",
      "turn-engine-check.ts",
    ]);
    // The runtime sends only through an engine the check gave it.
    const runtime = code("./runtime.ts");
    expect(runtime.match(/[\w.?]+\.sendTurn\(/g)).toEqual(["engine.sendTurn(", "engine.sendTurn("]);
    expect(runtime.match(/const engine = await checkedEngine\(/g)).toHaveLength(2);
    // Both ask for the yes of the thread and the model they start.
    expect(runtime.match(/\(\) => missingMoneyYes\(threadId, \{[^\n]*\}, sessionRoute\)\)/g)).toHaveLength(2);
  });

  it("is wired to the turn's own engine: its last read, its driver's word on the model, its settings", async () => {
    const source = read("./runtime.ts");
    const extract = (signature: string) => {
      const start = source.indexOf(`\n${signature}`), end = source.indexOf("\n}\n", start);
      expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
      return source.slice(start + 1, end + 2);
    };
    const wiring = ts.transpileModule(["function selectableInstances<", "function threadEngine(", "function checkedEngine("].map(extract).join("\n"),
      { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
    const wired = (last: ProviderSnapshot | undefined, next: ProviderSnapshot, config: { enabled?: boolean } = {}) => {
      let known = last;
      const live = { instanceId: "one", driverKind: "fixture", displayName: "Fixture One", enabled: true, models: { default: "model-a", options: [] },
        adapter: { capabilities: {}, sendTurn: async () => ({ turnId: "turn" }) }, usesOwnSignIn: (model: string) => model === "model-a" };
      const snapshot = vi.fn(async () => (known = next));
      const registry = { get: () => live, lastSnapshot: () => known, access: () => "subscription", snapshot };
      const checked = new Function("registry", "providerConfigs", "CheckedEngine", "selectionContext", `${wiring}; return checkedEngine;`)(
        registry, () => ({ one: config }), CheckedEngine, {}) as (instance: typeof live, model: string, current: () => boolean, missingYes: () => string | null) => Promise<CheckedEngine | null>;
      // As the pool sees it: by the engine's last read.
      return { snapshot, check: (model = "model-a") => checked(live, model, () => true, () => (known?.billing === "metered" ? "it waits for a yes" : null)) };
    };
    const signedOut = wired(SIGNED_OUT, SIGNED_OUT);
    await expect(signedOut.check()).rejects.toThrow("Fixture One is signed out.");
    expect(signedOut.snapshot).toHaveBeenCalledExactlyOnceWith("one");
    await expect(signedOut.check("own-provider-model")).resolves.toBeInstanceOf(CheckedEngine);
    await expect(wired(SIGNED_OUT, READY).check()).resolves.toBeInstanceOf(CheckedEngine);
    await expect(wired(SIGNED_OUT, { ...READY, billing: "metered" }).check()).rejects.toThrow("it waits for a yes");
    await expect(wired(undefined, SIGNED_OUT).check()).rejects.toThrow("is signed out.");
    await expect(wired(READY, READY, { enabled: false }).check()).rejects.toThrow("turned off");
  });
});
