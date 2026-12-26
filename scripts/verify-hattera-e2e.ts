// One fresh-build acceptance command. Never attaches to a live app or borrows
// provider logins. Optional external challenges still require no account consent.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureUiBrowser } from "./testing/control-hattera-ui.ts";
import { preparePeerFixture } from "../server/testing/collaboration-fixture.ts";
import { assertMayStartServer } from "./testing/may-start-servers.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const args = new Set(process.argv.slice(2));
if ([...args].some(arg => !["--live-network", "--docker"].includes(arg))) throw new Error("Usage: npm run test:e2e -- [--live-network] [--docker]");
assertMayStartServer("a Hattera server and a browser");
const directory = join(root, "output/e2e", `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`);
mkdirSync(directory, { recursive: true, mode: 0o700 });
const report: { ok: boolean; startedAt: string; finishedAt?: string; error?: string; node: string; platform: string; providerAuthorization: string; peerTransport: string; physicalTailnetQualification: string; stages: Array<{ name: string; status: string; durationMs?: number; log?: string; error?: string }> } = {
  ok: false, startedAt: new Date().toISOString(), node: process.version, platform: `${process.platform}-${process.arch}`,
  providerAuthorization: "simulated; no real account authorized", peerTransport: "simulated loopback between independent apps",
  physicalTailnetQualification: "not performed; requires consenting signed-in devices", stages: [],
};
const save = () => writeFileSync(join(directory, "report.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
save();
const environment: NodeJS.ProcessEnv = { ...process.env, OMB_E2E_ARTIFACT_DIR: directory, OMB_VERIFY_SERVER_ENTRY: join(root, "dist-server/index.js"), OMB_VERIFY_WEB_DIST: join(root, "dist") };
let child: ReturnType<typeof spawn> | undefined;
let cancelled = false;
const interrupt = () => { cancelled = true; child?.kill("SIGTERM"); };
process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);

async function stage(name: string, command: string, argv: string[], options: { cwd?: string; timeout?: number } = {}) {
  if (cancelled) throw new Error("E2E run cancelled.");
  const entry: typeof report.stages[number] = { name, status: "running", log: join(directory, `${name}.log`) };
  report.stages.push(entry); save();
  console.log(`E2E: ${name}`);
  const started = Date.now(); let output = "";
  try {
    await new Promise<void>((done, fail) => {
      const running = spawn(command, argv, { cwd: options.cwd ?? root, env: environment, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }); child = running;
      const capture = (chunk: Buffer) => { output += String(chunk); if (output.length > 8 * 1024 * 1024) running.kill("SIGTERM"); };
      running.stdout!.on("data", capture); running.stderr!.on("data", capture);
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; running.kill("SIGTERM"); }, options.timeout ?? 600_000);
      running.once("error", error => { clearTimeout(timer); fail(error); });
      running.once("close", (code, signal) => { clearTimeout(timer); child = undefined; if (code === 0 && !timedOut && !cancelled) done(); else fail(new Error(timedOut ? `${name} exceeded its deadline` : `${name} exited with ${code ?? signal}`)); });
    });
    entry.status = "passed";
  } catch (error) {
    entry.status = "failed"; entry.error = error instanceof Error ? error.message : String(error);
    if (!output.includes("PROBE_OK")) console.error(output.slice(-60000)); throw error;
  } finally {
    entry.durationMs = Date.now() - started; writeFileSync(entry.log!, output, { mode: 0o600 }); save();
  }
}
const node = (name: string, argv: string[], options?: Parameters<typeof stage>[3]) => stage(name, process.execPath, argv, options);

try {
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("Hattera E2E requires Node.js 24 or newer.");
  for (const dependency of ["typescript/bin/tsc", "vitest/vitest.mjs", "vite/bin/vite.js"]) if (!existsSync(join(root, "node_modules", dependency))) throw new Error("Install repository dependencies before running npm run test:e2e.");
  await stage("go-prerequisite", "go", ["version"], { timeout: 15_000 });
  await node("build-server", ["scripts/bundle-server.mjs"]);
  await node("build-web", ["node_modules/vite/bin/vite.js", "build", "--configLoader", "runner"]);
  await node("build-network", ["scripts/prepare-network.mjs", "--current"]);
  environment.OMB_VERIFY_PEER_HELPER = await preparePeerFixture();
  console.log("E2E: preparing isolated browser tooling");
  const browser = await ensureUiBrowser({ ...process.env,
    ...(process.env.OMB_VERIFY_BROWSER_BINARY ? { OMB_AGENT_BROWSER_PATH: process.env.OMB_VERIFY_BROWSER_BINARY } : {}),
    ...(process.env.OMB_VERIFY_BROWSER_CHROME ? { AGENT_BROWSER_EXECUTABLE_PATH: process.env.OMB_VERIFY_BROWSER_CHROME } : {}),
  }, line => console.log(`E2E: ${line}`));
  if (!browser.chrome || !existsSync(browser.chrome)) throw new Error("Browser preparation did not produce a Chrome executable.");
  environment.OMB_VERIFY_BROWSER_BINARY = browser.binary; environment.OMB_VERIFY_BROWSER_CHROME = browser.chrome;
  let lost = 0;
  for (let round = 1; round <= 16; round++) {
    try { await node(`share-${round}`, ["--experimental-strip-types", "scripts/verify-collaboration-ui.ts"], { timeout: 200_000 }); }
    catch { const log = (await import("node:fs")).readFileSync(report.stages.at(-1)!.log!, "utf8"); const kept = log.includes("PROBE_OK"); if (!kept) lost++; console.log(`ROUND ${round} ${kept ? "ok" : "LOST"}`); }
  }
  console.log(`LOST ${lost}`); if (lost) throw new Error("lost clicks");
  report.ok = true;
} catch (error) { report.error = error instanceof Error ? error.message : String(error); console.error(report.error); process.exitCode = 1; }
finally {
  report.finishedAt = new Date().toISOString(); save();
  console.log(`E2E ${report.ok ? "passed" : "failed"}. Report: ${join(directory, "report.json")}`);
  process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt);
}
