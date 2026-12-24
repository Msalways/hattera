import { describe, expect, it } from "vitest";
import { readRequestTarget } from "./request-target.mjs";

describe("readRequestTarget", () => {
  it("answers null, and never throws, for a target that is not one", () => {
    for (const target of ["//[", "//[/../hooks/x", "http://[", "//host:99999/", "http://host:port/", "", undefined]) {
      expect(readRequestTarget(target), String(target)).toBeNull();
    }
  });

  it("reads a target exactly as the URL parser does", () => {
    for (const target of ["/", "/health", "/hooks/wh_1/secret?x=1&y=%20", "/a/../b", "/%E0%A4%A", "/ok//[", "//other.test/x", "http://other.test/x", "*"]) {
      expect(readRequestTarget(target)?.href, target).toBe(new URL(target, "http://localhost").href);
    }
    expect(readRequestTarget("/x?y=1", "http://127.0.0.1:4321")?.href).toBe("http://127.0.0.1:4321/x?y=1");
  });
});
