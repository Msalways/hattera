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
    expect(readServerFrame({ kind: "run.changed" }, report)).toBeNull();
    expect(report.mock.calls[0]![0].kind).toBe("run.changed");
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
      expect(readServerFrame({ kind: "run.changed" }, report, false)).toBeNull();
      expect(report.mock.calls[0]![0].kind).toBe("run.changed");
    });
  });
});
