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

/** Calls `expired` once, after `ms` of time awake, unless cancelled. Does not
 * keep the process alive. */
export function awakeLimit(ms: number, expired: () => void): AwakeLimit {
  let left = ms;
  let paused = false;
  let timer: ReturnType<typeof setTimeout>;
  const step = () => {
    const length = Math.min(STEP_MS, left);
    const due = performance.now() + length;
    timer = setTimeout(() => {
      paused = !paused && performance.now() - due > STEP_MS;
      if (!paused) left -= length;
      if (left > 0) step();
      else expired();
    }, length);
    timer.unref?.();
  };
  step();
  return { cancel: () => clearTimeout(timer) };
}

/** AbortSignal.timeout, counted the same way. */
export function awakeSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  awakeLimit(ms, () => controller.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError")));
  return controller.signal;
}
