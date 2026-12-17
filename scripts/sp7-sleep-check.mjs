#!/usr/bin/env node
// SP-7: what a sleep does to Hattera's runs (phase 2, lane R; feeds P2-14).
//
// The owner runs this once on their own machine (decision D8), with nothing
// else running, then puts the machine to sleep for a few minutes and wakes
// it. Agents never run it and never put a machine to sleep. It starts no
// Hattera server, reads no credentials and touches no data folder.
//
//   node scripts/sp7-sleep-check.mjs [--minutes 30] [--out sp7-report.json]
//
// While it waits it:
// - samples the wall clock (Date.now) and the monotonic clock
//   (performance.now, which the timers use) once a second;
// - runs a child process standing in for an engine, which writes a
//   heartbeat once a second;
// - holds an idle loopback TCP connection with a ping each second, standing
//   in for a session's stream;
// - notes which built-in keep-awake helper this machine has (by path only;
//   it is never started).
// After the first gap it reports what each one saw, and exits; with no gap
// it exits after --minutes. The report is printed and written to --out.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

/** A gap shorter than this is scheduling noise, not a sleep. */
export const GAP_MIN_MS = 15_000;
export const SAMPLE_MS = 1_000;

/**
 * What a run of samples says about gaps. Each sample is { wall, mono }.
 * Between two samples taken SAMPLE_MS apart:
 * - `wallGap`: the wall clock moved this much more than the monotonic one
 *   (a monotonic clock that stops in sleep, as on macOS and Linux);
 * - `monoGap`: the monotonic clock itself moved this much more than the
 *   sample period (a monotonic clock that keeps counting in sleep).
 * A step is a gap when either is at least GAP_MIN_MS.
 */
export function gapsIn(samples, { periodMs = SAMPLE_MS, minMs = GAP_MIN_MS } = {}) {
  const gaps = [];
  for (let index = 1; index < samples.length; index += 1) {
    const before = samples[index - 1];
    const after = samples[index];
    const wall = after.wall - before.wall;
    const mono = after.mono - before.mono;
    const wallGap = Math.max(0, wall - mono);
    const monoGap = Math.max(0, mono - periodMs);
    if (wallGap < minMs && monoGap < minMs) continue;
    gaps.push({ at: before.wall, wallMs: wall, monoMs: mono, wallGap, monoGap, monotonicStops: wallGap >= minMs });
  }
  return gaps;
}

/** The built-in keep-awake helper of a platform, if its file exists. */
export function keepAwakeHelperOn(platform, exists = existsSync) {
  if (platform === "darwin") return exists("/usr/bin/caffeinate") ? "/usr/bin/caffeinate" : null;
  if (platform === "linux") return ["/usr/bin/systemd-inhibit", "/bin/systemd-inhibit"].find((file) => exists(file)) ?? null;
  if (platform === "win32") return "powershell.exe SetThreadExecutionState";
  return null;
}

/** The heartbeat file's beats as times; the longest pause between beats. */
export function heartbeatPause(beats) {
  let longest = 0;
  for (let index = 1; index < beats.length; index += 1) longest = Math.max(longest, beats[index] - beats[index - 1]);
  return longest;
}

async function main(argv) {
  const arg = (name, fallback) => {
    const at = argv.indexOf(name);
    return at === -1 ? fallback : argv[at + 1];
  };
  const minutes = Number(arg("--minutes", "30"));
  const out = arg("--out", "sp7-report.json");
  const beatsFile = join(tmpdir(), `sp7-heartbeat-${process.pid}.txt`);
  writeFileSync(beatsFile, "");

  // The stand-in engine: appends the wall time once a second.
  const engine = spawn(process.execPath, ["-e", `const fs=require("node:fs");setInterval(()=>fs.appendFileSync(${JSON.stringify(beatsFile)},Date.now()+"\\n"),${SAMPLE_MS});`], { stdio: "ignore" });
  let engineExit = null;
  engine.on("exit", (code, signal) => (engineExit = { code, signal, at: Date.now() }));

  // The stand-in stream: an idle loopback connection with a ping a second.
  const socketEvents = [];
  const server = createServer((peer) => peer.on("data", (chunk) => peer.write(chunk)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const client = connect(server.address().port, "127.0.0.1");
  client.setKeepAlive(true, 10_000);
  let lastPong = Date.now();
  client.on("data", () => (lastPong = Date.now()));
  for (const event of ["error", "close", "end", "timeout"]) client.on(event, (detail) => socketEvents.push({ event, at: Date.now(), detail: detail ? String(detail) : undefined }));

  const samples = [];
  const started = Date.now();
  const report = await new Promise((resolve) => {
    const tick = setInterval(() => {
      samples.push({ wall: Date.now(), mono: performance.now() });
      if (!client.destroyed) client.write("ping");
      const gaps = gapsIn(samples);
      if (gaps.length && Date.now() - gaps[0].at - gaps[0].wallMs > 5 * SAMPLE_MS) finish(gaps);
      else if (Date.now() - started > minutes * 60_000) finish(gaps);
    }, SAMPLE_MS);
    function finish(gaps) {
      clearInterval(tick);
      const beats = readFileSync(beatsFile, "utf8").split("\n").filter(Boolean).map(Number);
      resolve({
        platform: process.platform,
        node: process.version,
        samples: samples.length,
        gaps,
        engine: { alive: engineExit === null, exit: engineExit, longestHeartbeatPauseMs: heartbeatPause(beats) },
        stream: { open: !client.destroyed, events: socketEvents, msSinceLastPong: Date.now() - lastPong },
        keepAwakeHelper: keepAwakeHelperOn(process.platform),
      });
    }
  });
  engine.kill("SIGTERM");
  client.destroy();
  server.close();
  const text = JSON.stringify(report, null, 2);
  writeFileSync(out, `${text}\n`);
  console.log(text);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
