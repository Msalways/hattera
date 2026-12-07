// 1b-08: a room run's own engine session is closed when the run ends; a
// timed-out run's only once the engine confirmed the stop.
import { describe, expect, it, vi } from "vitest";

import { closeRoomRunSession, closeWhenStopped } from "./room-session-close.ts";

describe("closing a room run's session (1b-08)", () => {
  it("closes the run's own key", () => {
    const closeSession = vi.fn(async () => {});
    closeRoomRunSession({ closeSession }, "room-thread", "run-1");
    expect(closeSession).toHaveBeenCalledWith("run-1");
  });

  it("never closes the thread's own session (a 1:1 chat, a worker thread)", () => {
    const closeSession = vi.fn(async () => {});
    closeRoomRunSession({ closeSession }, "thread-1", "thread-1");
    expect(closeSession).not.toHaveBeenCalled();
  });

  it("a driver without closeSession: no call, no error", () => {
    expect(() => closeRoomRunSession({}, "room-thread", "run-1")).not.toThrow();
  });

  it("reports a failed close instead of throwing", async () => {
    const warn = vi.fn();
    closeRoomRunSession({ closeSession: async () => { throw new Error("gone"); } }, "room-thread", "run-1", warn);
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining("run-1: gone")));
  });
});

describe("a timed-out run still stopping (1b-08)", () => {
  const signal = (running: { value: boolean }) => {
    let listener: (() => void) | null = null;
    const unsubscribe = vi.fn(() => { listener = null; });
    return {
      watch: { stillRunning: () => running.value, onStopped: (stopped: () => void) => { listener = stopped; return unsubscribe; } },
      report: () => listener?.(),
      unsubscribe,
    };
  };

  it("closes at once when the engine's turn is already gone", () => {
    const close = vi.fn();
    const { watch, unsubscribe } = signal({ value: false });
    closeWhenStopped(watch, close);
    expect(close).toHaveBeenCalledTimes(1);
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it("is not closed until the engine confirms the stop, then once", () => {
    const close = vi.fn();
    const running = { value: true };
    const { watch, report, unsubscribe } = signal(running);
    closeWhenStopped(watch, close);
    expect(close).not.toHaveBeenCalled();
    running.value = false;
    report();
    report();
    expect(close).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("a stop reported while subscribing closes once and unsubscribes", () => {
    const close = vi.fn();
    const unsubscribe = vi.fn();
    closeWhenStopped({ stillRunning: () => true, onStopped: (stopped) => { stopped(); return unsubscribe; } }, close);
    expect(close).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });
});
