import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DelegatedResult } from "./delegate.ts";
import { createDelegateInternal } from "./delegate-internal.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { createHandIns, ENDED_AT_HAND_IN, handedInWords, type HandInDeps } from "./hand-in.ts";

const result = (more: Partial<DelegatedResult> = {}): DelegatedResult =>
  ({ status: "done", summary: "The date helper is built and tested.", artifacts: [], openQuestions: [], proposedSplit: [], ...more }) as DelegatedResult;

describe("why a turn ended at its result", () => {
  // Claude Code gives this to the model after the next request in the same
  // chat. Read there, "this turn is over" stopped the fix it was asked for.
  it("never says the turn it is read in is over, and sends the worker to the newer request", () => {
    expect(ENDED_AT_HAND_IN).not.toMatch(/this turn|now over|is over|stop/i);
    expect(ENDED_AT_HAND_IN).toMatch(/any request after that call is new work: do it now/i);
  });
});

describe("a result in its worker's words", () => {
  it("is the summary alone when the work is done and nothing is open", () => {
    expect(handedInWords(result())).toBe("The date helper is built and tested.");
  });

  it("says first when the work is not done, and keeps what is open", () => {
    expect(handedInWords(result({ status: "blocked", summary: "No key.", truncated: true, openQuestions: ["Which key?"], proposedSplit: [{ title: "A", goal: "first half" }] as DelegatedResult["proposedSplit"] })))
      .toBe("Blocked.\n\nNo key. [cut]\n\nOpen questions:\n- Which key?\n\nProposed split:\n- A: first half");
  });

  it("gives a review's verdict and each finding", () => {
    const review = { verdict: "changes", findings: [{ severity: "blocking", text: "A total can go below zero." }, { severity: "note", text: "A name is misspelled." }] };
    expect(handedInWords(result({ summary: "Two problems.", review: review as unknown as DelegatedResult["review"] })))
      .toBe("Verdict: changes.\n\nTwo problems.\n\nFindings:\n- blocking: A total can go below zero.\n- note: A name is misspelled.");
  });
});

describe("the result route", () => {
  afterEach(() => { stopRoutingSpine(); });

  it("asks for the ending once the result is taken, and never for one it refuses", async () => {
    const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-hand-in-")), appVersion: "9.9.9" });
    const run = spine.delegations.open({ botId: "worker", roleId: "builder", threadId: "t", requested: { instanceId: "acct", model: "alpha" }, audience: ["owner"],
      requester: { botId: "lead", threadId: "t-lead" }, request: { title: "T", brief: { goal: "g", doneCheck: "d" } }, risk: { level: "normal", source: "default", reason: null, raisedAt: null, area: null } });
    spine.delegations.starting("t");
    const handedIn = vi.fn(async () => true);
    const internal = createDelegateInternal({ spine: () => spine, handedIn } as never);
    const submit = (body: Record<string, unknown>) =>
      internal("POST", "/api/internal/delegated-run/result", async () => body, { threadId: "t", delegatedRunId: run.id } as never, { id: "worker", name: "Worker" } as never);

    expect(await submit({ status: "no such status", summary: "s" })).toMatchObject({ status: 400 });
    expect(handedIn).not.toHaveBeenCalled();
    expect(await submit({ status: "done", summary: "Built." })).toEqual({ status: 200, body: { runId: run.id, status: "done", endsTurn: true } });
    expect(handedIn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ threadId: "t" }), expect.objectContaining({ summary: "Built." }));
    // A second result is refused: the turn had nothing left to do.
    expect(await submit({ status: "done", summary: "Built again." })).toMatchObject({ status: 409 });
    expect(handedIn).toHaveBeenCalledOnce();
  });
});

describe("a turn that ends with its result", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  function worker(finish: HandInDeps["finish"] = async () => true) {
    const now: { turn: string | undefined; words: string | undefined } = { turn: "turn-1", words: "Running the tests." };
    const asked = vi.fn(finish);
    const hands = createHandIns({ turnOf: () => now.turn, lastWords: () => now.words, finish: asked });
    return { now, asked, hands };
  }

  it("asks the engine of the running turn, tells its hook once, and leaves the result as the last words", async () => {
    const { asked, hands } = worker();
    expect(await hands.taken("t", result())).toBe(true);
    expect(asked).toHaveBeenCalledExactlyOnceWith("t");
    expect([hands.endsNow("t"), hands.endsNow("t")]).toEqual([true, false]);
    expect(hands.closing("t", "turn-1", true)).toBe("The date helper is built and tested.");
    expect(hands.closing("t", "turn-1", true)).toBeNull();
  });

  it("goes on as before when the engine cannot end the turn, or fails to", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const finish of [async () => false, async () => { throw new Error("the engine is gone"); }]) {
      const { hands } = worker(finish);
      expect(await hands.taken("t", result())).toBe(false);
      expect(hands.endsNow("t")).toBe(false);
      expect(hands.closing("t", "turn-1", true)).toBeNull();
    }
    expect(said).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("the engine is gone"));
  });

  it("does not ask an engine with no running turn", async () => {
    const { now, asked, hands } = worker();
    now.turn = undefined;
    expect(await hands.taken("t", result())).toBe(false);
    expect(asked).not.toHaveBeenCalled();
  });

  it("keeps the result for a turn that ends while its engine still answers", async () => {
    let closed: string | null = null;
    const { hands } = worker(async () => { closed = hands.closing("t", "turn-1", true); return true; });
    await hands.taken("t", result());
    expect(closed).toBe("The date helper is built and tested.");
    // Nothing is left over for the thread's next turn.
    expect(hands.closing("t", "turn-1", true)).toBeNull();
  });

  it("adds nothing when the bot spoke after handing in, or its turn did not end well", async () => {
    const spoke = worker();
    await spoke.hands.taken("t", result());
    spoke.now.words = "One more thing: the README is old.";
    expect(spoke.hands.closing("t", "turn-1", true)).toBeNull();

    const failed = worker();
    await failed.hands.taken("t", result());
    expect(failed.hands.closing("t", "turn-1", false)).toBeNull();
  });

  it("never reaches a later turn or another thread", async () => {
    const { now, hands } = worker();
    await hands.taken("t", result());
    expect(hands.endsNow("other")).toBe(false);
    expect(hands.closing("other", "turn-1", true)).toBeNull();
    now.turn = "turn-2";
    expect(hands.endsNow("t")).toBe(false);
    expect(hands.closing("t", "turn-2", true)).toBeNull();
  });
});
