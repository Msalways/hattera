// What a restart after an internal error leaves for the person who was using
// the server: the last one, kept in the data folder by the process that ended
// (shared/last-resort.mjs) and reported by the one that starts next, in the
// server's log, /api/health and Needs you.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CaughtError } from "../shared/last-resort.mjs";
import { writeFileAtomic } from "./atomic.ts";

const FILE = "error-restart.json";
/** How long a shutdown after an internal error may take. The normal one is
 * bounded by 6 s of cleanup (graceful-shutdown.ts) and 1 s for the event log
 * (runtime.ts); what follows closes files. 10 s is what `hattera serve` gives
 * a server it stops before it kills it (cli.ts). */
export const ERROR_RESTART_DEADLINE_MS = 10_000;

const recordSchema = z.object({
  at: z.iso.datetime(),
  origin: z.enum(["uncaughtException", "unhandledRejection"]),
  error: z.string().max(500),
});

export function writeErrorRestart(dataDir: string, caught: CaughtError): void {
  writeFileAtomic(join(dataDir, FILE), `${JSON.stringify(caught)}\n`, { mode: 0o600 });
}

/** The last one, however long ago, or null. A file that cannot be read is
 * none: it must never stop a start. */
export function readErrorRestart(dataDir: string): CaughtError | null {
  try {
    return recordSchema.parse(JSON.parse(readFileSync(join(dataDir, FILE), "utf8")));
  } catch {
    return null;
  }
}

/** For the health answer. The line about the error is for an admin; anyone
 * else signed in learns when it was and what it did to their work. */
export function errorRestartForHealth(last: CaughtError | null, admin: boolean) {
  return last && { at: last.at, ...(admin ? { error: last.error } : {}), interruptedTurns: "not_resent" as const };
}
