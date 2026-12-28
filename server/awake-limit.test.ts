// A limit for the other side counts only time in which both could work: a
// sleep or a pause is not the other side being slow.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { awakeLimit, awakeSignal } from "./awake-limit.ts";

let paused = 0;
beforeEach(() => {
  paused = 0;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  // The clock goes on during a pause; timers do not run.
  vi.spyOn(performance, "now").mockImplementation(() => Date.now() + paused);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it("ends after its time, and not before", () => {
  const expired = vi.fn();
  awakeLimit(8_500, expired);
  vi.advanceTimersByTime(8_499);
  expect(expired).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(expired).toHaveBeenCalledTimes(1);
});

it("does not count an hour's pause", () => {
  const expired = vi.fn();
  awakeLimit(5_000, expired);
  vi.advanceTimersByTime(2_000);
  paused = 3_600_000;
  // The step under way is overdue: it is walked again, not counted.
  vi.advanceTimersByTime(3_999);
  expect(expired).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(expired).toHaveBeenCalledTimes(1);
});

it("still ends on a computer so busy that every step is late", () => {
  const expired = vi.fn();
  awakeLimit(5_000, expired);
  for (let step = 0; step < 10; step += 1) { paused += 60_000; vi.advanceTimersByTime(1_000); }
  expect(expired).toHaveBeenCalledTimes(1);
});

it("does nothing after it was cancelled", () => {
  const expired = vi.fn();
  awakeLimit(1_000, expired).cancel();
  vi.advanceTimersByTime(5_000);
  expect(expired).not.toHaveBeenCalled();
});

it("ends a signal like a timeout", async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  const signal = awakeSignal(50);
  expect(signal.aborted).toBe(false);
  await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
  expect(signal.reason).toMatchObject({ name: "TimeoutError" });
});
