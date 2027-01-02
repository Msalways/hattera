// Boards over a real hattera.db with a scripted model: what starts when, what
// the asker is told, and that everything ends with the turn that asked.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { HELPERS_AT_ONCE, type HelperTask } from "../../shared/helpers.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import type { HelperModel } from "./models.ts";
import { createHelpers, HELPERS_PER_TURN, type HelperServiceDeps } from "./service.ts";
import { createHelperStore } from "./store.ts";

const opened: Hdb[] = [];
afterEach(() => { for (const hdb of opened.splice(0)) hdb.close(); });

const ANN = { botId: "ann", threadId: "t1", generation: "g1" };
const answer = (text: string, more: object = {}) => JSON.stringify({ answer: text, ...more });
const question = (prompt: string) => /The question:\n(.*)/.exec(prompt)![1]!;

function rig(say: (prompt: string, signal: AbortSignal) => string | Promise<string>, more: Partial<HelperServiceDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "omb-helpers-"));
  writeFileSync(join(dir, "a.txt"), "the price is 4\n");
  const hdb = openHdb({ dataDir: dir, appVersion: "9.9.9" });
  opened.push(hdb);
  let clock = 0;
  const now = () => ++clock;
  const store = createHelperStore(hdb.db, now);
  const prompts: string[] = [], booked: string[] = [], levels: string[] = [];
  const model: HelperModel = {
    instanceId: "acct", driverKind: "any", model: "small",
    call: async (prompt, signal, book) => {
      prompts.push(prompt);
      const text = await say(prompt, signal);
      book({ model: "small", input: 10, output: 2 });
      return text;
    },
  };
  const helpers = createHelpers({
    store: () => store, folder: () => ({ path: dir, secret: [] }), now, waitMs: 2_000, changed: () => {},
    model: async (level) => { levels.push(level); return model; },
    book: (caller) => { booked.push(caller.threadId); return 0.5; }, ...more,
  });
  const task = (name: string): HelperTask => helpers.boards("t1").flatMap((board) => board.tasks).find((one) => one.name === name)!;
  return { helpers, store, prompts, booked, levels, task, board: () => helpers.boards("t1")[0]!.id };
}
/** Never answers until it is stopped. */
const hangs = (_: string, signal: AbortSignal) => new Promise<string>((_done, fail) => signal.addEventListener("abort", () => fail(new Error("aborted"))));

describe("run_helpers", () => {
  it("answers in the same call, and books each call to the asker", async () => {
    const { helpers, booked, levels, task } = rig((prompt) => (prompt.includes("the price is 4") ? answer("4") : '{"look":[{"read":"a.txt"}]}'));
    const said = await helpers.run(ANN, { tasks: [{ name: "price", question: "What is the price?" }] });
    expect(said.status).toBe(200);
    expect(said.body.text).toContain("## price: answered\n4");
    expect(booked).toEqual(["t1", "t1"]);
    expect(levels).toEqual(["easy"]);
    expect(task("price")).toMatchObject({ state: "done", looked: ["read a.txt"], tokens: { input: 20, output: 4 }, costUsd: 1, model: { instanceId: "acct", model: "small" } });
  });

  it("starts a step when what it builds on is there, and gives it those answers", async () => {
    const { helpers, prompts } = rig((prompt) => answer(`answer to ${question(prompt)}`));
    await helpers.run(ANN, { tasks: [{ name: "sum", question: "three", after: ["one", "two"] }, { name: "one", question: "one" }, { name: "two", question: "two" }] });
    expect(prompts.map(question)).toEqual(["one", "two", "three"]);
    expect(prompts[2]).toContain('What "one" found out:\nanswer to one');
    expect(prompts[2]).toContain("answer to two");
  });

  it("keeps to a few at once", async () => {
    let now = 0, most = 0;
    const { helpers } = rig(async () => {
      most = Math.max(most, ++now);
      await new Promise((done) => setTimeout(done, 5));
      now--;
      return answer("ok");
    });
    await helpers.run(ANN, { tasks: Array.from({ length: 8 }, (_, index) => ({ name: `t${index}`, question: "q" })) });
    expect(most).toBe(HELPERS_AT_ONCE);
  });

  it("grows a board, tells only what is new, and marks what a new answer leaves behind", async () => {
    let price = 4;
    const { helpers, board, task } = rig((prompt) => answer(question(prompt) === "price" ? `it is ${price}` : "twice that"));
    await helpers.run(ANN, { tasks: [{ name: "price", question: "price" }] });
    const grown = await helpers.run(ANN, { board: board(), tasks: [{ name: "double", question: "double", after: ["price"] }] });
    expect(grown.body.text).toContain("twice that");
    expect(grown.body.text).not.toContain("it is 4");
    expect(grown.body.text).toContain("Told before: price");
    price = 5;
    const again = await helpers.run(ANN, { board: board(), tasks: [{ name: "price", question: "price" }] });
    expect(again.body.text).toContain("it is 5");
    expect(again.body.text).toContain("has changed since: double");
    expect(task("double").outdated).toBe(true);
    expect(helpers.boards("t1")).toHaveLength(1);
  });

  it("skips what builds on a task without an answer, all the way down", async () => {
    const { helpers, prompts, task } = rig(() => "not json");
    const said = await helpers.run(ANN, { tasks: [{ name: "a", question: "a" }, { name: "b", question: "b", after: ["a"] }, { name: "c", question: "c", after: ["b"] }] });
    expect(["a", "b", "c"].map((name) => task(name).state)).toEqual(["failed", "skipped", "skipped"]);
    expect(said.body.text).toContain('"a", which it builds on, has no answer');
    expect(prompts.every((prompt) => question(prompt) === "a")).toBe(true);
  });

  it("gives what is there when the wait is over, and the rest on the next call", async () => {
    let release = () => {};
    const { helpers, board } = rig((prompt) => (question(prompt) === "slow" ? new Promise((done) => { release = () => done(answer("at last")); }) : answer("quick one")), { waitMs: 40 });
    const first = await helpers.run(ANN, { tasks: [{ name: "slow", question: "slow" }, { name: "quick", question: "quick" }] });
    expect(first.body.text).toContain("quick one");
    expect(first.body.text).toContain("Still at work: slow (working)");
    const next = helpers.run(ANN, { board: board() });
    release();
    const text = String((await next).body.text);
    expect(text).toContain("at last");
    expect(text).not.toContain("quick one");
  });

  it("ends with the turn that asked, and only then", async () => {
    const { helpers, task } = rig(hangs);
    const asked = helpers.run(ANN, { tasks: [{ name: "a", question: "a" }, { name: "b", question: "b", after: ["a"] }] });
    helpers.turnEnded("t1", "another turn");
    expect(task("a").state).toBe("working");
    helpers.turnEnded("t1", "g1");
    expect((await asked).body.text).toContain("the turn that asked ended");
    expect([task("a").state, task("b").state]).toEqual(["stopped", "stopped"]);
  });

  it("stops when the person says so", async () => {
    const { helpers, task } = rig(hangs);
    const asked = helpers.run(ANN, { tasks: [{ name: "a", question: "a" }] });
    expect(helpers.stopThread("t2")).toBe(0);
    expect(helpers.stopThread("t1")).toBe(1);
    await asked;
    expect(task("a")).toMatchObject({ state: "stopped", problem: "stopped by the person" });
  });

  it("says why a task has no model, and starts no step on it", async () => {
    const { helpers } = rig(() => answer("x"), { model: async () => { throw new Error("no model can do it now: none is signed in"); } });
    expect((await helpers.run(ANN, { tasks: [{ name: "a", question: "a" }] })).body.text).toContain("none is signed in");
  });

  it("refuses a plan it cannot carry out, before anything starts", async () => {
    const { helpers, prompts, board } = rig(() => answer("x"));
    const refused = async (body: unknown, caller = ANN) => { const said = await helpers.run(caller, body); return `${said.status} ${String(said.body.error)}`; };
    const q = (name: string, after?: string[]) => ({ name, question: "q", ...(after ? { after } : {}) });
    expect(await refused({ tasks: [q("a", ["b"]), q("b", ["a"])] })).toContain("wait for each other: a, b");
    expect(await refused({ tasks: [q("a", ["zzz"])] })).toContain('"zzz", which is not on the board');
    expect(await refused({ tasks: [q("a"), q("a")] })).toContain('two tasks are named "a"');
    expect(await refused({ tasks: Array.from({ length: 13 }, (_, index) => q(`t${index}`)) })).toContain("at most 12");
    expect(await refused({ tasks: [{ name: "a" }] })).toContain("tasks[0].question");
    expect(await refused({ tasks: [{ ...q("a"), difficulty: "epic" }] })).toContain("unknown difficulty epic");
    expect(await refused({})).toContain("400 tasks is required");
    expect(prompts).toEqual([]);
    await helpers.run(ANN, { tasks: [q("a")] });
    expect(await refused({ board: board() }, { ...ANN, botId: "bea" })).toContain("404");
    expect(await refused({ board: board() }, { ...ANN, threadId: "t2" })).toContain("404");
  });

  it("gives one turn only so many", async () => {
    const { helpers, board } = rig(() => answer("x"));
    const ten = Array.from({ length: 12 }, (_, index) => ({ name: `t${index}`, question: "q" }));
    for (let started = 0; started < HELPERS_PER_TURN; started += 12) expect((await helpers.run(ANN, { ...(started ? { board: board() } : {}), tasks: ten })).status).toBe(200);
    expect((await helpers.run(ANN, { board: board(), tasks: [ten[0]] })).status).toBe(429);
    expect((await helpers.run({ ...ANN, generation: "g2" }, { board: board(), tasks: [ten[0]] })).status).toBe(200);
  });

  it("is off without routing", async () => {
    const { helpers } = rig(() => answer("x"), { store: () => null });
    expect((await helpers.run(ANN, { tasks: [{ name: "a", question: "a" }] })).status).toBe(409);
    expect(helpers.boards("t1")).toEqual([]);
  });

  it("marks what a stop of Hattera cut, and goes with its conversation", async () => {
    const { helpers, store, task } = rig(hangs, { waitMs: 5 });
    await helpers.run(ANN, { tasks: [{ name: "a", question: "a" }] });
    store.endLeftovers("Hattera was stopped while it worked");
    expect(task("a")).toMatchObject({ state: "stopped", problem: "Hattera was stopped while it worked" });
    store.drop("t1");
    expect(helpers.boards("t1")).toEqual([]);
    helpers.turnEnded("t1", "g1");
  });
});
