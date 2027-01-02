// Which bot called what on a connected app, and how it ended: one row in
// hattera.db per call that does something or reads content. Listings and the
// handshake are not logged; a method nobody here knows is, by its name.
//
// Never in a row: the arguments, the answer, an address, a key. A failure to
// write never reaches the call.
import type { DatabaseSync } from "node:sqlite";

import { redactSecretsInText } from "../../shared/redact.ts";
import type { ConnectionAct } from "./frame.ts";
import type { ConnectionCaller, ConnectionFailure } from "./types.ts";

/** `tool-error`: the app answered, and its answer says that the tool failed. */
export type ConnectionOutcome = "ok" | "tool-error" | ConnectionFailure;

export interface ConnectionCallEntry {
  caller: ConnectionCaller;
  connection: string;
  act: ConnectionAct;
  method: string;
  sentBytes: number;
  /** When it went out, for one that is logged after it ended. */
  at?: number;
}

export interface ConnectionCallLog {
  /** Writes the row before the call goes out; the function returned completes it. */
  begin(entry: ConnectionCallEntry): (outcome: ConnectionOutcome, receivedBytes?: number) => void;
}

export interface ConnectionCallLogDeps {
  /** hattera.db now (hdb/store.ts currentStore), or null when it did not open:
   * then nothing is logged. */
  db(): DatabaseSync | null;
  /** How many days a row is kept: the decision log's window (boundRetentionDays). */
  keepDays(): number;
  now?: () => number;
  warn?: (line: string) => void;
}

const NAME_CHARS = 128;
const DAY_MS = 24 * 60 * 60_000;
const PRUNE_EVERY_MS = 60 * 60_000;
/** How long a write waits for a lock another connection holds. The database's
 * own wait is made for data that must not be lost, and holds the server up
 * meanwhile; a log may lose a row instead. */
const LOCK_WAIT_MS = 100;
/** Ended calls remembered while their rows cannot be completed. */
const MAX_LATE = 1_000;

interface Ended {
  db: DatabaseSync;
  id: number | bigint;
  outcome: ConnectionOutcome;
  durationMs: number;
  receivedBytes: number | null;
}

/** Runs `work` in one transaction, so that it waits for a lock once, and for
 * LOCK_WAIT_MS at most. All of it is synchronous: no other write can run while
 * the shorter wait is set. */
function writeSoon<T>(db: DatabaseSync, work: () => T): T {
  const usual = Number((db.prepare("PRAGMA busy_timeout").get() as { timeout: number | bigint }).timeout);
  db.exec(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`);
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const done = work();
      db.exec("COMMIT");
      return done;
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.exec(`PRAGMA busy_timeout = ${usual}`);
  }
}

/** A name as a row may hold it. The bot's model wrote it, so it can hold anything. */
function loggedName(name: string): string {
  const oneLine = redactSecretsInText(name.slice(0, NAME_CHARS * 8)).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ").trim();
  return oneLine.length > NAME_CHARS ? `${oneLine.slice(0, NAME_CHARS - 1)}…` : oneLine;
}

/** A resource's address can carry a password, a token, a share link that is
 * itself the key, or a person's file path, in any part and in the app's own
 * format. Only the scheme before the first colon is safe to keep. */
function loggedResource(uri: string): string {
  const scheme = /^([a-z][a-z0-9+.-]{0,31}):/i.exec(uri)?.[1];
  return scheme ? loggedName(`${scheme.toLowerCase()}:`) : "(no scheme)";
}

function described({ act, method }: ConnectionCallEntry): { kind: string; name: string } | undefined {
  if (act.kind === "tool" || act.kind === "prompt") return { kind: act.kind, name: loggedName(act.name) };
  if (act.kind === "resource") return { kind: act.kind, name: loggedResource(act.name) };
  return act.kind === "other" ? { kind: "other", name: loggedName(method) } : undefined;
}

export function createConnectionCallLog(deps: ConnectionCallLogDeps): ConnectionCallLog {
  const now = deps.now ?? Date.now;
  const warn = deps.warn ?? ((line: string) => console.error(line));
  let failing = false;
  let opened: DatabaseSync | null = null;
  let pruned = -Infinity;
  /** Rows to complete with the next write that succeeds. One still open when
   * the server stops ends as "outcome-unknown" with the next start's first call. */
  let ended: Ended[] = [];

  /** A failure is said once, and again only after the log has worked in between. */
  const write = <T>(current: () => DatabaseSync | null, work: (db: DatabaseSync) => T): T | undefined => {
    try {
      const db = current();
      if (!db) return undefined;
      const done = writeSoon(db, () => {
        for (const row of ended) if (row.db === db) complete(row);
        return work(db);
      });
      ended = ended.filter((row) => row.db !== db && row.db.isOpen);
      failing = false;
      return done;
    } catch (error) {
      if (!failing) warn(`[connections] calls to connected apps go on, but are not being logged: ${error instanceof Error ? error.message : String(error)}`);
      failing = true;
      return undefined;
    }
  };

  const complete = ({ db, id, outcome, durationMs, receivedBytes }: Ended) =>
    db.prepare("UPDATE connection_calls SET outcome = ?, duration_ms = ?, received_bytes = ? WHERE id = ?").run(outcome, durationMs, receivedBytes, id);

  return {
    begin(entry) {
      const what = described(entry);
      if (!what) return () => {};
      const at = entry.at ?? now();
      const row = write(deps.db, (db) => {
        // No call was logged here since it was opened, so a row without an
        // outcome was cut off by a stop or a crash.
        if (opened !== db) db.prepare("UPDATE connection_calls SET outcome = 'outcome-unknown' WHERE outcome IS NULL").run();
        const prune = opened !== db || at - pruned >= PRUNE_EVERY_MS;
        if (prune) db.prepare("DELETE FROM connection_calls WHERE at < ?").run(at - deps.keepDays() * DAY_MS);
        const { lastInsertRowid } = db.prepare("INSERT INTO connection_calls (at, bot_id, thread_id, connection, kind, name, sent_bytes) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(at, entry.caller.botId, entry.caller.threadId, entry.connection, what.kind, what.name, entry.sentBytes);
        return { db, id: lastInsertRowid, prune };
      });
      if (row) {
        opened = row.db;
        if (row.prune) pruned = at;
      }
      return (outcome, receivedBytes) => {
        // Only where it was begun: another database may have a row of the same
        // number. One that was closed meanwhile marks the row when it is opened.
        if (!row?.db.isOpen) return;
        if (ended.length >= MAX_LATE) ended.shift();
        ended.push({ db: row.db, id: row.id, outcome, durationMs: Math.max(0, now() - at), receivedBytes: receivedBytes ?? null });
        write(() => row.db, () => {});
      };
    },
  };
}
