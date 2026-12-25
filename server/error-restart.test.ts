import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setStructuredDocumentSink } from "./atomic.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createErrorRestartReport, ERROR_RESTART_DEADLINE_MS, errorRestartForHealth, writeErrorRestart } from "./error-restart.ts";

const atomicFails = vi.hoisted(() => ({ now: false }));
vi.mock("./atomic.ts", async (original) => {
  const real = await original<typeof import("./atomic.ts")>();
  return { ...real, writeFileAtomic: (...args: Parameters<typeof real.writeFileAtomic>) => {
    if (atomicFails.now) throw new Error("ENOSPC: no space left on device");
    return real.writeFileAtomic(...args);
  } };
});

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-error-restart-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const readErrorRestart = (from: string) => createErrorRestartReport(from).last();

const caught = { at: "2026-12-25T10:00:00.000Z", origin: "uncaughtException", error: "Error (ENOSPC): no space left on device" } as const;

it("is read by the next start as it was written, and the latest one counts", () => {
  expect(readErrorRestart(dir)).toBeNull();
  writeErrorRestart(dir, { ...caught, at: "2026-12-24T10:00:00.000Z" });
  writeErrorRestart(dir, caught);
  expect(readErrorRestart(dir)).toEqual(caught);
});

it("never stops a start: a file that is not one of ours is none", () => {
  for (const text of ["", "{", "null", '{"at":"yesterday","origin":"uncaughtException","error":"x"}']) {
    writeFileSync(join(dir, "error-restart.json"), text);
    expect(readErrorRestart(dir), text).toBeNull();
  }
});

it("tells everyone signed in when it was and what it did to their work, and only an admin the error", () => {
  expect(errorRestartForHealth(caught, true)).toEqual({ at: caught.at, error: caught.error, interruptedChatTurns: "not_resent", handedOverWork: "may_run_again_once" });
  expect(errorRestartForHealth(caught, false)).toEqual({ at: caught.at, interruptedChatTurns: "not_resent", handedOverWork: "may_run_again_once" });
  expect(errorRestartForHealth(null, true)).toBeNull();
});

it("is logged by the start that follows it and no other, and reported by each until the owner has seen it", () => {
  writeErrorRestart(dir, caught);
  const logged: string[] = [];
  const log = (line: string) => { logged.push(line); };
  createErrorRestartReport(dir).logOnce(log);
  expect(logged).toEqual([expect.stringContaining(caught.error)]);
  // Another start, for another reason, hours or minutes later.
  const later = createErrorRestartReport(dir);
  later.logOnce(log);
  expect(logged).toHaveLength(1);
  expect(later.last()).toEqual(caught);
  later.seen();
  expect(later.last()).toBeNull();
  expect(readErrorRestart(dir)).toBeNull();
  // The next error is a new one.
  writeErrorRestart(dir, { ...caught, at: "2026-12-26T10:00:00.000Z" });
  createErrorRestartReport(dir).logOnce(log);
  expect(logged).toHaveLength(2);
});

it("never leaves an older record standing for an error it could not write", () => {
  writeErrorRestart(dir, caught);
  atomicFails.now = true;
  try {
    expect(() => writeErrorRestart(dir, { ...caught, error: "another" })).toThrow("ENOSPC");
  } finally { atomicFails.now = false; }
  expect(existsSync(join(dir, "error-restart.json"))).toBe(false);
  expect(readErrorRestart(dir)).toBeNull();
});

it("leaves the notice of a newer error when the older one is seen", () => {
  writeErrorRestart(dir, caught);
  const running = createErrorRestartReport(dir);
  // This process goes down for another error while the owner reads the first.
  const newer = { ...caught, at: "2026-12-25T11:00:00.000Z", error: "Error: another" };
  writeErrorRestart(dir, newer);
  running.seen();
  expect(running.last()).toBeNull();
  expect(readErrorRestart(dir)).toEqual(newer);
});

it("is forgotten in the database too, which is where a start with PostgreSQL reads it from", () => {
  const stored = new Map<string, string>();
  const none = () => {};
  setStructuredDocumentSink(dir, { write: (path, text) => { stored.set(path, text); }, remove: (path) => { stored.delete(path); }, removePrefix: none, append: none, replaceLog: none, removeLog: none, removeLogPrefix: none });
  try {
    writeErrorRestart(dir, caught);
    expect([...stored.keys()]).toEqual(["error-restart.json"]);
    createErrorRestartReport(dir).seen();
    expect(stored.size).toBe(0);
    writeErrorRestart(dir, caught);
    atomicFails.now = true;
    expect(() => writeErrorRestart(dir, { ...caught, error: "another" })).toThrow("ENOSPC");
    expect(stored.size).toBe(0);
  } finally {
    atomicFails.now = false;
    // The sink has no off switch: a root nothing here lies under.
    setStructuredDocumentSink(join(dir, "none"), { write: none, remove: none, removePrefix: none, append: none, replaceLog: none, removeLog: none, removeLogPrefix: none });
  }
});

it("gives a shutdown more time than its own bounds add up to", () => {
  const bound = Number(/timeoutMs = ([\d_]+)/.exec(readFileSync(new URL("./graceful-shutdown.ts", import.meta.url), "utf8"))![1]!.replaceAll("_", ""));
  expect(bound).toBeGreaterThan(0);
  expect(ERROR_RESTART_DEADLINE_MS).toBeGreaterThan(bound + 1_000);
});
