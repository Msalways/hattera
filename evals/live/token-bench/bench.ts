// The token benchmark: an app, built and then changed by each setup
// (README.md beside this file).
//
//   node evals/live/token-bench/bench.ts <label> <trip|notebook> <setups>
//   node evals/live/token-bench/bench.ts pilot trip AD
//   node evals/live/token-bench/bench.ts before notebook BCD BCD
//
// LIVE: it uses the owner's plans. Setups B to E start a Hattera server, which
// only a person may allow on their own computer (docs/ci.md).
import { isJob } from "./app.ts";
import { claudeAlone } from "./claude-alone.ts";
import { withHattera } from "./hattera.ts";
import { places, RESULTS, say, SETUPS, type Row, type Setup } from "./run.ts";
import { assertMayStartServer } from "../../../scripts/testing/may-start-servers.mjs";

const [label, job, ...rounds] = process.argv.slice(2);
if (!label || !/^[\w-]{1,40}$/.test(label) || !isJob(job) || !rounds.length || rounds.some((round) => !/^[A-E]+$/.test(round) || new Set(round).size !== round.length)) {
  console.error("Usage: bench.ts <label> <trip|notebook> <setups> [<setups> ...]   for example: bench.ts pilot trip AD");
  process.exit(2);
}
if (/[B-E]/.test(rounds.join(""))) assertMayStartServer("a Hattera server");

// Two runs work at a time; a waiting one gives its place away. Runs of one
// setup follow each other: side by side they could read what the other stored
// and look cheaper than they are.
const slots = places(2);
const setups = [...new Set(rounds.join(""))] as Setup[];
const rows: Row[] = [];
await Promise.all(setups.map(async (setup) => {
  for (const [index, round] of rounds.entries()) {
    if (!round.includes(setup)) continue;
    const name = rounds.length > 1 ? `${label}-${index + 1}` : label;
    try {
      rows.push(await slots.work(() => {
        say(setup, `${SETUPS[setup]}: started (${name})`);
        return setup === "A" ? claudeAlone(name, job, slots) : withHattera(setup, job, name, slots);
      }));
    } catch (error) {
      say(setup, `did not run: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  }
}));

const thousands = (value: number) => `${(value / 1000).toFixed(1)}k`;
console.log("\nsetup  request  checks  requests  processed  read again  written  seconds");
for (const row of rows.sort((a, b) => a.setup.localeCompare(b.setup) || a.label.localeCompare(b.label))) {
  for (const [index, request] of row.requests.entries()) {
    console.log([row.setup.padEnd(5), index ? "change " : "build  ", `${request.score.passed}/${request.score.total}`.padEnd(6), String(request.all.requests).padEnd(8), thousands(request.all.processed).padEnd(9), thousands(request.all.reread).padEnd(10), thousands(request.all.output).padEnd(7), request.seconds].join("  "));
    for (const [model, sum] of Object.entries(request.models)) console.log(`         ${model}: ${sum.requests} requests, ${thousands(sum.processed)} processed, ${thousands(sum.reread)} read again, ${thousands(sum.output)} written`);
  }
  if (row.error) console.log(`       stopped early: ${row.error.split("\n")[0]}`);
}
console.log(`\nKept in ${RESULTS}`);
process.exit();
