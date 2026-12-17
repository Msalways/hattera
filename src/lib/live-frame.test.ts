import { describe, expect, it, vi } from "vitest";

import { FrameContractError, readServerFrame } from "./live-frame";

const BOT = { id: "bot", threadId: "thread", name: "Bot", modelSelection: { instanceId: "engine", model: "m" } };

describe("readServerFrame", () => {
  it("returns the frame itself, with fields its schema leaves out", () => {
    const report = vi.fn();
    const frame = { kind: "bot", bot: { ...BOT, unread: true }, seq: 7 };
    expect(readServerFrame(frame, report)).toBe(frame);
    expect(report).not.toHaveBeenCalled();
  });

  it("reports and drops a frame that breaks its kind's contract", () => {
    const report = vi.fn();
    expect(readServerFrame({ kind: "message", threadId: "thread", message: { id: "m1", role: "bot" } }, report)).toBeNull();
    expect(report).toHaveBeenCalledTimes(1);
    const [error] = report.mock.calls[0]!;
    expect(error).toBeInstanceOf(FrameContractError);
    expect(error.kind).toBe("message");
    expect(error.issues.join(" ")).toContain("message");
  });

  it("reports and drops a kind the app's stream does not have", () => {
    const report = vi.fn();
    expect(readServerFrame({ kind: "lease.changed" }, report)).toBeNull();
    expect(report.mock.calls[0]![0].kind).toBe("lease.changed");
  });

  it("refuses a config frame without a section every server sends", () => {
    const report = vi.fn();
    expect(readServerFrame({ kind: "config", box: { configured: false } }, report)).toBeNull();
    expect(report).toHaveBeenCalledTimes(1);
  });

  it("checks shapes in development and tests by default", () => {
    expect(import.meta.env.DEV).toBe(true);
  });

  describe("in a production build (no shape check)", () => {
    it("passes a known kind through even when its shape drifts, so a strict schema never drops a real update", () => {
      const report = vi.fn();
      const frame = { kind: "message", threadId: "thread", message: { id: "m1", role: "bot" } };
      expect(readServerFrame(frame, report, false)).toBe(frame);
      expect(report).not.toHaveBeenCalled();
    });

    it("still reports and drops a kind the app's stream does not have", () => {
      const report = vi.fn();
      expect(readServerFrame({ kind: "lease.changed" }, report, false)).toBeNull();
      expect(report.mock.calls[0]![0].kind).toBe("lease.changed");
    });
  });

  describe("v2 frames (UI-06)", () => {
    const presence = { botId: "bot", state: "working", since: 1, where: { threadId: "thread", roomId: "room" }, last: null, line: { kind: "tool", tool: "edit", subject: "total.ts" }, model: "m" };
    const edit = { id: "tu-1", status: "done", startedAt: 1, durationMs: 4, type: "edit", path: "total.ts", added: 1, removed: 1, hunks: [{ lines: ["-a", "+b"] }], allowedBy: { by: "mode", mode: "edits" } };
    it.each([
      { kind: "presence.changed", presence },
      { kind: "presence.changed", presence: { botId: "bot", state: "idle", since: 1, where: null, last: { ok: true, at: 2 } } },
      { kind: "tool.event", botId: "bot", threadId: "thread", event: edit },
      { kind: "tool.event", botId: "bot", threadId: "thread", event: { id: "tu-2", status: "failed", startedAt: 1, type: "command", command: "pnpm test", exitCode: 1, tail: "1 failed", failureLines: ["FAIL cart"] } },
      { kind: "turn.changes", threadId: "thread", turnId: "turn", files: [{ path: "a.ts", status: "changed", added: 1, removed: 0, binary: false, undoable: true }] },
      { kind: "needs_you.changed", itemId: "i", botId: "bot", open: true },
      // A setup notice names an engine or model, not a bot.
      { kind: "needs_you.changed", itemId: "setup", open: false },
      { kind: "run.changed", runId: "r", threadId: "t", botId: "b", status: "waiting", waitKind: "quota", resultReady: false },
      { kind: "thread.changed", threadId: "thread" },
      { kind: "card.changed", threadId: "thread", messageId: "m", open: false },
      { kind: "health.changed", component: "spine", status: "degraded" },
    ])("accepts a $kind frame", (frame) => {
      const report = vi.fn();
      expect(readServerFrame(frame, report)).toBe(frame);
      expect(report).not.toHaveBeenCalled();
    });

    it.each([
      { kind: "presence.changed", presence: { ...presence, state: "busy" } },
      { kind: "tool.event", botId: "bot", threadId: "thread", event: { ...edit, added: "1" } },
      { kind: "tool.event", botId: "bot", threadId: "thread", event: { ...edit, type: "patch" } },
      { kind: "run.changed", runId: "r", status: "maybe", resultReady: false },
      { kind: "run.changed", runId: "r", status: "waiting", waitKind: "forever", resultReady: false },
    ])("drops a $kind frame that breaks its shape", (frame) => {
      const report = vi.fn();
      expect(readServerFrame(frame, report)).toBeNull();
      expect(report).toHaveBeenCalledTimes(1);
    });
  });
});
