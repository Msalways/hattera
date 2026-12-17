// A test clock for the spine's durable timers (P2-10): an alarm that rings
// only when the test moves the clock past it. `now` and `moveTo` tie it to
// the clock the code under test reads (Date.now under vitest's fake Date).
import type { Alarm } from "../routing/timers.ts";

export interface TestClock {
  readonly alarm: Alarm;
  now(): number;
  /** Moves the clock forward by `ms`, ringing every alarm on the way in
   * time order, and lets what they started settle. */
  advance(ms: number): Promise<void>;
  /** Alarms set and not yet rung or cleared. */
  armed(): number;
}

const settle = async () => {
  for (let round = 0; round < 5; round += 1) await new Promise((resolve) => setImmediate(resolve));
};

export function testClock(options: { now?: () => number; moveTo?: (at: number) => void } = {}): TestClock {
  let current = 1_000_000;
  const now = options.now ?? (() => current);
  const moveTo = options.moveTo ?? ((at: number) => {
    current = at;
  });
  let nextId = 0;
  const alarms = new Map<number, { at: number; callback: () => void }>();
  return {
    alarm: {
      set(callback, ms) {
        const id = (nextId += 1);
        alarms.set(id, { at: now() + Math.max(0, ms), callback });
        return id;
      },
      clear(handle) {
        alarms.delete(handle as number);
      },
    },
    now,
    async advance(ms) {
      const target = now() + ms;
      for (;;) {
        const due = [...alarms.entries()].filter(([, alarm]) => alarm.at <= target).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        const [id, alarm] = due;
        alarms.delete(id);
        if (alarm.at > now()) moveTo(alarm.at);
        alarm.callback();
        await settle();
      }
      if (target > now()) moveTo(target);
      await settle();
    },
    armed: () => alarms.size,
  };
}
