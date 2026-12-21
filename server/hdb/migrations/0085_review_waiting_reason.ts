// Why a review chain waits, as a reason a reader can key on (reviewer
// lookup plan, section 4; server/routing/review-chain.ts holds the rules).
//
// review_chains gain `waiting_reason`: the kind of wait `waiting` describes
// in words, set and cleared with it, null when the chain is not waiting.
// Needs you derives the owner's item from it (one item per reason only the
// owner can end, such as `no_reviewer`), so a restart neither loses nor
// repeats that signal, and nothing parses the words.
//
// review_chains also gain `start_failures` and `start_failures_round`:
// how many times the current round's review could not even be set up (its
// read-only checkout could not be made), and the round they count for.
// Each is a failed review attempt, counted with the round's failed review
// runs toward MAX_REVIEW_ATTEMPTS, so a checkout that never works ends the
// chain unreviewed instead of waiting forever. `retry_due_at`: when the
// round's next attempt is due after a failed one (for that same round). A
// start that fails before then (a boot, a role change, a Bind) is not
// counted, so a short outage cannot use the attempts up in seconds.
//
// The verifier's stored writer class goes back to `reader` if an earlier
// edit changed it (verifierReads below).
//
// The reasons are the code's (review-chain.ts WaitingReason), not a CHECK
// list: SQLite cannot change a CHECK without a rebuild, so a new reason
// would cost one. The CHECK holds only that a reason comes with its words.
//
// A chain that was waiting before this migration has a null reason until
// its next start attempt; the boot reconcile tries every pending chain
// again, which sets it.
//
// Number 0085: reserved for this fix to slice 3, after 0083; 0084 is slice 4's (assurance report), which may land first. It depends on 0082 only.
import type { DatabaseSync } from "node:sqlite";

import type { HdbMigration } from "../migrate.ts";

/** The verifier is the one role that reviews (roles.ts REVIEW_ROLE), and a
 * reviewer judges work without changing it: its writer class is `reader`.
 * Edits are refused from now on; an install whose verifier was edited to
 * another class before that gets a new definition version (role_definitions
 * is append-only) with class `reader` and the policy a reader is seeded
 * with (assurance.ts seedAssurance: never reviewed), everything else as it
 * was. created_by `seed`: Hattera wrote it, not the owner. */
const REVIEW_ROLE = "verifier";
const OFF = { review: "off", rounds: 0, diversity: "preferred" } as const;
const CHECKED_BY_NOBODY = { low: OFF, normal: OFF, high: OFF } as const;

function verifierReads(db: DatabaseSync): void {
  const latest = db.prepare("SELECT version, writer_class, may_delegate, output_schema FROM role_definitions WHERE role_id = ? ORDER BY version DESC LIMIT 1").get(REVIEW_ROLE) as
    { version: number; writer_class: string; may_delegate: number; output_schema: string } | undefined;
  if (!latest || latest.writer_class === "reader") return;
  db.prepare(`INSERT INTO role_definitions (role_id, version, writer_class, may_delegate, output_schema, assurance_json, created_at, created_by)
    VALUES (?, ?, 'reader', ?, ?, ?, ?, 'seed')`).run(REVIEW_ROLE, Number(latest.version) + 1, latest.may_delegate, latest.output_schema, JSON.stringify(CHECKED_BY_NOBODY), Date.now());
}

export const migration0085ReviewWaitingReason: HdbMigration = {
  number: 85,
  name: "0085_review_waiting_reason",
  sql: `
    ALTER TABLE review_chains ADD COLUMN waiting_reason TEXT
      CHECK (waiting_reason IS NULL OR waiting IS NOT NULL);
    CREATE INDEX review_chains_waiting ON review_chains(waiting_reason) WHERE state = 'pending' AND waiting_reason IS NOT NULL;
    ALTER TABLE review_chains ADD COLUMN start_failures INTEGER NOT NULL DEFAULT 0 CHECK (start_failures >= 0);
    ALTER TABLE review_chains ADD COLUMN start_failures_round INTEGER;
    ALTER TABLE review_chains ADD COLUMN retry_due_at INTEGER;
  `,
  data: verifierReads,
};
