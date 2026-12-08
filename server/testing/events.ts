// Event recorder for adapter tests: collect every canonical event and
// await predicates instead of sleeping (a test that needs a timeout to
// pass is wrong — it should wait on the event that proves the behavior).
import { onTestFailed } from "vitest";

import type { ProviderAdapter, RuntimeEvent } from "../contracts.ts";

export interface EventRecorder {
  events: RuntimeEvent[];
  /** Resolves with the first event matching `pred` (including already-seen
   * ones). With `timeoutMs`, rejects after that long with the transcript so
   * far. Without it, waits on the event alone: the test's own timeout is the
   * bound, and a test that fails while this is pending prints the transcript.
   * A shorter clock of its own here used to fail turns that were only slow:
   * a fake engine whose first read of its launch config the machine's file
   * scanner held for 10 s, say. */
  until(pred: (e: RuntimeEvent) => boolean, timeoutMs?: number): Promise<RuntimeEvent>;
  stop(): void;
}

export function recordEvents(adapter: ProviderAdapter): EventRecorder {
  const events: RuntimeEvent[] = [];
  const waiters: Array<{ pred: (e: RuntimeEvent) => boolean; resolve: (e: RuntimeEvent) => void }> = [];
  const transcript = () => events.map((e) => e.type).join(", ") || "(none)";
  const unsubscribe = adapter.onEvent((event) => {
    events.push(event);
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(event)) {
        const [w] = waiters.splice(i, 1);
        w.resolve(event);
      }
    }
  });
  return {
    events,
    until(pred, timeoutMs) {
      const seen = events.find(pred);
      if (seen) return Promise.resolve(seen);
      return new Promise((resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const waiter = { pred, resolve: (e: RuntimeEvent) => { clearTimeout(timer); resolve(e); } };
        waiters.push(waiter);
        if (timeoutMs === undefined) {
          // Outside a running test (a hook) there is nothing to report to.
          try {
            onTestFailed(() => {
              if (waiters.includes(waiter)) console.error(`still waiting for a matching event; saw: ${transcript()}`);
            });
          } catch {}
          return;
        }
        timer = setTimeout(() => {
          const idx = waiters.indexOf(waiter);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(new Error(`no matching event within ${timeoutMs}ms; saw: ${transcript()}`));
        }, timeoutMs);
        timer.unref?.();
      });
    },
    stop: unsubscribe,
  };
}
