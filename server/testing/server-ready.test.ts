import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

import { waitForExit } from "./cleanup.ts";
import { freePortBlock } from "./ports.ts";
import { waitForServerReady } from "./server-ready.ts";

// A stand-in server: says it is starting, then listens and answers
// /api/health once `ready` names a file that exists, or exits with `exit`.
const fixture = (port: number, script: string): ChildProcess =>
  spawn(process.execPath, ["-e", script, String(port)], { stdio: ["ignore", "pipe", "pipe"] });
const LISTEN = `
const { createServer } = require("node:http");
const port = Number(process.argv[1]);
process.stderr.write("starting\\n");
const listen = () => createServer((req, res) => { res.writeHead(req.url === "/api/health" ? 200 : 404); res.end(); }).listen(port, "127.0.0.1");
`;

describe("waitForServerReady", () => {
  let child: ChildProcess | undefined;
  afterEach(async () => { await waitForExit(child, { signal: "SIGKILL" }); });

  it("resolves once the server answers health, however long it took to start listening", async () => {
    const port = await freePortBlock([0]);
    // Listens only after a parent message, so the start takes exactly as long
    // as this test decides, with no clock in either process.
    child = spawn(process.execPath, ["-e", `${LISTEN} process.on("message", () => listen());`, String(port)], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
    const waiting = waitForServerReady(child, `http://127.0.0.1:${port}`);
    let settled = false;
    void waiting.then(() => { settled = true; }, () => { settled = true; });
    // Several refused polls go by without the wait giving up.
    await new Promise((resolve) => child!.stderr!.once("data", resolve));
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(settled).toBe(false);
    child.send("listen");
    await expect(waiting).resolves.toBeUndefined();
  });

  it("rejects as soon as the server exits, quoting its output", async () => {
    const port = await freePortBlock([0]);
    let output = "";
    child = fixture(port, `process.stderr.write("EADDRINUSE fixture\\n"); process.exit(3);`);
    child.stderr!.on("data", (chunk) => (output += chunk));
    await expect(waitForServerReady(child, `http://127.0.0.1:${port}`, { output: () => output }))
      .rejects.toThrow(/exited \(code 3\) before it answered \/api\/health/);
  });

  it("keeps waiting while the answer is not the one asked for, and stops when the caller aborts", async () => {
    const port = await freePortBlock([0]);
    child = fixture(port, `${LISTEN.replace("200", "503")} listen();`);
    const abort = new AbortController();
    const waiting = waitForServerReady(child, `http://127.0.0.1:${port}`, { signal: abort.signal });
    await new Promise((resolve) => setTimeout(resolve, 300));
    abort.abort();
    await expect(waiting).rejects.toThrow(/stopped waiting/);
  });
});
