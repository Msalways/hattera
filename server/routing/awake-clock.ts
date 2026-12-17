// Awake time (P2-14, spike SP-7). A laptop that sleeps mid-turn must not
// wake up to a turn marked stalled: the stall watchdog and turn timeouts
// count the time the machine was awake, not the wall clock.
//
// Awake time is monotonic time with sleep gaps taken out. A gap is seen two
// ways, so both monotonic clocks are covered:
// - the wall clock moved at least GAP_MIN_MS more than the monotonic one: a
//   monotonic clock that stops in sleep (macOS, Linux), which already
//   leaves the gap out;
// - the monotonic clock moved at least GAP_MIN_MS more than the tick period:
//   a monotonic clock that counts sleep; the excess is taken out.
// A tick looks once a second, and every read looks too, so a read right
// after a wake already excludes the gap. Each gap is told to the wake
// listeners once (fire the durable timers that came due, probe the live
// engine processes). A wall-clock change can read as a gap: harmless, it
// only runs the wake checks. An event loop blocked for GAP_MIN_MS or more
// is also taken out of awake time.
import { performance } from "node:perf_hooks";

/** A step shorter than this is scheduling noise, not a sleep. */
export const GAP_MIN_MS = 15_000;
/** How often the clock looks while it runs. */
export const AWAKE_TICK_MS = 1_000;

export interface AwakeSources {
  /** Wall-clock milliseconds (Date.now). */
  wall(): number;
  /** Monotonic milliseconds (performance.now). */
  mono(): number;
}

export interface SleepGap {
  /** Wall time when the gap was seen, and how long it was. */
  seenAt: number;
  ms: number;
  /** The monotonic clock stopped during the gap (it counted none of it). */
  monotonicStopped: boolean;
}

export interface AwakeClock {
  /** Awake milliseconds since the clock was made. */
  now(): number;
  /** Gaps seen so far, oldest first. */
  gaps(): readonly SleepGap[];
  /** Called once per gap, after awake time has taken it out. */
  onWake(listener: (gap: SleepGap) => void): () => void;
  /** Looks now; the tick calls it, tests call it after moving the clocks. */
  check(): SleepGap | null;
  start(): void;
  stop(): void;
}

const REAL_SOURCES: AwakeSources = { wall: () => Date.now(), mono: () => performance.now() };

export function createAwakeClock(options: { sources?: AwakeSources; tickMs?: number; gapMinMs?: number; report?: (message: string) => void } = {}): AwakeClock {
  const sources = options.sources ?? REAL_SOURCES;
  const tickMs = options.tickMs ?? AWAKE_TICK_MS;
  const gapMinMs = options.gapMinMs ?? GAP_MIN_MS;
  const report = options.report ?? ((message: string) => console.error(`[awake-clock] ${message}`));
  const listeners = new Set<(gap: SleepGap) => void>();
  const seen: SleepGap[] = [];
  let lastWall = sources.wall();
  let lastMono = sources.mono();
  let awake = 0;
  let timer: ReturnType<typeof setInterval> | null = null;
  let telling = false;
  const untold: SleepGap[] = [];

  function tell(gap: SleepGap): void {
    untold.push(gap);
    // A listener that reads the clock must not tell the same gap again.
    if (telling) return;
    telling = true;
    try {
      for (let next = untold.shift(); next; next = untold.shift()) {
        for (const listener of listeners) {
          try {
            listener(next);
          } catch (error) {
            report(`a wake listener failed: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      }
    } finally {
      telling = false;
    }
  }

  function check(): SleepGap | null {
    const wall = sources.wall();
    const mono = sources.mono();
    const dWall = wall - lastWall;
    const dMono = Math.max(0, mono - lastMono);
    lastWall = wall;
    lastMono = mono;
    // The monotonic clock counted the sleep: take the excess out.
    const late = dMono - tickMs;
    if (late >= gapMinMs) {
      awake += dMono - late;
      const gap = { seenAt: wall, ms: late, monotonicStopped: false };
      seen.push(gap);
      tell(gap);
      return gap;
    }
    awake += dMono;
    // The monotonic clock stopped: awake time already leaves the gap out.
    if (dWall - dMono >= gapMinMs) {
      const gap = { seenAt: wall, ms: dWall - dMono, monotonicStopped: true };
      seen.push(gap);
      tell(gap);
      return gap;
    }
    return null;
  }

  return {
    now() {
      check();
      return awake;
    },
    gaps: () => [...seen],
    onWake(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    check,
    start() {
      if (timer) return;
      timer = setInterval(check, tickMs);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
