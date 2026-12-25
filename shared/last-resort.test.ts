// Each case is a small Node process of its own: what is tested is how it ends.
// None of them starts a Hattera server.
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";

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

/** Installed as the server does it, with a record and a shutdown that print. */
const INSTALL = `const lastResort = installLastResort({
  exitCode: 76, deadlineMs: 400, redact: (text) => text.replace("sk-secret", "[hidden]"),
  record: (caught) => console.log("record " + JSON.stringify(caught)),
  shutDown: () => { console.log("shutting down"); setTimeout(() => { console.log("closed"); process.exit(76); }, 20); },
});
setInterval(() => {}, 1000);
`;
const recordOf = (out: string) => JSON.parse(/^record (.*)$/m.exec(out)![1]!) as Record<string, string>;

describe("installLastResort", () => {
  it("logs a throw in a timer in full, records it, shuts down and exits with the restart code", async () => {
    const { code, out, err } = await run(`${INSTALL}setTimeout(() => { throw Object.assign(new TypeError("key sk-secret\\nrefused " + "x".repeat(400)), { code: "EKEY" }); }, 1);`);
    expect(code).toBe(76);
    expect(out.split("\n").map((line) => line.split(" ")[0])).toEqual(["record", "shutting", "closed", ""]);
    expect(err).toMatch(/^\[last resort\] uncaughtException, restarting: TypeError: key sk-secret\nrefused x+\n\s+at /);
    const caught = recordOf(out);
    expect(caught).toMatchObject({ at: expect.stringMatching(/^\d{4}-\d\d-\d\dT/), origin: "uncaughtException" });
    // One line, redacted, bounded, no stack.
    expect(caught.error).toMatch(/^TypeError \(EKEY\): key \[hidden\] refused x+$/);
    expect(caught.error).toHaveLength(200);
  });

  it("does the same for a rejection nobody waits for, a plain object included", async () => {
    const { code, out, err } = await run(`${INSTALL}void Promise.reject({ status: 500, body: { reason: "quota" } });`);
    expect(code).toBe(76);
    expect(err).toContain("unhandledRejection, restarting: a thrown object with status, body");
    expect(err).not.toContain("quota");
    expect(recordOf(out)).toMatchObject({ origin: "unhandledRejection", error: "Thrown value: a thrown object with status, body { status: 500 }" });
  });

  it("exits by the deadline when the shutdown hangs, and at once when it fails or a second error comes", async () => {
    const hang = INSTALL.replace(/shutDown: .*/, 'shutDown: () => { console.log("shutting down"); },');
    const boom = 'setTimeout(() => { throw new Error("first"); }, 1);';
    const started = Date.now();
    const hung = await run(hang + boom);
    expect(hung.code).toBe(76);
    expect(hung.err).toContain("the shutdown did not finish in 400 ms, exiting now");
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);

    const long = hang.replace("deadlineMs: 400", "deadlineMs: 60_000");
    const second = await run(`${long}${boom}setTimeout(() => { throw new Error("second"); }, 30);`);
    expect(second.code).toBe(76);
    expect(second.err).toMatch(/again while shutting down, exiting now: Error: second/);
    // Only the first is recorded: it is why the process restarts.
    expect(second.out.match(/^record /gm)).toHaveLength(1);

    const failed = await run(long.replace('console.log("shutting down");', 'throw new Error("cannot shut down");') + boom);
    expect(failed.code).toBe(76);
    expect(failed.err).toContain("shutting down failed: Error: cannot shut down");
  });

  it("still restarts when neither the log nor the record can be written, and for a value that cannot be shown", async () => {
    const broken = INSTALL.replace(/record: .*/, 'record: () => { throw new Error("ENOSPC"); }, log: () => { throw new Error("no log"); },');
    const { code, err } = await run(`${broken}setTimeout(() => { throw Object.defineProperty(new Error("x"), "stack", { get() { throw new Error("getter"); } }); }, 1);`);
    expect(code).toBe(76);
    expect(err).toContain("recording failed: Error: ENOSPC");
    // The next start has nothing to report, so this output says it in one line.
    expect(err).toMatch(/^\[last resort\] not recorded: Error: x$/m);
    expect(err).toContain("logging failed: Error: no log");
    expect((await run(`${INSTALL}setTimeout(() => { throw undefined; }, 1);`)).code).toBe(76);
  });

  it("tells a launcher that does not see the output, and says nothing twice when the record is kept", async () => {
    const told = INSTALL.replace("record:", 'tellLauncher: (error) => console.log("told " + error),\n  record:');
    const { out, err } = await run(`${told}setTimeout(() => { throw new Error("first"); }, 1);`);
    expect(out).toContain("told Error: first\n");
    expect(err).not.toContain("not recorded");
  });

  it("leaves an error before it is installed to end the start, and a port in use", async () => {
    for (const early of [`setTimeout(() => { throw new Error("too early"); }, 1);`, `void Promise.reject(new Error("too early"));`]) {
      const { code, out, err } = await run(`${early}\nsetTimeout(() => { ${INSTALL} console.log("serving"); }, 60);`);
      expect({ code, out }).toEqual({ code: 1, out: "" });
      expect(err).toContain("too early");
    }
    const taken = await run(`import { createServer } from "node:http";
const first = createServer();
first.listen(0, "127.0.0.1", () => createServer().listen(first.address().port, "127.0.0.1", () => { ${INSTALL} console.log("serving"); }));`);
    expect({ code: taken.code, out: taken.out }).toEqual({ code: 1, out: "" });
    expect(taken.err).toContain("EADDRINUSE");
  });

  it("lets an error end a process that was told to stop, but not one already restarting", async () => {
    const stopping = await run(`${INSTALL}lastResort.release();\nsetTimeout(() => { throw new Error("while stopping"); }, 1);`);
    expect(stopping.code).toBe(1);
    expect(stopping.out).toBe("");
    const restarting = await run(`${INSTALL.replace(/shutDown: .*/, "shutDown: () => {},")}setTimeout(() => { throw new Error("first"); }, 1);\nsetTimeout(() => { lastResort.release(); }, 20);`);
    expect(restarting.code).toBe(76);
  });
});
