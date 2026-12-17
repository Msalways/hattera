// Child process for the P2-08 crash test (server/routing/segments.test.ts).
//
//   node --experimental-strip-types segment-crash-child.ts <dataDir>
//
// Opens <dataDir>/hattera.db, creates a delegated run and starts it, which
// writes its first segment, then kills itself with SIGKILL where the driver
// would be called: nothing ends the segment or marks the boot clean.
import { openHdb } from "../hdb/open.ts";
import { createRunStore } from "../routing/runs.ts";

const [dataDir] = process.argv.slice(2);
if (!dataDir) throw new Error("usage: segment-crash-child.ts <dataDir>");

const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
const runs = createRunStore(hdb);
const run = runs.create({ kind: "delegation", requested: { instanceId: "engine-a", model: "model-1" }, selectionSource: "lead", botId: "worker", threadId: "thread-crash", sessionKey: "thread-crash" });
runs.transition(run.id, "running", { reason: "dispatched" });
process.stdout.write(`${run.id}\n`, () => process.kill(process.pid, "SIGKILL"));
