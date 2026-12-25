// Startup fault for server/attachments-startup.test.ts. The verification
// launcher imports this prelude only when it forwards
// OMB_TEST_OBSTRUCT_ATTACHMENTS=1, so no other environment is affected. It
// puts a plain file where the attachments folder goes, before the server's
// own code loads, so the startup cleanup of that folder fails.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

if (process.env.OMB_TEST_OBSTRUCT_ATTACHMENTS === "1") {
  if (!process.env.OMB_DATA_DIR) throw new Error("Expected the isolated verification server");
  writeFileSync(join(process.env.OMB_DATA_DIR, "attachments"), "fixture obstruction");
}
