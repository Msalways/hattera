// Review checkouts (A4) need two facts kept where a reviewer cannot write.
//
// The folder each engine process was started in: run_processes gains
// `cwd`, the spawn's working folder as given, null when the spawn named
// none or the row is older. A review checkout is in use while any live
// process row's cwd is inside it, whatever driver spawned it and whether
// the driver tagged the spawn with its thread (review-checkouts.ts).
//
// The sha256 of a review checkout's manifest: workspaces gains
// `review_manifest_sha256`, written once by createReview and checked before
// the manifest file is read (git-kind.ts), so a forged manifest also needs a
// write to this database. Null on every other workspace and on review
// checkouts made before it.
//
// Number 0090: 0087 and 0088 are taken on other branches, and 0089 is
// reserved for A3.
import type { HdbMigration } from "../migrate.ts";

export const migration0090ProcessCwd: HdbMigration = {
  number: 90,
  name: "0090_process_cwd",
  sql: `
    ALTER TABLE run_processes ADD COLUMN cwd TEXT CHECK (cwd IS NULL OR length(cwd) > 0);
    CREATE INDEX run_processes_live_cwd ON run_processes(cwd) WHERE state = 'live' AND cwd IS NOT NULL;
    ALTER TABLE workspaces ADD COLUMN review_manifest_sha256 TEXT
      CHECK (review_manifest_sha256 IS NULL OR (purpose = 'review' AND length(review_manifest_sha256) = 64));
  `,
};
