// Model facts rule 3: Hattera's sign-in check of one model. It runs one
// minimal real turn through the generic adapter contract; a turn that gets
// through clears a refusal, a sign-in failure is a fresh refusal, and
// anything else changes nothing. Automatic checks run only for models a
// refusal blocks, when the engine's credentials may have changed, one at a
// time and rate-limited.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { newEventId, ProviderError, type RuntimeEvent, type SendTurnInput } from "../contracts.ts";
import type { SelectableInstance } from "../default-model-selection.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { UNKNOWN_AUTH, type ModelAuthCheck, type PoolEntry, type PoolResponse } from "../../shared/routing.ts";
import { AUTO_CHECK_INTERVAL_MS, AuthCheckRefused, createAuthChecks, runAuthCheck, type AuthCheckVerdict } from "./auth-check.ts";
import { createAuthCheckStore, type AuthCheckStore } from "./auth-check-store.ts";
import type { CheckAdapter } from "./check-turn.ts";
import { effectiveModelAuth, observedAuth, withObservedAuth } from "./model-auth.ts";
import { notKnown } from "./model-identity.ts";
import type { Run } from "./runs.ts";

const roots: string[] = [];
const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) hdb.close();
  for (const root of roots.splice(0)) removeTempDir(root);
});
const tmpRoot = () => {
  const root = mkdtempSync(join(tmpdir(), "omb-auth-check-"));
  roots.push(root);
  return root;
};
const openStore = (): AuthCheckStore => {
  const hdb = openHdb({ dataDir: tmpRoot(), appVersion: "9.9.9" });
  opened.push(hdb);
  return createAuthCheckStore(hdb.db);
};

type Play = (turn: SendTurnInput, emit: (event: Record<string, unknown> & { type: string }) => void) => void | Promise<void>;

/** A fake engine whose one turn `play` decides. */
function fakeEngine(play: Play | { throws: unknown }) {
  const listeners = new Set<(event: RuntimeEvent) => void>();
  const seen: { turns: SendTurnInput[]; answers: string[]; interrupted: boolean; closed: string[]; cwdDuring?: boolean } = { turns: [], answers: [], interrupted: false, closed: [] };
  const adapter: CheckAdapter = {
    capabilities: { sessionModelSwitch: "unsupported" },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async sendTurn(turn) {
      seen.turns.push(turn);
      seen.cwdDuring = turn.cwd ? existsSync(turn.cwd) : false;
      if ("throws" in play) throw play.throws;
      const emit = (event: Record<string, unknown> & { type: string }) => {
        for (const listener of Array.from(listeners)) {
          listener({ eventId: newEventId(), provider: "fake", threadId: turn.threadId, createdAt: new Date().toISOString(), turnId: "t1", ...event } as RuntimeEvent);
        }
      };
      queueMicrotask(() => void play(turn, emit));
      return { turnId: "t1" };
    },
    async respondToRequest(_sessionKey, _requestId, decision) {
      seen.answers.push(decision.behavior);
      return "rejected";
    },
    async interruptTurn() {
      seen.interrupted = true;
    },
    async closeSession(sessionKey) {
      seen.closed.push(sessionKey);
    },
  };
  return { adapter, seen };
}

const answers = (_turn: SendTurnInput, emit: Parameters<Play>[1]) => {
  emit({ type: "item.completed", itemType: "assistant_text", text: "OK" });
  emit({ type: "turn.completed", ok: true });
};
/** How the Claude driver reports an API key refusal: a setup error with the
 * CLI's words, then a failed turn. */
const keyRefused = (_turn: SendTurnInput, emit: Parameters<Play>[1]) => {
  emit({ type: "runtime.error", message: "Invalid API key · Fix external API key", setup: true });
  emit({ type: "turn.completed", ok: false, stopReason: "auth_required" });
};
const overloaded = (_turn: SendTurnInput, emit: Parameters<Play>[1]) => {
  emit({ type: "runtime.error", message: "API Error: 529 Overloaded. This is a server-side issue, usually temporary." });
  emit({ type: "turn.completed", ok: false, stopReason: "api_error" });
};

describe("runAuthCheck", () => {
  it("is signed-in when the model answers: one minimal turn on that model, in Ask mode, in a temporary folder removed after", async () => {
    const { adapter, seen } = fakeEngine(answers);
    const verdict = await runAuthCheck({ adapter, model: "model-a", tmpRoot: tmpRoot() });
    expect(verdict.outcome).toBe("signed-in");
    expect(seen.turns).toHaveLength(1);
    expect(seen.turns[0]).toMatchObject({ model: "model-a", approvalMode: "ask" });
    expect(seen.turns[0]!.text).toContain("sign-in check");
    expect(seen.cwdDuring).toBe(true);
    expect(existsSync(seen.turns[0]!.cwd!)).toBe(false);
    expect(seen.closed).toEqual([seen.turns[0]!.threadId]);
  });

  it("is refused when the turn fails on sign-in, in the words a delegated run's failure is classed by", async () => {
    const { adapter } = fakeEngine(keyRefused);
    const verdict = await runAuthCheck({ adapter, model: "model-a", tmpRoot: tmpRoot() });
    expect(verdict.outcome).toBe("refused");
    expect(verdict.detail).toContain("Invalid API key");
  });

  it("is refused when the engine reads signed out after the failure, whatever the words", async () => {
    const { adapter } = fakeEngine((_turn, emit) => emit({ type: "turn.completed", ok: false, stopReason: "error" }));
    expect((await runAuthCheck({ adapter, model: "model-a", tmpRoot: tmpRoot(), signedOut: () => true })).outcome).toBe("refused");
    const again = fakeEngine((_turn, emit) => emit({ type: "turn.completed", ok: false, stopReason: "error" }));
    expect((await runAuthCheck({ adapter: again.adapter, model: "model-a", tmpRoot: tmpRoot(), signedOut: () => false })).outcome).toBe("error");
  });

  it("is an error, never a refusal, when the turn fails for another reason", async () => {
    const { adapter } = fakeEngine(overloaded);
    const verdict = await runAuthCheck({ adapter, model: "model-a", tmpRoot: tmpRoot() });
    expect(verdict.outcome).toBe("error");
  });

  it("reads a turn the engine would not start: a credentials error is a refusal, anything else an error", async () => {
    const credentials = fakeEngine({ throws: new ProviderError("invalid_credentials", "The saved key was rejected.") });
    expect(await runAuthCheck({ adapter: credentials.adapter, model: "model-a", tmpRoot: tmpRoot() }))
      .toEqual({ outcome: "refused", detail: "The engine refused the sign-in on model-a: The saved key was rejected." });
    const unauthorized = fakeEngine({ throws: new Error("401 Unauthorized") });
    expect((await runAuthCheck({ adapter: unauthorized.adapter, model: "model-a", tmpRoot: tmpRoot() })).outcome).toBe("refused");
    const other = fakeEngine({ throws: new Error("no such model") });
    expect(await runAuthCheck({ adapter: other.adapter, model: "model-a", tmpRoot: tmpRoot() }))
      .toEqual({ outcome: "error", detail: "The engine did not start the check's turn: no such model" });
  });

  it("stops a turn that does not finish in time, and calls that an error", async () => {
    const { adapter, seen } = fakeEngine(() => {});
    const verdict = await runAuthCheck({ adapter, model: "model-a", tmpRoot: tmpRoot(), timeoutMs: 20 });
    expect(verdict).toEqual({ outcome: "error", detail: "The check's turn did not finish in time." });
    expect(seen.interrupted).toBe(true);
  });

  it("denies every ask the turn raises", async () => {
    const { adapter, seen } = fakeEngine((_turn, emit) => {
      emit({ type: "request.opened", requestId: "ask-1", requestType: "permission", tool: "Bash", summary: "run" });
      emit({ type: "turn.completed", ok: true });
    });
    expect((await runAuthCheck({ adapter, model: "model-a", tmpRoot: tmpRoot() })).outcome).toBe("signed-in");
    expect(seen.answers).toEqual(["deny"]);
  });
});

type Seen = Pick<Run, "status" | "failureClass" | "actualSource" | "actualModel" | "modelIdentity" | "requested" | "updatedAt">;
const run = (model: string, at: number, status: Run["status"], failureClass: string | null = null): Seen => ({
  status, failureClass, actualSource: "unknown", actualModel: null, modelIdentity: notKnown("not-reported"), updatedAt: at, requested: { instanceId: "acct", model, frozen: true },
});
const check = (outcome: ModelAuthCheck["outcome"], checkedAt: number, automatic = false): ModelAuthCheck => ({ outcome, detail: outcome, checkedAt, automatic });
const key = (model: string) => ({ instanceId: "acct", model });

describe("sign-in checks clear and refuse a model", () => {
  it("a check that gets through clears a run's refusal; one that is refused blocks again; the source is probed", () => {
    const store = openStore();
    const refusedRun = [run("a", 10, "failed", "auth")];
    expect(effectiveModelAuth(UNKNOWN_AUTH, observedAuth(refusedRun, store.list())(key("a")))).toEqual({ value: "missing", source: "observed" });
    store.record(key("a"), check("signed-in", 20));
    expect(effectiveModelAuth(UNKNOWN_AUTH, observedAuth(refusedRun, store.list())(key("a")))).toEqual(UNKNOWN_AUTH);
    expect(effectiveModelAuth({ value: "present", source: "provider-listed" }, observedAuth(refusedRun, store.list())(key("a"))))
      .toEqual({ value: "present", source: "probed" });
    store.record(key("a"), check("refused", 30));
    expect(effectiveModelAuth(UNKNOWN_AUTH, observedAuth(refusedRun, store.list())(key("a")))).toEqual({ value: "missing", source: "probed" });
    // A later run on the model that gets through clears the check's refusal.
    expect(effectiveModelAuth(UNKNOWN_AUTH, observedAuth([...refusedRun, run("a", 40, "succeeded")], store.list())(key("a")))).toEqual(UNKNOWN_AUTH);
    // Only that model: the account's other models are untouched.
    expect(observedAuth(refusedRun, store.list())(key("b"))).toBeNull();
  });

  it("a check that could not tell changes nothing it showed before, and is still the last check shown", () => {
    const store = openStore();
    store.record(key("a"), check("signed-in", 20));
    store.record(key("a"), check("error", 30, true));
    expect(store.get(key("a"))).toEqual({ instanceId: "acct", model: "a", observed: { outcome: "signed-in", at: 20 }, last: check("error", 30, true) });
    expect(effectiveModelAuth(UNKNOWN_AUTH, observedAuth([run("a", 10, "failed", "auth")], store.list())(key("a")))).toEqual(UNKNOWN_AUTH);
    // With nothing answered yet, an error leaves the refusal standing.
    store.record(key("b"), check("error", 30));
    expect(store.get(key("b"))?.observed).toBeNull();
    expect(effectiveModelAuth(UNKNOWN_AUTH, observedAuth([run("b", 10, "failed", "auth")], store.list())(key("b")))).toEqual({ value: "missing", source: "observed" });
  });

  it("the pool page's entries say when the model was refused and its last check", () => {
    const store = openStore();
    store.record(key("b"), check("error", 25));
    const seen = observedAuth([run("a", 10, "failed", "auth"), run("b", 12, "failed", "auth")], store.list());
    const entry = (model: string): PoolEntry => ({ instanceId: "acct", model, variant: "", vendor: null, vendorSource: "engine", tier: "standard", tierSource: "owner",
      tierBasis: "owner", check: false, status: "in_pool", place: "host", addedAt: 0, addedReason: "seed", updatedAt: 0, available: true, unavailableReason: null, auth: UNKNOWN_AUTH, admittedByRule: null, priceChange: null, modelChange: null });
    const pool: PoolResponse = { version: 1, tiers: ["standard"], entries: [entry("a"), entry("b"), entry("c"), { ...entry("d"), auth: null }] };
    const shown = withObservedAuth(pool, seen, (model) => ({ lastCheck: store.get(model)?.last ?? null, checking: model.model === "a" })).entries;
    expect(shown.map((listed) => listed.authEvidence)).toEqual([
      { refusedAt: 10, lastCheck: null, checking: true },
      { refusedAt: 12, lastCheck: check("error", 25), checking: false },
      { refusedAt: null, lastCheck: null, checking: false },
      undefined,
    ]);
    // The router's own view carries no evidence.
    expect(withObservedAuth(pool, seen).entries.every((listed) => listed.authEvidence === undefined)).toBe(true);
  });
});

const engine = (over: Partial<SelectableInstance> = {}): SelectableInstance => ({
  instanceId: "acct", driverKind: "fake", snapshot: { state: "available", authenticated: true },
  models: { default: "a", options: [{ id: "a", label: "a" }, { id: "b", label: "b" }, { id: "c", label: "c" }] }, ...over,
});

/** Automatic and on-demand checks over a store, with runs the test sets. */
function harness(options: { runs?: Seen[]; verdicts?: Record<string, AuthCheckVerdict["outcome"]>; automatic?: boolean } = {}) {
  const store = openStore();
  const state = { runs: options.runs ?? [], engine: engine(), credentials: "key-1" as string | null, automatic: options.automatic ?? true, now: 1_000 };
  const checked: string[] = [];
  let running = 0;
  let overlapped = false;
  const fakeAdapter = fakeEngine(answers).adapter;
  const checks = createAuthChecks({
    store: () => store,
    seen: () => observedAuth(state.runs, store.list()),
    engine: () => state.engine,
    adapter: () => fakeAdapter,
    credentials: () => state.credentials,
    context: {},
    automatic: () => state.automatic,
    now: () => state.now,
    check: async ({ model }) => {
      running += 1;
      if (running > 1) overlapped = true;
      checked.push(model);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      const outcome = options.verdicts?.[model] ?? "signed-in";
      return { outcome, detail: outcome };
    },
  });
  return { store, state, checks, checked, overlapped: () => overlapped };
}

describe("createAuthChecks", () => {
  it("on demand: checks the model, records it as the owner's, and the blocked model reads clear", async () => {
    const h = harness({ runs: [run("a", 10, "failed", "auth")] });
    expect(await h.checks.check(key("a"))).toEqual({ outcome: "signed-in", detail: "signed-in", checkedAt: 1_000, automatic: false });
    expect(effectiveModelAuth(UNKNOWN_AUTH, observedAuth(h.state.runs, h.store.list())(key("a")))).toEqual(UNKNOWN_AUTH);
    expect(h.checks.state(key("a"))).toEqual({ lastCheck: check("signed-in", 1_000), checking: false });
  });

  it("refuses a model its engine cannot run or does not offer", async () => {
    const h = harness();
    await expect(h.checks.check(key("zzz"))).rejects.toBeInstanceOf(AuthCheckRefused);
    h.state.engine = engine({ snapshot: { state: "available", authenticated: false } });
    await expect(h.checks.check(key("a"))).rejects.toThrow(/cannot run a turn now/);
    expect(h.checked).toEqual([]);
  });

  it("automatic: when the credentials read differently, checks only the models a refusal blocks, one at a time", async () => {
    const h = harness({ runs: [run("a", 10, "failed", "auth"), run("b", 11, "failed", "auth"), run("b", 12, "succeeded"), run("c", 13, "failed", "quota")] });
    h.checks.noted("acct");
    await h.checks.idle();
    expect(h.checked).toEqual(["a"]);
    expect(h.store.get(key("a"))?.last).toEqual(check("signed-in", 1_000, true));
    // The same reading again: nothing may have changed, nothing is checked.
    h.state.runs.push(run("c", 20, "failed", "auth"));
    h.checks.noted("acct");
    await h.checks.idle();
    expect(h.checked).toEqual(["a"]);
    // A new reading (the key was edited): the newly blocked model is checked.
    h.state.credentials = "key-2";
    h.checks.noted("acct");
    await h.checks.idle();
    expect(h.checked).toEqual(["a", "c"]);
    expect(h.overlapped()).toBe(false);
  });

  it("automatic: a model checked automatically lately waits, however often the credentials change; the owner's checks do not count", async () => {
    const h = harness({ runs: [run("a", 10, "failed", "auth")], verdicts: { a: "refused" } });
    h.checks.noted("acct");
    await h.checks.idle();
    expect(h.checked).toEqual(["a"]);
    h.state.credentials = "key-2";
    h.state.now += AUTO_CHECK_INTERVAL_MS - 1;
    h.checks.noted("acct");
    await h.checks.idle();
    expect(h.checked).toEqual(["a"]);
    h.state.credentials = "key-3";
    h.state.now += 1;
    h.checks.noted("acct");
    await h.checks.idle();
    expect(h.checked).toEqual(["a", "a"]);
    // An owner's check in between does not hold the next automatic one back.
    h.state.now += AUTO_CHECK_INTERVAL_MS / 2;
    await h.checks.check(key("a"));
    h.state.credentials = "key-4";
    h.state.now += AUTO_CHECK_INTERVAL_MS / 2;
    h.checks.noted("acct");
    await h.checks.idle();
    expect(h.checked).toEqual(["a", "a", "a", "a"]);
  });

  it("automatic: runs nothing while turned off, or while the engine cannot run a turn; on demand still runs", async () => {
    const off = harness({ runs: [run("a", 10, "failed", "auth")], automatic: false });
    off.checks.noted("acct");
    await off.checks.idle();
    expect(off.checked).toEqual([]);
    await off.checks.check(key("a"));
    expect(off.checked).toEqual(["a"]);

    const signedOut = harness({ runs: [run("a", 10, "failed", "auth")] });
    signedOut.state.engine = engine({ snapshot: { state: "available", authenticated: false } });
    signedOut.state.credentials = "signed-out";
    signedOut.checks.noted("acct");
    await signedOut.checks.idle();
    expect(signedOut.checked).toEqual([]);
    // Signed in again: the reading changes, and the blocked model is checked.
    signedOut.state.engine = engine();
    signedOut.state.credentials = "signed-in";
    signedOut.checks.noted("acct");
    await signedOut.checks.idle();
    expect(signedOut.checked).toEqual(["a"]);
  });

  it("an on-demand check of a model already queued waits for that one instead of running twice", async () => {
    const h = harness({ runs: [run("a", 10, "failed", "auth")] });
    h.checks.noted("acct");
    expect(h.checks.state(key("a")).checking).toBe(true);
    const result = await h.checks.check(key("a"));
    expect(result?.automatic).toBe(true);
    expect(h.checked).toEqual(["a"]);
  });
});
