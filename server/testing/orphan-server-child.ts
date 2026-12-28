// Child process for the P2-09 hard-kill test (server/routing/processes.test.ts).
//
//   node --experimental-strip-types orphan-server-child.ts <dataDir>
//
// Starts the routing spine on <dataDir> the way the server does, spawns the
// fake engine through spawnCli, waits until its row has its start time and
// executable, prints the engine's and its helper's pids, and then waits to
// be killed hard by the parent.
import { fileURLToPath } from "node:url";

import { childEnv, DIRECT } from "../child-env.ts";
import { spawnCli } from "../procs.ts";
import { startRoutingSpine } from "./spine-with-store.ts";

const [dataDir] = process.argv.slice(2);
if (!dataDir) throw new Error("usage: orphan-server-child.ts <dataDir>");

const spine = startRoutingSpine({ dataDir, appVersion: "9.9.9" });
const engine = spawnCli(process.execPath, [fileURLToPath(new URL("./orphan-engine.mjs", import.meta.url))], { env: childEnv({ pass: DIRECT }), stdio: ["pipe", "pipe", "pipe"] }, { threadId: "thread-orphan" });
let pids = "";
engine.stdout.on("data", (chunk: Buffer) => {
  pids += chunk.toString();
});
const ready = setInterval(() => {
  const row = spine.hdb.db.prepare("SELECT os_start_time, exe FROM run_processes WHERE pid = ?").get(engine.pid!) as { os_start_time: string | null; exe: string | null } | undefined;
  if (!row?.os_start_time || !row.exe || !pids.includes("\n")) return;
  clearInterval(ready);
  process.stdout.write(pids);
}, 20);
