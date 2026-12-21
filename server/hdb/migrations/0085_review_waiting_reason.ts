// Why a review chain waits, as a reason a reader can key on (reviewer
// lookup plan, section 4; server/routing/review-chain.ts holds the rules).
//
// review_chains gain `waiting_reason`: the kind of wait `waiting` describes
// in words, set and cleared with it, null when the chain is not waiting.
// Needs you derives the owner's item from it (one item per reason only the
// owner can end, such as `no_reviewer`), so a restart neither loses nor
// repeats that signal, and nothing parses the words.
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
import type { HdbMigration } from "../migrate.ts";

export const migration0085ReviewWaitingReason: HdbMigration = {
  number: 85,
  name: "0085_review_waiting_reason",
  sql: `
    ALTER TABLE review_chains ADD COLUMN waiting_reason TEXT
      CHECK (waiting_reason IS NULL OR waiting IS NOT NULL);
    CREATE INDEX review_chains_waiting ON review_chains(waiting_reason) WHERE state = 'pending' AND waiting_reason IS NOT NULL;
  `,
};
