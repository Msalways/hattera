// `hattera serve` on a server that trusts local requests only as a
// service (OMB_LOOPBACK_TRUST=service). The real CLI starts the real server
// in a disposable home: the server refuses session-less local admin requests,
// yet the CLI that started it still prints a pairing code through the secret
// it handed the server on stdin, and keeps running. Separate CLI commands
// (and anything else on the machine, a bot's shell included) are refused
// with an explanation instead of a misleading empty answer. With no owner
// device paired, the server writes a one-time setup code to its own log
// (server/setup-code.ts); that code, not the source address, pairs the
// first device as the owner, once.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const ENTRY = join(SERVER_DIR, "hattera.ts");
const PORT = 38800 + Math.floor(Math.random() * 5_000);
const run = promisify(execFile);

let home: string;
let serve: ChildProcess;
let output = "";

const environment = () => ({
  ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
  ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  HOME: home, USERPROFILE: home, OMB_WEBHOOK_PORT: String(PORT + 1), OMB_LOOPBACK_TRUST: "service",
});
const cli = async (args: string[]) => {
  try {
    const { stdout, stderr } = await run(process.execPath, ["--experimental-strip-types", ENTRY, ...args, "--port", String(PORT), "--data-dir", join(home, "data")], { env: environment(), timeout: 20_000 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
};

describe.skipIf(process.platform === "win32")("hattera serve under service loopback trust", () => {
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), "omb-cli-service-"));
    serve = spawn(process.execPath, ["--experimental-strip-types", ENTRY, "serve", "--port", String(PORT), "--data-dir", join(home, "data")], {
      env: environment(), stdio: ["ignore", "pipe", "pipe"],
    });
    serve.stdout!.on("data", (chunk) => (output += chunk));
    serve.stderr!.on("data", (chunk) => (output += chunk));
    const deadline = Date.now() + 40_000;
    while (!output.includes("stop with Ctrl+C")) {
      if (serve.exitCode !== null) throw new Error(`serve exited:\n${output}`);
      if (Date.now() > deadline) throw new Error(`serve never finished starting:\n${output}`);
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }, 60_000);

  afterAll(async () => {
    await waitForExit(serve, { signal: "SIGINT" });
    await removeTempDir(home);
  });

  it("prints a pairing code for the CLI that started the server and keeps running", async () => {
    expect(output).toContain("local requests: service trust (OMB_LOOPBACK_TRUST)");
    expect(output).toMatch(/pairing code: {2}[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}/);
    expect(output).not.toContain("no pairing code");
    expect(serve.exitCode).toBeNull();
    expect((await fetch(`http://127.0.0.1:${PORT}/api/health`)).status).toBe(200);
  });

  it("refuses everyone else on this machine the pairing route", async () => {
    for (const headers of [{}, { "x-openmausbot-cli-owner": "x".repeat(43) }]) {
      const minted = await fetch(`http://127.0.0.1:${PORT}/api/auth/pairing`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" });
      expect(minted.status).toBe(403);
    }
  });

  it("writes a one-time setup code to its log, once, because no owner device is paired", () => {
    const codes = [...output.matchAll(/setup code: ([A-Z0-9]{4}(?:-[A-Z0-9]{4}){5})\b/g)].map((match) => match[1]);
    expect(codes).toHaveLength(1);
    expect(output.split(codes[0]!).length - 1).toBe(1);
  });

  it("explains itself to separate CLI commands instead of printing an empty answer", async () => {
    for (const args of [["sessions"], ["sessions", "revoke", "sess-1"], ["pair", "--label", "Kitchen iPad"]]) {
      const result = await cli(args);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.stderr, args.join(" ")).toContain("does not treat commands on this computer as its owner");
      expect(result.stdout).not.toContain("no paired devices yet");
    }
  }, 60_000);

  it("pairs the first device as the owner with the setup code, once; the code itself is never returned", async () => {
    const code = /setup code: ([A-Z0-9-]+)/.exec(output)![1]!;
    const pair = (body: unknown) => fetch(`http://127.0.0.1:${PORT}/api/auth/pair`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const paired = await pair({ code, label: "first device" });
    expect(paired.status).toBe(200);
    const pairedBody = await paired.json() as { token: string; session: { scopes: string[] } };
    expect(pairedBody.session.scopes).toContain("admin");
    expect(JSON.stringify(pairedBody)).not.toContain(code);
    // Single use.
    expect((await pair({ code, label: "second device" })).status).toBe(401);
    // As the owner now: nothing lists or returns the code.
    const asOwner = { authorization: `Bearer ${pairedBody.token}` };
    for (const path of ["/api/auth/pairing", "/api/auth/sessions", "/api/auth/session"]) {
      const answer = await fetch(`http://127.0.0.1:${PORT}${path}`, { headers: asOwner });
      expect(answer.status, path).toBe(200);
      const text = await answer.text();
      expect(text, path).not.toContain(code);
      expect(text, path).not.toContain(code.replace(/-/g, ""));
    }
    // A bare local request is still not the owner after pairing.
    const bare = await fetch(`http://127.0.0.1:${PORT}/api/auth/pairing`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(bare.status).toBe(403);
    // And the code was logged only the one time.
    expect(output.split(code).length - 1).toBe(1);
  });
});
