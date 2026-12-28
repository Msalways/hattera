// What Settings reads for the keep-awake switch (P2-14, phase-2 open point
// 6): the helper's name, or null when this machine has none, so the switch
// says it is not available here. No helper process is started,
// but on Windows, where the real one is asked once.
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

import { createKeepAwake, keepAwakeHelperFor, keepWindowsAwake, shellHelper } from "./keep-awake.ts";

const never = () => { throw new Error("no process may start in this test"); };

describe("keep-awake availability for Settings", () => {
  it("names the built-in helper where one exists, and none where it does not", () => {
    expect(keepAwakeHelperFor({ platform: "darwin", desktop: false, pid: 1, exists: () => true, spawn: never })?.name).toBe("caffeinate");
    expect(keepAwakeHelperFor({ platform: "darwin", desktop: false, pid: 1, exists: () => false, spawn: never })).toBeNull();
    expect(keepAwakeHelperFor({ platform: "linux", desktop: false, pid: 1, exists: () => false, spawn: never })).toBeNull();
    expect(keepAwakeHelperFor({ platform: "freebsd", desktop: false, pid: 1, exists: () => true, spawn: never })).toBeNull();
  });

  it("reports the helper name, and holds nothing while the setting is off", () => {
    const shell = shellHelper();
    let on = false;
    const keep = createKeepAwake({ enabled: () => on, active: () => true, helper: shell, report: () => undefined });
    expect(keep.helperName()).toBe("desktop app");
    keep.sync();
    expect(shell.held()).toBe(false);
    on = true;
    keep.sync();
    expect(shell.held()).toBe(true);
    on = false;
    keep.sync();
    expect(shell.held()).toBe(false);
    expect(createKeepAwake({ enabled: () => true, active: () => true, helper: null, report: () => undefined }).helperName()).toBeNull();
  });

  it("says so when the helper stops by itself, and not when it was released", () => {
    const said: string[] = [];
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, kill: () => true });
    const hold = () => keepAwakeHelperFor({ platform: "win32", desktop: false, pid: 1, spawn: () => child as never, report: (message) => said.push(message) })!.hold();
    hold();
    child.emit("exit", 1);
    expect(said).toEqual(["PowerShell stopped holding this machine awake (code 1)"]);
    child.removeAllListeners();
    hold().release();
    child.emit("exit", 1);
    expect(said).toHaveLength(1);
  });

  it.runIf(process.platform === "win32")("is not refused by a real Windows", async () => {
    // Everything but the wait at its end.
    const script = keepWindowsAwake(process.pid).replace(/Wait-Process -Id \d+$/, "'held'");
    const { stdout } = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true });
    expect(stdout.trim()).toBe("held");
  }, 120_000);
});
