// What the server and its launchers agree on about starting again, in plain
// JavaScript because the desktop's launcher (electron/server-supervisor.mjs)
// cannot import TypeScript. server/restart.ts explains it and is where
// everything else takes it from.

export const RESTART_EXIT_CODE = 75;
export const ERROR_RESTART_EXIT_CODE = 76;

/** How long a launcher waits before each restart after an internal error,
 * counted since the last run of LONG_RUN_MS; the last one repeats. The limit
 * on restarts in a row ends a loop of short runs (after 111 s of waiting); this
 * is for a server that fails every few minutes, which that limit never sees:
 * it comes back about once a minute instead of spinning. */
export const ERROR_RESTART_PAUSES_MS = [1_000, 5_000, 15_000, 30_000, 60_000];
/** A run this long owes nothing to the errors before it. */
export const LONG_RUN_MS = 30 * 60_000;

/** The pauses of one launcher. */
export function errorPauses() {
  let errors = 0;
  return {
    /** The wait before the restart after a run of `ranMs` that an error ended. */
    next(ranMs) {
      if (ranMs >= LONG_RUN_MS) errors = 0;
      return ERROR_RESTART_PAUSES_MS[Math.min(errors++, ERROR_RESTART_PAUSES_MS.length - 1)];
    },
  };
}
