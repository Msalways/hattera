// Child process for the P2-07 kill test (server/routing/run-vocabulary.test.ts).
//
//   node --experimental-strip-types run-vocabulary-kill-child.ts <dataDir>
//
// Reports "migrating" (synchronously, so the parent can time a kill), then
// opens <dataDir>/hattera.db with the real migrations up to 0058.
import { writeSync } from "node:fs";

import { openHdb } from "../hdb/open.ts";
import { migrationsUpTo } from "./runs-fixture.ts";

const [dataDir] = process.argv.slice(2);
if (!dataDir) throw new Error("usage: run-vocabulary-kill-child.ts <dataDir>");
writeSync(1, "migrating\n");
openHdb({ dataDir, appVersion: "9.9.9", migrations: migrationsUpTo(58) }).close();
