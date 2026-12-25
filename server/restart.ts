// "Start me again": the exit codes a server uses to ask its launcher for a
// fresh start, one for each reason, so a launcher can say which it was:
//
//   - RESTART_EXIT_CODE after a copied workspace's restore commits (Copy this
//     computer here, docs/copy-workspace.md); startup then installs the
//     restore before anything else loads;
//   - ERROR_RESTART_EXIT_CODE after an internal error nothing caught
//     (shared/last-resort.mjs): what the server still held in memory cannot be
//     trusted, and a fresh start reads it from disk.
//
// Every launcher in this repo honours both through one restartPolicy, with one
// count: a server that keeps failing is a loop whatever its reasons were. They
// are:
//
//   - `hattera serve` (cli.ts serveUntilStopped), which systemd, launchd,
//     fleet and a terminal all run;
//   - the container image's launcher (server-launcher.ts);
//   - the OMB Cloud home's launcher (cloud-home-start.ts);
//   - the desktop app's supervisor, which starts its server again after any
//     exit (electron/server-supervisor.mjs).
//
// Anything else that runs `node dist-server/index.js` directly stays down;
// the committed restore installs at its next start.
export const RESTART_EXIT_CODE = 75;
export const ERROR_RESTART_EXIT_CODE = 76;

export type RestartReason = "copy" | "error";
/** Why a server that exited with `code` asks to be started again, or null. */
export function restartReason(code: number | null): RestartReason | null {
  return code === RESTART_EXIT_CODE ? "copy" : code === ERROR_RESTART_EXIT_CODE ? "error" : null;
}
/** What a launcher prints as it starts the server again. */
export const RESTARTING: Record<RestartReason, string> = {
  copy: "Hattera is starting again to finish installing a copy from the desktop app…",
  error: "Hattera is restarting after an internal error. Interrupted chat turns were not resent.",
};
/** What a launcher prints when it stops doing that. `details` says where the
 * error itself is written. */
export function gaveUpRestarting(reason: RestartReason, details: string): string {
  return `Hattera stopped: it was restarted ${MAX_RESTARTS} times in a row and stopped again, the last time ${reason === "error" ? "after an internal error" : "to install a copy from the desktop app"}. ${details}`;
}
/** Restarts in a row before a launcher gives up: a loop, not a restore. */
export const MAX_RESTARTS = 5;
/** A run that stayed up this long was not part of a loop. */
export const STABLE_RUN_MS = 60_000;

/** One launcher's restart rule, counting included: create it as the server
 * first starts, and ask `again` each time the server exits. It answers true
 * only when the server asked to start again (restartReason), the launcher is
 * not stopping, and that has not happened MAX_RESTARTS times in a row (a
 * run that stayed up STABLE_RUN_MS starts the count again). True means the
 * launcher starts the server now: that run is timed from this answer. */
export function restartPolicy(now: () => number = Date.now) {
  let restarts = 0, startedAt = now();
  return {
    again(code: number | null, stopping = false): boolean {
      if (now() - startedAt >= STABLE_RUN_MS) restarts = 0;
      if (stopping || !restartReason(code) || restarts >= MAX_RESTARTS) return false;
      restarts++;
      startedAt = now();
      return true;
    },
  };
}
