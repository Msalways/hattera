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
//
// Launchers nest: the Docker image's (deploy/render/start.mjs) runs
// `hattera serve`, and systemd or Docker may run either. So "start me again"
// is only ever said by a server to its launcher. A launcher that gives up says
// so with an ordinary failure, or the one above it would start the whole
// count again.
import { ERROR_RESTART_EXIT_CODE, errorPauses, RESTART_EXIT_CODE } from "../shared/restart-rule.mjs";

export { ERROR_RESTART_EXIT_CODE, RESTART_EXIT_CODE };
/** What a launcher exits with when it gives up. */
export const GAVE_UP_EXIT_CODE = 1;

export type RestartReason = "copy" | "error";
/** Why a server that exited with `code` asks to be started again, or null. */
export function restartReason(code: number | null): RestartReason | null {
  return code === RESTART_EXIT_CODE ? "copy" : code === ERROR_RESTART_EXIT_CODE ? "error" : null;
}
/** What an internal error did to work under way. A chat turn is not repeated;
 * a room hand-off is, once (room-handoffs.ts reconcileRestart), and so is a
 * delegated run that had called no tool (routing/spine.ts bootPass). */
export const AFTER_ERROR_RESTART = "Interrupted chat turns are not sent again; work one bot handed to another may run again once.";
/** What a launcher prints as it starts the server again, after `pauseMs`. */
export function restarting(reason: RestartReason, pauseMs = 0): string {
  if (reason === "copy") return "Hattera is starting again to finish installing a copy from the desktop app…";
  return `Hattera is restarting after an internal error${pauseMs ? ` in ${Math.ceil(pauseMs / 1000)} s` : ""}. ${AFTER_ERROR_RESTART}`;
}
/** What a launcher prints when it stops doing that. It does not know whether
 * something above it starts it again, so it says only what it did. `details`
 * says where the error itself is. */
export function gaveUpRestarting(reason: RestartReason, details: string): string {
  return `Hattera gave up after ${MAX_RESTARTS} restarts in a row, the last run ended ${reason === "error" ? "by an internal error" : "to install a copy from the desktop app"}. ${details}`;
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
 * launcher starts the server after `pauseMs()`: that run is timed from then. */
export function restartPolicy(now: () => number = Date.now) {
  let restarts = 0, startedAt = now(), pause = 0;
  const pauses = errorPauses();
  return {
    again(code: number | null, stopping = false): boolean {
      const reason = restartReason(code), ran = now() - startedAt;
      if (ran >= STABLE_RUN_MS) restarts = 0;
      if (stopping || !reason || restarts >= MAX_RESTARTS) return false;
      restarts++;
      pause = reason === "error" ? pauses.next(ran) : 0;
      startedAt = now() + pause;
      return true;
    },
    /** The wait before the restart `again` just allowed. */
    pauseMs: (): number => pause,
  };
}
