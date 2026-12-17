// SP-7 fixture part: the sleep check's analysis on recorded samples, with no
// sleep and no helper started. The real sleep is the owner's (D8).
import { describe, expect, it } from "vitest";

import { gapsIn, GAP_MIN_MS, heartbeatPause, keepAwakeHelperOn, SAMPLE_MS } from "./sp7-sleep-check.mjs";

/** Samples a second apart, with `sleep` inserted after the `at`th. */
function samples(count, { at = -1, sleepMs = 0, monotonicStops = true } = {}) {
  const list = [];
  let wall = 1_000_000;
  let mono = 50;
  for (let index = 0; index < count; index += 1) {
    list.push({ wall, mono });
    wall += SAMPLE_MS;
    mono += SAMPLE_MS;
    if (index === at) {
      wall += sleepMs;
      if (!monotonicStops) mono += sleepMs;
    }
  }
  return list;
}

describe("SP-7 sleep check analysis", () => {
  it("sees a two-hour sleep on a monotonic clock that stops in sleep (macOS, Linux) by the wall clock", () => {
    const gaps = gapsIn(samples(10, { at: 4, sleepMs: 2 * 3_600_000 }));
    expect(gaps).toEqual([expect.objectContaining({ wallGap: 2 * 3_600_000, monoGap: 0, monotonicStops: true })]);
  });

  it("sees the same sleep on a monotonic clock that keeps counting by the late sample", () => {
    const gaps = gapsIn(samples(10, { at: 4, sleepMs: 2 * 3_600_000, monotonicStops: false }));
    expect(gaps).toEqual([expect.objectContaining({ wallGap: 0, monoGap: 2 * 3_600_000, monotonicStops: false })]);
  });

  it("does not take scheduling noise for a sleep", () => {
    expect(gapsIn(samples(10, { at: 4, sleepMs: GAP_MIN_MS - 1 }))).toEqual([]);
    expect(gapsIn(samples(10))).toEqual([]);
  });

  it("names the built-in helper by path only, and measures the engine's longest pause", () => {
    expect(keepAwakeHelperOn("darwin", (file) => file === "/usr/bin/caffeinate")).toBe("/usr/bin/caffeinate");
    expect(keepAwakeHelperOn("linux", (file) => file === "/bin/systemd-inhibit")).toBe("/bin/systemd-inhibit");
    expect(keepAwakeHelperOn("linux", () => false)).toBeNull();
    expect(keepAwakeHelperOn("freebsd", () => true)).toBeNull();
    expect(heartbeatPause([1_000, 2_000, 3_000, 7_203_000, 7_204_000])).toBe(7_200_000);
  });
});
