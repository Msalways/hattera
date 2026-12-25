// What a restart after an internal error leaves for the person who was using
// the server: the last one, kept in the data folder by the process that ended
// (shared/last-resort.mjs) and reported by the one that starts next, in the
// server's log, /api/health and Needs you.
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CaughtError } from "../shared/last-resort.mjs";
import { removeStructuredDocument, writeFileAtomic } from "./atomic.ts";
import { AFTER_ERROR_RESTART } from "./restart.ts";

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
  /** The start that followed has said so in its log. */
  logged: z.literal(true).optional(),
});
type ErrorRestartRecord = z.infer<typeof recordSchema>;

/** Keep it for the next start. Throws when it cannot be written, and then an
 * older one is removed, which a full disk allows: it must not be read as the
 * reason for this restart. */
export function writeErrorRestart(dataDir: string, caught: CaughtError): void {
  const file = join(dataDir, FILE);
  try {
    writeFileAtomic(file, `${JSON.stringify(caught)}\n`, { mode: 0o600 });
  } catch (error) {
    try {
      remove(file);
    } catch (failed) {
      console.warn(`an older restart notice could not be removed: ${failed instanceof Error ? failed.message : String(failed)}`);
    }
    throw error;
  }
}

/** With PostgreSQL the stored copy too, or the next start brings it back. The
 * file goes even when the database does not answer. */
function remove(file: string): void {
  try {
    removeStructuredDocument(file);
  } finally {
    rmSync(file, { force: true });
  }
}

function read(dataDir: string): ErrorRestartRecord | null {
  try {
    return recordSchema.parse(JSON.parse(readFileSync(join(dataDir, FILE), "utf8")));
  } catch {
    // None, or not one of ours: it must never stop a start.
    return null;
  }
}

/** The record for the life of one server process. It is reported until the
 * owner has seen it in Needs you, not for a set time: a stable minute passes
 * long before someone who was away looks. */
export function createErrorRestartReport(dataDir: string) {
  let last = read(dataDir);
  return {
    last: (): CaughtError | null => last && { at: last.at, origin: last.origin, error: last.error },
    /** Say it in the log of the start that followed it, and only there. */
    logOnce(log: (line: string) => void): void {
      if (!last || last.logged) return;
      log(`restarted after an internal error (${last.at}): ${last.error}. ${AFTER_ERROR_RESTART}`);
      last = { ...last, logged: true };
      try {
        writeFileAtomic(join(dataDir, FILE), `${JSON.stringify(last)}\n`, { mode: 0o600 });
      } catch (error) {
        console.warn(`the restart notice could not be marked as logged: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
    /** The owner saw it: its life ends here. A newer one, written by this
     * process as it goes down for another error, is the next start's. */
    seen(): void {
      const shown = last;
      last = null;
      if (!shown || read(dataDir)?.at !== shown.at) return;
      try {
        remove(join(dataDir, FILE));
      } catch (error) {
        console.warn(`the restart notice could not be removed: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}

/** For the health answer. The line about the error is for an admin; anyone
 * else signed in learns when it was and what it did to their work
 * (AFTER_ERROR_RESTART in fields). */
export function errorRestartForHealth(last: CaughtError | null, admin: boolean) {
  return last && { at: last.at, ...(admin ? { error: last.error } : {}), interruptedChatTurns: "not_resent" as const, handedOverWork: "may_run_again_once" as const };
}
