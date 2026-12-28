// A time limit for the other side of a connection (a tool server, a model, an
// engine) that counts only time in which both sides could work. A computer
// that sleeps, or a process that is paused, wakes with every timer overdue,
// and Node runs those before it reads what has arrived meanwhile: an ordinary
// timer then calls an answer too late that is already there.
//
// So the limit is walked in short steps, and a step that ends much later than
// it should was a pause and is not counted. Two in a row are a busy computer,
// not a pause, and the second counts, so that the limit always ends.

const STEP_MS = 1_000;

export interface AwakeLimit { cancel(): void }

/** Walks `ms` of time awake with `wait`, a timer for one step, which returns
 * how to stop it. */
function walk(ms: number, wait: (length: number, done: () => void) => () => void, expired: () => void): AwakeLimit {
  let left = ms;
  let paused = false;
  let stop: () => void;
  const step = () => {
    const length = Math.min(STEP_MS, left);
    const due = performance.now() + length;
    stop = wait(length, () => {
      paused = !paused && performance.now() - due > STEP_MS;
      if (!paused) left -= length;
      if (left > 0) step();
      else expired();
    });
  };
  step();
  return { cancel: () => stop() };
}

/** Calls `expired` once, after `ms` of time awake, unless cancelled. Does not
 * keep the process alive. */
export function awakeLimit(ms: number, expired: () => void): AwakeLimit {
  return walk(ms, (length, done) => {
    const timer = setTimeout(done, length);
    timer.unref?.();
    return () => clearTimeout(timer);
  }, expired);
}

/** AbortSignal.timeout, counted the same way. */
export function awakeSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  walk(ms, (length, done) => {
    const signal = AbortSignal.timeout(length);
    signal.addEventListener("abort", done, { once: true });
    return () => signal.removeEventListener("abort", done);
  }, () => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
  return controller.signal;
}
