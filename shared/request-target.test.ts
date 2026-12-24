import { describe, expect, it } from "vitest";
import { readRequestTarget } from "./request-target.mjs";

describe("readRequestTarget", () => {
  it("answers null, and never throws, for a target that is not one", () => {
    for (const target of ["//[", "//[/../hooks/x", "http://[", "//host:99999/", "http://host:port/", "", undefined]) {
      expect(readRequestTarget(target), String(target)).toBeNull();
    }
  });

  it("reads a target exactly as the URL parser does", () => {
    for (const target of ["/", "/health", "/hooks/wh_1/secret?x=1&y=%20", "/a/../b", "/%E0%A4%A", "/ok//[", "*"]) {
      expect(readRequestTarget(target)?.href, target).toBe(new URL(target, "http://localhost").href);
    }
  });

  it("keeps the path and query of a target that names a host, never the host", () => {
    const base = "http://127.0.0.1:4321";
    for (const [target, href] of [
      ["http://other.test/x?y=1", `${base}/x?y=1`],
      ["https://user:secret@other.test:99/x", `${base}/x`],
      ["http://user:secret@127.0.0.1:4321/x", `${base}/x`],
      ["//other.test/x", `${base}/x`],
      ["/\\other.test/x", `${base}/x`],
      // The rest would name a host again if it were read as an address.
      ["http://other.test//evil.test/x", `${base}//evil.test/x`],
    ] as const) {
      const url = readRequestTarget(target, base);
      expect(url?.origin, target).toBe(base);
      expect(url?.href, target).toBe(href);
    }
    for (const target of ["ftp://other.test/x", "file:///etc/hosts", "data:text/plain,x", "other:x"]) {
      expect(readRequestTarget(target, base), target).toBeNull();
    }
  });

  it("completes a target with the base it is given", () => {
    expect(readRequestTarget("/x?y=1", "http://127.0.0.1:4321")?.href).toBe("http://127.0.0.1:4321/x?y=1");
  });
});
