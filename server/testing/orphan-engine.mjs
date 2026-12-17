// A fake engine for the P2-09 orphan sweep test: starts a helper of its own
// (in its process group, as an engine's MCP servers are), prints both pids,
// and runs until it is stopped. With "exit" as its argument it exits 0 at once.
import { spawn } from "node:child_process";

if (process.argv[2] === "exit") process.exit(0);
const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
process.stdout.write(`${JSON.stringify({ engine: process.pid, helper: helper.pid })}\n`);
setInterval(() => {}, 1000);
