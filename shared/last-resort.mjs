// The last line for what no holder can reach. The holders in
// request-listener.mjs give each request, upgrade, connection and packet its
// answer, and are still required for that: caught here, a failure only stops
// being the end of everyone else's work, and whoever waited for it waits on.
// This is for what runs later, a timer, an emitter or a promise nobody waits
// for, which wrapping one by one can never be shown to cover.
//
// Node ends the process on such an error, and a server or a phone companion
// that ends takes every conversation and connection with it. So it is logged
// in full, counted where the health answer shows it, and the process goes on.
//
// Installed once the process serves, never before: a start that fails must
// still end with its error shown. The desktop shell (electron/main.mjs) does
// not use it. It deliberately only observes, and lets Electron decide.
import { describeFailure, failureMessage } from "./request-listener.mjs";

/** One line with no stack for a status answer. The message is left out unless
 * `redact` can take what is private out of it. */
function summaryOf(error, redact) {
  try {
    const name = error instanceof Error ? String(error.name) : typeof error;
    const code = typeof error?.code === "string" ? ` (${error.code})` : "";
    const message = redact ? `: ${redact(failureMessage(error))}` : "";
    return `${name}${code}${message}`.replace(/\s+/g, " ").slice(0, 200);
  } catch {
    return "an error that cannot be shown";
  }
}

/** Catch what nothing else did, until `release` is called. `release` is for a
 * process that is ending: there an error must end it, not leave it hanging. */
export function installLastResort({ log = (line) => console.error(line), redact } = {}) {
  const caught = { count: 0, lastAt: null, last: null };
  // Nothing in here may throw: an error in this listener ends the process.
  const take = (error, origin) => {
    caught.count += 1;
    caught.lastAt = new Date().toISOString();
    caught.last = summaryOf(error, redact);
    const line = `[last resort] ${origin}, the process goes on: ${describeFailure(error)}`;
    try {
      log(line);
    } catch (failed) {
      try {
        console.error(`${line}\nand logging it failed: ${describeFailure(failed)}`);
      } catch { /* nothing is left to tell */ }
    }
  };
  const onException = (error) => take(error, "uncaughtException");
  const onRejection = (reason) => take(reason, "unhandledRejection");
  process.on("uncaughtException", onException);
  process.on("unhandledRejection", onRejection);
  return {
    caught: () => ({ ...caught }),
    release: () => {
      process.off("uncaughtException", onException);
      process.off("unhandledRejection", onRejection);
    },
  };
}
