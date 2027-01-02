// A delegated worker's turn ends with its result, on the real server with the
// gated fake Claude. The worker's engine hands the result in itself, through
// the agents server it was launched with, and its hook then asks the harness
// whether the turn is over. Its finish gate is never opened: a turn that went
// on after the result would stay open, and its run would never end.
// A lead's turn ends the same way with its last hand-off, when that carries
// what the person is told.
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const SUMMARY = "The date helper is built and tested.";
const QUESTION = "Should it accept a time zone?";
const HANDS_OFF = join(tmpdir(), `omb-hands-off-${process.pid}.json`);

describe("a worker's turn ends with its result", () => {
  let h: SpineHarness;

  beforeAll(async () => {
    h = await startSpineHarness({ prefix: "omb-hand-in-", seededInstances: 1, instances: () => ({}),
      env: { FAKE_CLAUDE_HOOKS: "1", FAKE_CLAUDE_HANDS_OFF: HANDS_OFF, FAKE_CLAUDE_HANDS_IN: JSON.stringify({ status: "done", summary: SUMMARY, open_questions: [QUESTION] }) } });
  }, 60_000);

  afterAll(async () => { await h?.stop(); });

  it("ends the turn there, leaves the result as the worker's last words, and wakes the lead with it", async () => {
    const { model } = (await h.usableModels())[0]!;
    const lead = await h.createBot("Lead", "gated", model);
    const worker = await h.createBot("Worker", "gated", model);
    await h.holdLead(lead, "Build the date helper.");
    const sent = await h.proxyCall(lead.threadId, "delegate", { bot_id: worker.id, title: "Date helper",
      brief: { goal: "Build the date helper.", done_check: "its tests pass" }, selection: { instance_id: "gated", model }, reason: "the only engine here" });
    expect(sent.isError, sent.text).toBe(false);
    h.release(lead.threadId);

    const run = () => h.query("SELECT status, thread_id, result_json FROM runs WHERE bot_id = ?", worker.id)[0];
    await expect.poll(() => run()?.status, { timeout: 60_000 }).toBe("succeeded");
    expect(JSON.parse(run().result_json)).toMatchObject({ status: "done", summary: SUMMARY, openQuestions: [QUESTION] });

    const said = (await h.messages(run().thread_id)).filter((message) => message.role === "bot" && message.kind === "text" && message.text);
    expect(said.map((message) => message.text)).toEqual([`${SUMMARY}\n\nOpen questions:\n- ${QUESTION}`]);
    await expect.poll(async () => (await h.messages(lead.threadId)).some((message) => (message.text ?? "").includes(SUMMARY)), { timeout: 30_000 }).toBe(true);
  }, 120_000);

  it("ends the lead's turn with its last hand-off, with what the person is told as its last words", async () => {
    const { model } = (await h.usableModels())[0]!;
    const lead = await h.createBot("Lead two", "gated", model);
    const worker = await h.createBot("Worker two", "gated", model);
    const tell = "Worker two builds the date helper. I tell you when it is checked.";
    writeFileSync(HANDS_OFF, JSON.stringify({ bot_id: worker.id, title: "Date helper", tell,
      brief: { goal: "Build the date helper.", done_check: "its tests pass", decisions: [] }, selection: { instance_id: "gated", model }, reason: "the only engine here" }));
    // Its gate is never opened: a turn that went on would not end, and the
    // run, which starts when it ends, would never start.
    expect((await h.api("POST", `/api/bots/${lead.id}/messages`, { text: "Build the date helper.", threadId: lead.threadId })).status).toBe(202);
    const run = () => h.query("SELECT status FROM runs WHERE bot_id = ?", worker.id)[0];
    await expect.poll(() => run()?.status, { timeout: 60_000 }).toBe("succeeded");
    const said = (await h.messages(lead.threadId)).filter((message) => message.role === "bot" && message.kind === "text" && message.text);
    expect(said[0]?.text).toBe(tell);
  }, 120_000);
});
