import { expect, describe, it } from "vitest";

import { parseWindowsProcesses, windowsProcessList } from "./windows-processes.ts";

const WHOLE = "0|0||0|0|\r\n4|0|20260105110001.154162+060|20000|10000|\r\n10|4|20260105000003.000005-330|0|0|C:\\Programme\\Größe | x\\node.exe\r\nwhole\r\n";

describe("the list of programs on Windows", () => {
  it("is read from WMI's lines, with every time in UTC", () => {
    expect(parseWindowsProcesses(WHOLE)).toEqual([
      { pid: 0, parent: 0, started: "", exe: "", cpuMs: 0 },
      { pid: 4, parent: 0, started: "2026-01-05T10:00:01.1541620Z", exe: "", cpuMs: 3 },
      { pid: 10, parent: 4, started: "2026-01-05T05:30:03.0000050Z", exe: "C:\\Programme\\Größe | x\\node.exe", cpuMs: 0 },
    ]);
  });

  it.each([
    ["was cut off after a line", WHOLE.replace("whole\r\n", "")],
    ["was cut off in a line", WHOLE.slice(0, -20)],
    ["has a line that says something else", WHOLE.replace("10|4|", "an error\r\n10|4|")],
    ["is empty", ""],
    ["has nothing in it", "whole\r\n"],
  ])("is not known when it %s", (_, printed) => {
    expect(parseWindowsProcesses(printed)).toBeUndefined();
  });

  it.runIf(process.platform === "win32")("holds this process on a real Windows", async () => {
    const own = (await windowsProcessList())?.find((one) => one.pid === process.pid);
    expect(own?.exe.toLowerCase()).toBe(process.execPath.toLowerCase());
    expect(Math.abs(Date.parse(own!.started) - (Date.now() - process.uptime() * 1000))).toBeLessThan(5_000);
    expect(own!.cpuMs).toBeGreaterThan(0);
  }, 30_000);
});
