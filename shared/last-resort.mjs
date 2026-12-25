// The last line for what no holder can reach. The holders in
// request-listener.mjs give each request, upgrade, connection and packet its
// answer, so nothing from outside ever gets here. This is for a defect of our
// own in what runs later: a timer, an emitter, a promise nobody waits for.
//
// Such an error is logged in full and recorded, and the process restarts. It
// does not go on: a callback cut short leaves a bot busy, a timer unarmed or
// memory ahead of the disk, and nobody would see it. A fresh start reads the
// disk again. The restart is the server's own (server/restart.ts): it shuts
// down as for a signal, exits with a code its launcher restarts on, and the
// launcher gives up when that keeps happening.
//
// Installed once the process serves, never before: a start that fails must
// still end with its error shown. Released when the process is told to stop.
//
// Only the server uses it. The desktop shell (electron/main.mjs) deliberately
// only observes, and nothing restarts the phone companion, so an error ends
// that one.
import { describeFailure, failureMessage } from "./request-listener.mjs";

/** One line with no stack, for the record a person reads. */
function summaryOf(error, redact) {
  try {
    const name = error instanceof Error ? String(error.name) : "Thrown value";
    const code = typeof error?.code === "string" ? ` (${error.code})` : "";
    const said = error instanceof Error ? failureMessage(error) : describeFailure(error);
    return `${name}${code}: ${redact(said)}`.replace(/\s+/g, " ").slice(0, 200);
  } catch {
    return "an error that cannot be shown";
  }
}

/** Restart the process on an error nothing caught.
 *
 * `record` keeps `{ at, origin, error }` for the next start, and
 * `tellLauncher` gives that one line to a launcher that does not see this
 * process's output. `shutDown` begins
 * the normal shutdown, which ends by calling `exit` itself; when it has not
 * within `deadlineMs`, or a second error comes, the process exits at once. */
export function installLastResort({ record, tellLauncher = () => {}, shutDown, exitCode, deadlineMs, redact, log = (line) => console.error(line), exit = (code) => process.exit(code) }) {
  let restarting = false;
  const attempt = (what, work) => {
    try {
      work();
      return true;
    } catch (failed) {
      try {
        console.error(`[last resort] ${what} failed: ${describeFailure(failed)}`);
      } catch { /* nothing is left to tell */ }
      return false;
    }
  };
  // Nothing in here may throw: an error in this listener ends the process with
  // a code nobody restarts on.
  const take = (error, origin) => {
    const line = `[last resort] ${origin}, ${restarting ? "again while shutting down, exiting now" : "restarting"}: ${describeFailure(error)}`;
    if (!attempt("logging", () => log(line))) attempt("logging", () => console.error(line));
    if (restarting) {
      exit(exitCode);
      return;
    }
    restarting = true;
    const summary = summaryOf(error, redact);
    if (!attempt("recording", () => record({ at: new Date().toISOString(), origin, error: summary }))) {
      // A full disk is the likeliest error of all, and then the next start has
      // nothing to report. This output is the only place left to say it.
      attempt("logging", () => console.error(`[last resort] not recorded: ${summary}`));
    }
    attempt("telling the launcher", () => tellLauncher(summary));
    // Not unref'd: it is what guarantees an end.
    setTimeout(() => {
      attempt("logging", () => log(`[last resort] the shutdown did not finish in ${deadlineMs} ms, exiting now`));
      exit(exitCode);
    }, deadlineMs);
    if (!attempt("shutting down", shutDown)) exit(exitCode);
  };
  const onException = (error) => take(error, "uncaughtException");
  const onRejection = (reason) => take(reason, "unhandledRejection");
  process.on("uncaughtException", onException);
  process.on("unhandledRejection", onRejection);
  return {
    /** The process was told to stop: from here an error ends it, as before it
     * served. One already restarting keeps its deadline. */
    release: () => {
      if (restarting) return;
      process.off("uncaughtException", onException);
      process.off("unhandledRejection", onRejection);
    },
  };
}
