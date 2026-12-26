import { describe, expect, it } from "vitest";

import { rightNowLine, roomActivityVisible, roomTaskStatus, taskDoneMet } from "./room-activity";
import type { Presence } from "../../shared/api/presence";
import type { Message } from "@/state/store";

const chip = (partial: Partial<Message>): Message => ({
  id: "m",
  role: "bot",
  kind: "activity",
  at: 1,
  tool: { name: "Read a file", ok: true },
  ...partial,
});

describe("roomActivityVisible", () => {
  it("hides an ordinary finished step unless tool calls are on", () => {
    expect(roomActivityVisible(chip({}), false)).toBe(false);
    expect(roomActivityVisible(chip({}), true)).toBe(true);
  });

  it("never shows the line that only ends a helper's row", () => {
    const line = chip({ tool: { name: "Ada — failed", ok: false }, roomRequest: { id: "n1", phase: "result", requestId: "n1", status: "failed", rowOnly: true } });
    expect(roomActivityVisible(line, false)).toBe(false);
    expect(roomActivityVisible(line, true)).toBe(false);
  });

  // an engine running another model than the saved one says so; with tool
  // calls off (the default) that notice used to vanish with the tool steps
  it("always shows a stopped turn, a model notice and a recovery row", () => {
    expect(roomActivityVisible(chip({ tool: { name: "stopped: Stopped", ok: true } }), false)).toBe(true);
    expect(roomActivityVisible(chip({ tool: { name: "notice: OpenCode no longer offers a, so this conversation uses b.", ok: true } }), false)).toBe(true);
    expect(roomActivityVisible(chip({ tool: { name: "recovery: Automatic recovery: trying a backup once.", ok: true } }), false)).toBe(true);
  });

  it("always shows a failure", () => {
    expect(roomActivityVisible(chip({ tool: { name: "Ran a command", ok: false } }), false)).toBe(true);
    expect(roomActivityVisible(chip({ tool: { name: "error: engine missing" } }), false)).toBe(true);
  });

  // the trace that a teammate was consulted must not depend on a developer
  // flag that is off for everyone
  it("always shows an opened-thread chip, the only trace a bot started a thread", () => {
    const opened = chip({
      tool: { name: "Opened thread #QA PR 245 on Scout", ok: true },
      threadRef: { botId: "scout", threadId: "qa-245", title: "QA PR 245" },
    });
    expect(roomActivityVisible(opened, false)).toBe(true);
  });

  it("always shows a bot-to-bot comm chip", () => {
    const comm = chip({
      tool: { name: "Messaged @Ada" },
      comm: { groupId: "g1", withBotId: "ada", withName: "Ada", withColor: "teal" },
    });
    expect(roomActivityVisible(comm, false)).toBe(true);
  });

  it("is not for text or cards", () => {
    expect(roomActivityVisible(chip({ kind: "text", text: "hi", tool: undefined }), true)).toBe(false);
  });
});

describe("room task status, done check and Right now (UI-31)", () => {
  const card = (runStatus: "succeeded" | "failed", outcome: "done" | "partial" | null): Message => chip({
    runCard: { runId: "r", runStatus, outcome, failureClass: null, summary: "", truncated: false, requested: { instanceId: "i", model: "m" }, actualModel: null, blockers: [], report: "" },
  });

  it("gives a tab needs you, working, done or nothing", () => {
    expect(roomTaskStatus({ closed: true, busy: true })).toBe("done");
    expect(roomTaskStatus({ activity: "waiting-on-you", busy: true })).toBe("needs_you");
    expect(roomTaskStatus({ busy: true })).toBe("working");
    expect(roomTaskStatus({})).toBeNull();
  });

  it("meets the done check only when the newest run that reported finished the work", () => {
    expect(taskDoneMet([])).toBe(false);
    expect(taskDoneMet([chip({}), card("succeeded", "done"), chip({ kind: "text" })])).toBe(true);
    expect(taskDoneMet([card("succeeded", "done"), card("succeeded", "partial")])).toBe(false);
    expect(taskDoneMet([card("succeeded", "done"), card("failed", null)])).toBe(false);
    expect(taskDoneMet([card("failed", null), card("succeeded", "done")])).toBe(true);
  });

  it("words one member's line from its ring and presence", () => {
    const presence = (extra: Partial<Presence>): Presence => ({ botId: "b", state: "working", since: 1, where: null, last: null, ...extra });
    expect(rightNowLine({ name: "Scout", ring: "working", presence: presence({ line: { kind: "tool", tool: "read", subject: "a.ts, b.ts" } }), failure: null, place: null })).toBe("Scout: Reading a.ts, b.ts");
    expect(rightNowLine({ name: "Quill", ring: "needs_you", presence: presence({ state: "needs_you", line: { kind: "ask", text: "Pick a headline?" } }), failure: null, place: null })).toBe("Quill: Asks you: Pick a headline?");
    expect(rightNowLine({ name: "Quill", ring: "needs_you", presence: null, failure: null, place: null })).toBe("Quill waiting for you");
    expect(rightNowLine({ name: "Builder", ring: "working", presence: presence({}), failure: null, place: "Fix failing test" })).toBe("Builder in Fix failing test");
    expect(rightNowLine({ name: "Builder", ring: "working", presence: undefined, failure: null, place: null })).toBe("Builder working");
    expect(rightNowLine({ name: "Hazel", ring: "failed", presence: null, failure: "Last turn failed: rate limited", place: null })).toBe("Hazel: Last turn failed: rate limited");
    expect(rightNowLine({ name: "Pepper", ring: null, presence: presence({}), failure: null, place: "x" })).toBeNull();
  });
});
