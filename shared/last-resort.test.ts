// Each case is a small Node process of its own: what is tested is whether it
// goes on or ends. None of them starts a Hattera server.
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { redactSecretsInText } from "./redact.ts";

const MODULE = new URL("./last-resort.mjs", import.meta.url).href;

function run(script: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `import { installLastResort } from ${JSON.stringify(MODULE)};\n${script}`], { stdio: ["ignore", "pipe", "pipe"], timeout: 15_000 });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

const LATER = `
setTimeout(() => { throw new TypeError("thrown in a timer"); }, 1);
setTimeout(() => { void Promise.reject(new RangeError("nobody waits")); }, 5);`;

describe("installLastResort", () => {
  it("logs a throw in a timer and an unheld rejection in full, counts them, and the process goes on", async () => {
    const { code, out, err } = await run(`const lastResort = installLastResort();${LATER}
setTimeout(() => { console.log(JSON.stringify(lastResort.caught())); }, 60);`);
    expect(code).toBe(0);
    expect(err).toMatch(/\[last resort\] uncaughtException, the process goes on: TypeError: thrown in a timer\n\s+at /);
    expect(err).toMatch(/\[last resort\] unhandledRejection, the process goes on: RangeError: nobody waits\n\s+at /);
    expect(JSON.parse(out)).toEqual({ count: 2, lastAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), last: "RangeError" });
  });

  it("still answers a request after one", async () => {
    const { code, out } = await run(`import { createServer } from "node:http";
installLastResort({ log: () => {} });
const server = createServer((_req, res) => { setTimeout(() => { throw new Error("after the answer"); }, 1); res.end("answered"); });
server.listen(0, "127.0.0.1", async () => {
  const ask = async () => (await fetch("http://127.0.0.1:" + server.address().port)).text();
  console.log(await ask());
  await new Promise((resolve) => setTimeout(resolve, 30));
  console.log(await ask());
  await new Promise((resolve) => setTimeout(resolve, 30));
  server.close(); server.closeAllConnections();
});`);
    expect({ code, out }).toEqual({ code: 0, out: "answered\nanswered\n" });
  });

  it("goes on when the log throws, and for a value that cannot be described", async () => {
    const { code, out, err } = await run(`const lastResort = installLastResort({ log: () => { throw new Error("the disk is full"); }, redact: () => { throw new Error("no redaction"); } });
setTimeout(() => { throw Object.create(null); }, 1);
setTimeout(() => { throw Object.defineProperty(new Error("x"), "stack", { get() { throw new Error("getter"); } }); }, 3);
setTimeout(() => { throw undefined; }, 5);
setTimeout(() => { console.log(lastResort.caught().count, lastResort.caught().last); }, 60);`);
    expect({ code, out }).toEqual({ code: 0, out: "3 an error that cannot be shown\n" });
    expect(err).toContain("the disk is full");
  });

  it("leaves an error before it is installed to end the start, and a port in use", async () => {
    for (const early of [`setTimeout(() => { throw new Error("too early"); }, 1);`, `void Promise.reject(new Error("too early"));`]) {
      const { code, out, err } = await run(`${early}\nsetTimeout(() => { installLastResort(); console.log("serving"); }, 60);`);
      expect({ code, out }).toEqual({ code: 1, out: "" });
      expect(err).toContain("too early");
    }
    const taken = await run(`import { createServer } from "node:http";
const first = createServer();
first.listen(0, "127.0.0.1", () => createServer().listen(first.address().port, "127.0.0.1", () => { installLastResort(); console.log("serving"); }));`);
    expect({ code: taken.code, out: taken.out }).toEqual({ code: 1, out: "" });
    expect(taken.err).toContain("EADDRINUSE");
  });

  it("lets an error end the process again once released", async () => {
    const { code, err } = await run(`const lastResort = installLastResort();\nlastResort.release();\nsetTimeout(() => { throw new Error("while stopping"); }, 1);\nsetTimeout(() => {}, 5000);`);
    expect(code).toBe(1);
    expect(err).toContain("while stopping");
  });

  it("puts no stack and no secret in the summary", async () => {
    const { out } = await run(`const lastResort = installLastResort({ log: () => {}, redact: (text) => text.replace("sk-secret", "[hidden]") });
setTimeout(() => { throw Object.assign(new Error("key sk-secret\\nrefused " + "x".repeat(500)), { code: "EKEY" }); }, 1);
setTimeout(() => { console.log(JSON.stringify(lastResort.caught().last)); }, 40);`);
    const last = JSON.parse(out) as string;
    expect(last).toMatch(/^Error \(EKEY\): key \[hidden\] refused x+$/);
    expect(last).toHaveLength(200);
    // The server's own redaction (runtime.ts) knows the shapes of real ones.
    expect(redactSecretsInText(`key sk-${"aB3dE6gH9k".repeat(4)} refused`)).not.toContain("aB3dE6gH9k");
  });
});
