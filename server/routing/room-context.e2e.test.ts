// 1b-06 acceptance, end to end: speaker context in room task threads, on
// the real harness with the routing spine and features.taskThreads on and
// the gated fake Claude (each turn held until the test writes its gate,
// keyed by thread; every prompt a launch received is kept in
// <thread>.prompts.jsonl).
//
// One room, Lead its default responder, with its overview thread and a task
// thread with a card. Each thread is filled with 40 owner lines: one held
// turn, 39 lines queued behind it, which the drain runs as bursts. Then:
// - a turn in the task thread reads the card, the last 8 messages and the
//   "earlier messages" note; one in the overview reads its 30 lines;
// - usage rows weigh both turns: the task turn is lighter by at least 22
//   messages' bytes;
// - two consecutive Lead turns in the task thread share the stable-half hash;
// - a burst of 12 queued lines reaches the speaker whole;
// - a thread record that cannot be read fails visibly (the send is refused).
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import type { UsageRow } from "../usage-ledger.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const CARD = { brief: "Add the CSV export button to the report page", doneCheck: "pnpm test passes", openQuestions: ["Which columns?"] };
const PAD = "x".repeat(60);
const seedLine = (i: number) => `seed line ${String(i).padStart(2, "0")} ${PAD}`;

posixOnly("speaker context for task threads (1b-06)", () => {
  let h: SpineHarness;
  let groupId = "";
  let overview = "";
  let taskThread = "";

  const data = () => join(h.home, ".openmausbot");
  const groupState = async () => ((await h.api("GET", "/api/bots?messages=0")).body.groups as any[]).find((group) => group.id === groupId);
  const quiet = async (threadId: string) => {
    await expect.poll(async () => {
      const task = (await groupState())?.tasks.find((entry: any) => entry.threadId === threadId);
      return Boolean(task?.working) || (await h.messages(threadId)).some((message) => message.queued);
    }, { timeout: 30_000 }).toBe(false);
  };
  /** A line typed by the owner (a browser origin): an API send never joins a burst. */
  const say = async (threadId: string, text: string) => {
    const sent = await h.api("POST", `/api/groups/${groupId}/messages`, { text, threadId }, { origin: "http://localhost" });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    return sent.body;
  };
  /** Every string of one stream-json prompt, joined: the turn text. */
  const promptText = (value: unknown): string =>
    typeof value === "string" ? value : Array.isArray(value) ? value.map(promptText).join("") : value && typeof value === "object" ? Object.values(value).map(promptText).join("") : "";
  const prompts = (threadId: string): string[] => {
    const file = join(h.gates, `${threadId}.prompts.jsonl`);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => promptText(JSON.parse(line))) : [];
  };
  const usage = (threadId: string): UsageRow[] => {
    const dir = join(data(), "usage");
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => name.endsWith(".jsonl")).sort()
      .flatMap((name) => readFileSync(join(dir, name), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as UsageRow))
      .filter((row) => row.threadId === threadId);
  };
  const texts = async (threadId: string) => (await h.messages(threadId)).filter((message) => message.kind === "text" && message.text);
  /** Hold one turn, queue `lines` behind it, let them all drain. */
  const fill = async (threadId: string, lines: string[]) => {
    rmSync(join(h.gates, `${threadId}.gate`), { force: true });
    await say(threadId, lines[0]!);
    await expect.poll(() => h.dumpOf(threadId)?.pid, { timeout: 20_000 }).toBeTruthy();
    for (const line of lines.slice(1)) expect((await say(threadId, line)).queued).toBe(true);
    h.release(threadId);
    await quiet(threadId);
  };
  /** One more owner line, run to the end; its prompt and usage row. */
  const measure = async (threadId: string, line: string) => {
    const before = { prompts: prompts(threadId).length, usage: usage(threadId).length };
    await say(threadId, line);
    await expect.poll(() => usage(threadId).length, { timeout: 30_000 }).toBe(before.usage + 1);
    await quiet(threadId);
    const prompt = prompts(threadId).slice(before.prompts).find((text) => text.includes(line));
    expect(prompt, `no prompt carried ${line}`).toBeTruthy();
    // The text messages the turn could read: up to and including its line.
    const all = await texts(threadId);
    const read = all.slice(0, all.findIndex((message) => message.text === line) + 1);
    return { prompt: prompt!, row: usage(threadId).at(-1)!, read };
  };
  /** How a text message's first line opens in a room context. */
  const opening = (message: any) => `${message.role === "user" ? "User" : "Lead"}: ${String(message.text).split("\n")[0]}`;

  beforeAll(async () => {
    h = await startSpineHarness({ prefix: "omb-room-context-", seededInstances: 1, instances: () => ({}), features: { taskThreads: true } });
    h.release("peer");
    const model = (await h.pool()).entries.find((entry: any) => entry.instanceId === "gated").model as string;
    const lead = await h.createBot("Lead", "gated", model);
    const created = await h.api("POST", "/api/groups", {
      name: "Feature room", memberIds: [lead.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    groupId = created.body.group.id;
    overview = created.body.group.threadId;
    const task = await h.api("POST", `/api/routing/rooms/${groupId}/threads`, { kind: "task", title: "Export", card: CARD });
    expect(task.status, JSON.stringify(task.body)).toBe(201);
    taskThread = task.body.thread.threadId;
  }, 60_000);

  /** Both threads hold 40 owner lines; filled once, by the first test that runs. */
  let filled: Promise<void> | undefined;
  const seeded = () => filled ??= (async () => {
    const lines = Array.from({ length: 40 }, (_, i) => seedLine(i + 1));
    await fill(overview, lines);
    await fill(taskThread, lines);
  })();

  afterAll(async () => {
    await h?.stop();
  });

  it("a task turn reads the card, the last 8 messages and the earlier-messages note; an overview turn reads 30 lines; the task turn weighs 22 messages less", async () => {
    await seeded();
    const task = await measure(taskThread, "measure the task thread");
    const over = await measure(overview, "measure the overview thread");

    // The task thread: card first, then the note, then the window.
    expect(task.prompt).toContain(JSON.stringify({ brief: CARD.brief, done_check: CARD.doneCheck, open_questions: CARD.openQuestions }));
    const hidden = /^\[Earlier thread messages not shown here: (\d+)\. session_search and session_read reach them\.\]$/m.exec(task.prompt);
    expect(hidden, task.prompt.slice(0, 2_000)).toBeTruthy();
    expect(task.read.length).toBeGreaterThan(40);
    expect(Number(hidden![1])).toBe(task.read.length - 8);
    // The window opens right after the note, at the eighth text message from
    // the end. (The fake engine's replies quote their whole prompt, so older
    // lines can recur inside a reply; the window's start is what counts.)
    const afterNote = task.prompt.slice(hidden!.index + hidden![0].length).replace(/^\n+/, "");
    expect(afterNote.startsWith(opening(task.read.at(-8))), afterNote.slice(0, 300)).toBe(true);
    expect(task.prompt.indexOf(JSON.stringify(CARD.brief))).toBeLessThan(hidden!.index);
    expect(afterNote).toContain("User: measure the task thread");

    // The overview thread: today's window of 30, no card and no note.
    expect(over.prompt).not.toContain("Thread card");
    expect(over.prompt).not.toMatch(/^\[Earlier thread messages/m);
    expect(over.prompt).toContain(`\n${opening(over.read.at(-22))}`);

    // Usage rows: the whole prompt of the task turn is lighter by at least
    // 22 messages' bytes (each owner line is at least this long rendered).
    const weight = (row: UsageRow) => row.promptBytes!.stable + row.promptBytes!.volatile + row.promptBytes!.turn!;
    expect(task.row.promptBytes?.turn).toBeGreaterThan(0);
    expect(over.row.promptBytes?.turn).toBeGreaterThan(0);
    const messageBytes = Buffer.byteLength(`User: ${seedLine(1)}\n`);
    expect(weight(over.row) - weight(task.row)).toBeGreaterThanOrEqual(22 * messageBytes);
  }, 240_000);

  it("two consecutive turns of one bot in a task thread with the same card share the stable-half hash", async () => {
    await seeded();
    // A skill trigger ("android", the bundled phone skill) sits in the first
    // turn's window but not in the second's: chosen from the whole window,
    // as before 1b-06, the first turn's stable half would carry the skill
    // and the second's would not.
    await measure(taskThread, "an earlier line about the android build");
    const before = usage(taskThread).length;
    const burst = Array.from({ length: 8 }, (_, i) => `second turn line ${i + 1}`);
    await fill(taskThread, ["first of two turns", ...burst]);
    await expect.poll(() => usage(taskThread).length, { timeout: 30_000 }).toBe(before + 2);
    const [first, second] = usage(taskThread).slice(before);
    const turns = prompts(taskThread);
    const firstPrompt = turns.find((text) => text.includes("first of two turns") && !text.includes("second turn line 1"));
    const secondPrompt = turns.find((text) => text.includes("second turn line 8"));
    expect(firstPrompt).toContain("android");
    expect(secondPrompt).not.toContain("android");
    expect(first!.promptBytes?.stableHash).toMatch(/^[0-9a-f]{16}$/);
    expect(second!.promptBytes?.stableHash).toBe(first!.promptBytes?.stableHash);
    expect(second!.promptBytes?.stable).toBe(first!.promptBytes?.stable);
  }, 120_000);

  it("a burst of 12 queued owner lines reaches the speaker whole", async () => {
    await seeded();
    const burst = Array.from({ length: 12 }, (_, i) => `burst line ${String(i + 1).padStart(2, "0")}`);
    const before = prompts(taskThread).length;
    await fill(taskThread, ["hold the thread for a burst", ...burst]);
    const drained = prompts(taskThread).slice(before).find((text) => text.includes("burst line 12"));
    expect(drained, prompts(taskThread).slice(before).join("\n----\n").slice(0, 4_000)).toBeTruthy();
    for (const line of burst) expect(drained).toContain(line);
    expect(drained).toMatch(/^\[Earlier thread messages not shown here: \d+\./m);
  }, 120_000);

  it("a thread record that cannot be read fails visibly, never sending the overview window", async () => {
    await seeded();
    const before = prompts(taskThread).length;
    const messagesBefore = (await h.messages(taskThread)).length;
    // The server is running and may be writing: wait for it, as it does itself.
    const db = new DatabaseSync(join(data(), "hattera.db"), { timeout: 10_000 });
    try {
      db.exec("ALTER TABLE room_threads RENAME TO room_threads_hidden");
    } catch (error) { db.close(); throw error; }
    try {
      // The send is checked first (closed threads are read-only, which needs
      // the record): the owner gets the failure at once and nothing is
      // stored or queued. The turn-level failure line for a record lost
      // after the send is covered in room-context.test.ts.
      const sent = await h.api("POST", `/api/groups/${groupId}/messages`, { text: "this turn cannot read its card", threadId: taskThread }, { origin: "http://localhost" });
      expect(sent.status).toBe(503);
      expect(String(sent.body?.error)).toContain("could not read whether the thread");
      await quiet(taskThread);
      expect((await h.messages(taskThread)).length).toBe(messagesBefore);
      expect(prompts(taskThread).length).toBe(before);
    } finally {
      db.exec("ALTER TABLE room_threads_hidden RENAME TO room_threads");
      db.close();
    }
  }, 60_000);
});
