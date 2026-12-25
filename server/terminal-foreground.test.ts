import { expect, it, vi } from "vitest";

import { terminalForeground } from "./terminal-foreground.ts";

it.each([
  { what: "in front, or brought back with fg", ps: "  4321  4321\n", state: "on" },
  { what: "started with & or continued with bg", ps: " 4321 1200\n", state: "off" },
  { what: "without a terminal (Linux)", ps: " 4321    -1\n", state: "off" },
  { what: "without a terminal (macOS)", ps: " 4321     0\n", state: "off" },
  { what: "a ps without these columns", ps: "ps: unrecognized option", state: "unknown" },
  { what: "no such process", ps: "", state: "unknown" },
])("$what: $state", async ({ ps, state }) => {
  const ask = vi.fn(async () => ps);
  for (const platform of ["darwin", "linux"] as const) expect(await terminalForeground(ask, platform, 4321)).toBe(state);
  expect(ask).toHaveBeenCalledWith(4321);
});

it("does not know when ps cannot be run or does not answer", async () => {
  expect(await terminalForeground(async () => { throw new Error("spawn ps ENOENT"); }, "linux", 1)).toBe("unknown");
});

it("asks nothing on Windows, which has no background jobs that keep the terminal", async () => {
  const ask = vi.fn(async () => "");
  expect(await terminalForeground(ask, "win32", 1)).toBe("on");
  expect(ask).not.toHaveBeenCalled();
});
