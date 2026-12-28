// What a restart cuts off (cut-turns.ts), on a transcript in memory: a kill
// leaves the file as it was, an orderly stop closes it, and the next start
// reads it either way.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CutTurns, NotedSpeakers, OUTCOME_UNKNOWN, type CutFate, type CutTurnHooks } from "./cut-turns.ts";
import type { Message } from "./store.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const CUT = "error: turn interrupted — Hattera restarted";
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => removeTempDir(dir))); });

function world() {
  const dir = mkdtempSync(join(tmpdir(), "cut-turns-"));
  dirs.push(dir);
  const threads = new Map<string, Message[]>();
  const rows = (threadId: string) => threads.get(threadId) ?? threads.set(threadId, []).get(threadId)!;
  let clock = 1_000;
  let id = 0;
  const say = (threadId: string, message: Partial<Message>) => {
    const row = { id: `m${++id}`, role: "bot", kind: "activity", at: ++clock, ...message } as Message;
    rows(threadId).push(row);
    return row;
  };
  const w = {
    fate: { goesOn: false, said: false, told: false } as CutFate | null,
    about: {} as ReturnType<CutTurnHooks["about"]>,
    card: false,
    gone: new Set<string>(),
    changed: vi.fn(),
    file: join(dir, "running-turns.json"),
    say,
    call: (threadId: string, name: string, tool: Partial<NonNullable<Message["tool"]>> = {}, from?: Message["from"]) =>
      say(threadId, { tool: { name, itemId: `item-${id}`, ...tool }, ...(from ? { from } : {}) }),
    names: (threadId: string) => rows(threadId).map((message) => message.tool?.name).filter(Boolean),
    tool: (message: Message) => rows([...threads].find(([, list]) => list.some((row) => row.id === message.id))![0]).find((row) => row.id === message.id)!.tool!,
    start(): CutTurns {
      return new CutTurns(w.file, {
        exists: ({ threadId }) => !w.gone.has(threadId),
        messages: (threadId) => rows(threadId),
        patch: (threadId, messageId, tool) => { const list = rows(threadId); const at = list.findIndex((row) => row.id === messageId); list[at] = { ...list[at]!, tool }; },
        append: ({ threadId, botId }, tool) => void say(threadId, { tool, from: { botId, name: botId, color: "blue" } }),
        about: () => w.about,
        fate: (_turn, stopping) => (stopping && w.fate?.goesOn ? null : w.fate),
        openCard: () => w.card,
        changed: w.changed,
        now: () => ++clock,
      });
    },
    /** A kill: nothing of the old process runs again. */
    restart(): CutTurns { const next = w.start(); next.settle(); return next; },
  };
  return w;
}

describe("a turn a restart cut off", () => {
  it.each(["kill", "stop"] as const)("ends in its conversation, its open call says that nobody knows, and the bot and the person are told once (%s)", (how) => {
    const w = world();
    const before = w.start();
    // An earlier turn's own trouble is not touched.
    const old = w.call("t", "mail__read", {});
    before.begin("t", "ada");
    const done = w.call("t", "calendar__list", { ok: true });
    const sent = w.call("t", "mail__send", { input: '{"to":"grandma@example.test"}' });
    const wait = w.say("t", { tool: { name: "Waiting for wiki to answer" } });
    if (how === "stop") before.close();
    const after = w.restart();

    expect(w.tool(sent)).toMatchObject({ ok: false, outcomeUnknown: true, output: OUTCOME_UNKNOWN });
    expect(w.tool(done)).toEqual({ name: "calendar__list", itemId: expect.any(String), ok: true });
    expect(w.tool(wait).ok).toBe(true);
    expect(w.tool(old)).not.toHaveProperty("ok");
    expect(w.names("t").filter((name) => name === CUT)).toHaveLength(1);
    expect(after.open()).toEqual([{ threadId: "t", botId: "ada", cutAt: expect.any(Number), calls: ['mail__send: {"to":"grandma@example.test"}'] }]);

    const note = after.note("t", "ada");
    expect(note).toContain("cut it off before it ended");
    expect(note).toContain('may or may not have been carried out:\n- mail__send: {"to":"grandma@example.test"}');
    expect(note).toContain("before you do it again");
    expect(note).toContain("did get an answer: calendar__list.");
    expect(after.note("t", "other")).toBe("");
    // Not marked twice by a start with nothing new.
    const again = w.restart();
    expect(w.names("t").filter((name) => name === CUT)).toHaveLength(1);
    // Said until a turn that carried it ends well; what the person saw stays seen.
    again.seen(again.open()[0]!);
    expect(again.open()).toEqual([]);
    again.begin("t", "ada");
    expect(again.note("t", "ada")).toContain("mail__send");
    again.end("t");
    again.begin("t", "ada");
    expect(again.note("t", "ada")).toContain("mail__send");
    again.read("t");
    again.end("t");
    expect(again.note("t", "ada")).toBe("");
    expect(JSON.parse(readFileSync(w.file, "utf8"))).toEqual({ running: [], cut: [] });
  });

  it("says that a plain answer was cut, naming no call", () => {
    const w = world();
    w.start().begin("t", "ada");
    const after = w.restart();
    expect(w.names("t")).toEqual([CUT]);
    expect(after.note("t", "ada")).toBe("[Hattera restarted while your previous turn here was running and cut it off before it ended. Check what it already did before you repeat any of it.]");
    expect(after.open()).toMatchObject([{ calls: [] }]);
  });

  it("leaves a turn that ended alone", () => {
    const w = world();
    const before = w.start();
    before.begin("t", "ada");
    w.call("t", "mail__send", {});
    before.end("t");
    const after = w.restart();
    expect(w.names("t")).toEqual(["mail__send"]);
    expect(after.note("t", "ada")).toBe("");
    expect(after.open()).toEqual([]);
  });

  it("leaves the list when the person writes there, and the bot is still told", () => {
    const w = world();
    w.start().begin("t", "ada");
    const after = w.start();
    // The start puts the person's earlier words back first.
    after.answered("t");
    after.settle();
    expect(after.open()).toHaveLength(1);
    after.answered("elsewhere");
    expect(after.open()).toHaveLength(1);
    after.answered("t");
    expect(after.open()).toEqual([]);
    expect(after.note("t", "ada")).not.toBe("");
  });

  it("leaves its end to what goes on with it, and still names the open call to the bot", () => {
    const w = world();
    w.fate = { goesOn: true, said: false, told: false };
    const before = w.start();
    before.begin("t", "ada");
    const run = w.call("t", "Bash", { input: "git push" });
    before.close();
    expect(w.tool(run).outcomeUnknown).toBe(true);
    const after = w.restart();
    expect(w.names("t")).toEqual(["Bash"]);
    expect(after.open()).toEqual([]);
    expect(after.note("t", "ada")).toMatch(/^\[The answer to this call never came, so it may or may not have been carried out:\n- Bash: git push\n/);
  });

  it.each([
    ["the person hears of it in another way", (w: ReturnType<typeof world>) => { w.fate = { goesOn: false, said: false, told: true }; }],
    ["another bot waits for it", (w: ReturnType<typeof world>) => { w.about = { asked: true }; }],
    ["a card there waits for the person", (w: ReturnType<typeof world>) => { w.card = true; }],
  ])("is not listed a second time when %s", (_why, set) => {
    const w = world();
    set(w);
    w.start().begin("t", "ada");
    const after = w.restart();
    expect(w.names("t")).toEqual([CUT]);
    expect(after.open()).toEqual([]);
    expect(after.note("t", "ada")).not.toBe("");
  });

  it("hands out the wait of a delegated turn once", () => {
    const w = world();
    w.about = { asked: true, watch: { toBotId: "ada", taskId: "task-1" } };
    w.start().begin("t", "ada");
    const after = w.restart();
    expect(after.takeWaits()).toMatchObject([{ threadId: "t", watch: { toBotId: "ada", taskId: "task-1" } }]);
    expect(after.takeWaits()).toEqual([]);
    expect(w.restart().takeWaits()).toEqual([]);
  });

  it("keeps the wait from the stop's own teardown, so that its end is told once", () => {
    const w = world();
    const before = w.start();
    before.begin("alone", "ada");
    w.about = { asked: true, watch: { toBotId: "ada", taskId: "task-1" } };
    before.begin("t", "ada");
    expect(before.keepsWait("t")).toBe(false);
    before.close();
    expect(before.keepsWait("t")).toBe(true);
    expect(before.keepsWait("alone")).toBe(false);
    const after = w.restart();
    expect(after.takeWaits()).toHaveLength(1);
    expect(after.keepsWait("t")).toBe(false);
  });

  it("tells of both turns when the one that read the note is cut too", () => {
    const w = world();
    const first = w.start();
    first.begin("t", "ada");
    w.call("t", "pay_invoice", { input: "invoice 7" });
    const second = w.restart();
    second.begin("t", "ada");
    second.note("t", "ada");
    w.call("t", "send_mail", { input: "to Eli" });
    const note = w.restart().note("t", "ada");
    expect(note).toContain("- pay_invoice: invoice 7\n- send_mail: to Eli");
  });

  it("counts an answer that still came during the stop", () => {
    const w = world();
    const before = w.start();
    before.begin("t", "ada");
    const call = w.call("t", "Bash", { input: "make" });
    before.close();
    // Written by the event fold: the real end of the call.
    w.tool(call).ok = true;
    const after = w.restart();
    expect(after.open()).toMatchObject([{ calls: [] }]);
    expect(after.note("t", "ada")).toContain("did get an answer: Bash.");
  });

  it("notices a bot's turn in a room by its speaker, and only that bot's calls", () => {
    const w = world();
    const speakers = new NotedSpeakers<{ botId: string }>(w.start());
    speakers.set("room", { botId: "ada" });
    speakers.delete("room");
    speakers.set("room", { botId: "eli" });
    w.call("room", "Bash", { input: "npm publish" }, { botId: "eli", name: "Eli", color: "blue" });
    const after = w.restart();
    expect(after.open()).toMatchObject([{ threadId: "room", botId: "eli", calls: ["Bash: npm publish"] }]);
    expect(after.note("room", "ada")).toBe("");
    expect(after.note("room", "eli")).toContain("npm publish");
  });

  it("forgets a conversation that is gone, and starts without a readable file", () => {
    const w = world();
    w.start().begin("t", "ada");
    w.gone.add("t");
    expect(w.restart().open()).toEqual([]);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    writeFileSync(w.file, "{ half");
    const after = w.restart();
    expect(said).toHaveBeenCalledOnce();
    said.mockRestore();
    after.begin("t", "ada");
    expect(JSON.parse(readFileSync(w.file, "utf8")).running).toHaveLength(1);
  });
});
