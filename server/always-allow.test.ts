import { describe, expect, it } from "vitest";

import { narrowAlwaysAllow } from "./always-allow.ts";

describe("narrowing a conversation's always allowed tools", () => {
  it("takes entries away, keeping the rest once each", () => {
    expect(narrowAlwaysAllow(["Read", "Grep", "Bash(git status)"], ["Read", "Read"])).toEqual({ ok: true, list: ["Read"] });
    expect(narrowAlwaysAllow(["Read"], [])).toEqual({ ok: true, list: [] });
  });

  it("never adds an entry, not even to an empty list", () => {
    expect(narrowAlwaysAllow(["Read"], ["Read", "Bash(rm -rf /)"])).toMatchObject({ ok: false, status: 403 });
    expect(narrowAlwaysAllow(undefined, ["Read"])).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses anything that is not a list of tool keys", () => {
    for (const bad of ["Read", null, [1], { Read: true }]) expect(narrowAlwaysAllow(["Read"], bad)).toMatchObject({ ok: false, status: 400 });
  });
});
