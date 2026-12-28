// A fake engine for the P2-09 orphan sweep test: starts a helper of its own
// (in its process group, as an engine's MCP servers are), prints both pids,
// and runs until it is stopped. With "exit" as its argument it exits 0 at once;
// with "stubborn" its helper does not end at a SIGTERM.
import { spawn } from "node:child_process";

if (process.argv[2] === "exit") process.exit(0);
const stubborn = process.argv[2] === "stubborn" ? "process.on('SIGTERM', () => {});" : "";
const helper = spawn(process.execPath, ["-e", `${stubborn} setInterval(() => {}, 1000); console.log("ready");`], { stdio: ["ignore", "pipe", "ignore"] });
await new Promise((ready) => helper.stdout.once("data", ready));
process.stdout.write(`${JSON.stringify({ engine: process.pid, helper: helper.pid })}\n`);
setInterval(() => {}, 1000);
