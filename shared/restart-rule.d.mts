export const RESTART_EXIT_CODE: 75;
export const ERROR_RESTART_EXIT_CODE: 76;
export const ERROR_RESTART_PAUSES_MS: readonly number[];
export const LONG_RUN_MS: number;
export function errorPauses(): { next(ranMs: number): number };
