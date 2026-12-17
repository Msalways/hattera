import { describe, expect, it } from "vitest";
import { narrowedShowsIn, parseShowsInPatch, showsInMode, showsInOf } from "./shows-in.ts";

describe("Personal / Code tag (SV-10)", () => {
  it("reads an absent, both or unknown tag as both sides", () => {
    expect(showsInOf({})).toBe("both");
    expect(showsInOf(undefined)).toBe("both");
    expect(showsInOf({ showsIn: "both" })).toBe("both");
    expect(showsInOf({ showsIn: "work" })).toBe("both");
    expect(showsInOf({ showsIn: "code" })).toBe("code");
    expect(showsInOf({ showsIn: "personal" })).toBe("personal");
  });

  it("shows an untagged record on both sides and a tagged one on its side only", () => {
    expect(showsInMode({}, "personal")).toBe(true);
    expect(showsInMode({}, "code")).toBe(true);
    expect(showsInMode({ showsIn: "code" }, "code")).toBe(true);
    expect(showsInMode({ showsIn: "code" }, "personal")).toBe(false);
    expect(showsInMode({ showsIn: "personal" }, "code")).toBe(false);
  });

  it("stores nothing for both or null, and refuses anything else", () => {
    expect(parseShowsInPatch("both")).toEqual({ ok: true, stored: undefined });
    expect(parseShowsInPatch(null)).toEqual({ ok: true, stored: undefined });
    expect(parseShowsInPatch("code")).toEqual({ ok: true, stored: "code" });
    expect(parseShowsInPatch("personal")).toEqual({ ok: true, stored: "personal" });
    for (const bad of ["Code", "", 1, true, {}, []]) expect(parseShowsInPatch(bad).ok).toBe(false);
  });

  it("copies only a narrowed tag", () => {
    expect(narrowedShowsIn({})).toEqual({});
    expect(narrowedShowsIn({ showsIn: "both" })).toEqual({});
    expect(narrowedShowsIn({ showsIn: "code" })).toEqual({ showsIn: "code" });
  });
});
