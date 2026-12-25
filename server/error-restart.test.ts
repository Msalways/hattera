import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ERROR_RESTART_DEADLINE_MS, errorRestartForHealth, readErrorRestart, writeErrorRestart } from "./error-restart.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-error-restart-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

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
  expect(errorRestartForHealth(caught, true)).toEqual({ at: caught.at, error: caught.error, interruptedTurns: "not_resent" });
  expect(errorRestartForHealth(caught, false)).toEqual({ at: caught.at, interruptedTurns: "not_resent" });
  expect(errorRestartForHealth(null, true)).toBeNull();
});

it("gives a shutdown more time than its own bounds add up to", () => {
  const bound = Number(/timeoutMs = ([\d_]+)/.exec(readFileSync(new URL("./graceful-shutdown.ts", import.meta.url), "utf8"))![1]!.replaceAll("_", ""));
  expect(bound).toBeGreaterThan(0);
  expect(ERROR_RESTART_DEADLINE_MS).toBeGreaterThan(bound + 1_000);
});
