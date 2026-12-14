// P2-23 (S1, ahead of P2-16): each role says what its runs do to code. A
// writer run goes only to an engine with per-call permission enforcement
// (owner decision Q11); a reader or a role that does no code work may run on
// any engine. P2-16 makes this one field of the versioned RoleDefinition and
// carries these values over.
//
// The seed is data, by role id: builder and mechanical write; verifier and
// designer read; the lead, the planner and the general role do no code work
// of their own. A role the owner made before this migration is a writer,
// the strict class, until the owner says otherwise: an unknown never
// loosens routing. No engine, vendor or model is named here
// (scripts/check-model-literals.mjs guards this file).
import type { HdbMigration } from "../migrate.ts";

const SEED: Readonly<Record<string, "writer" | "reader" | "none">> = {
  lead: "none",
  planner: "none",
  general: "none",
  builder: "writer",
  mechanical: "writer",
  verifier: "reader",
  designer: "reader",
};

export const migration0029RoleWriterClass: HdbMigration = {
  number: 29,
  name: "0029_role_writer_class",
  sql: `
    ALTER TABLE role_policy ADD COLUMN writer_class TEXT NOT NULL DEFAULT 'writer'
      CHECK (writer_class IN ('writer', 'reader', 'none'));
  `,
  data(db) {
    const update = db.prepare("UPDATE role_policy SET writer_class = ? WHERE role_id = ?");
    for (const [roleId, writerClass] of Object.entries(SEED)) update.run(writerClass, roleId);
  },
};
