// Paths written one way before they are compared: on Windows with the long
// name on disk, elsewhere as before. The other system is a stand-in.
import { mkdirSync, symlinkSync } from "node:fs";
import { join, relative, win32 } from "node:path";
import { describe, expect, it } from "vitest";

import { temp } from "../testing/workspace-fixture.ts";
import { canonicalPath, comparablePath, folderHolds, realPath, type PathSystem } from "./real-path.ts";

/** Windows with a short name for the folder `runneradmin`: the plain
 * realpath keeps it, the native one writes it out. */
const disk = (path: string) => {
  if (path.includes("gone")) throw new Error("ENOENT");
  return path;
};
const windows: PathSystem = { platform: "win32", real: disk, native: (path) => disk(path).replace("RUNNER~1", "runneradmin") };

describe("comparing paths", () => {
  it("on Windows a short name and the long one git reports are the same folder", () => {
    const [ours, gits] = ["/Users/RUNNER~1/Temp/root", "/Users/runneradmin/Temp/root/p/w"];
    for (const spelled of [realPath, canonicalPath, comparablePath]) expect(relative(spelled(ours, windows), spelled(gits, windows))).toBe(join("p", "w"));
  });

  it("a folder holds itself and what is in it, by any name, and not one whose name begins alike", () => {
    const base = temp("omb-holds-");
    for (const name of ["work", "work/..notes", "work-2"]) mkdirSync(join(base, name));
    symlinkSync(join(base, "work"), join(base, "link"), "junction");
    const held = (path: string) => folderHolds(join(base, "work"), join(base, path));
    expect(["work", "work/..notes", "link/..notes", "work/gone"].map(held)).toEqual([true, true, true, true]);
    expect(["work-2", ".", "gone"].map(held)).toEqual([false, false, false]);
  });

  it("a path with nothing there is text for a comparison, and an error where it must exist", () => {
    expect(canonicalPath("/a/gone", windows)).toBe(comparablePath("/a/gone", windows));
    expect(() => realPath("/a/gone", windows)).toThrow("ENOENT");
  });

  it("writes out the part of a Windows path that is there when its end is not, on any system", () => {
    const native = (path: string) => {
      if (/new/.test(path)) throw new Error("ENOENT");
      return path.replace("RUNNER~1", "runneradmin");
    };
    expect(canonicalPath("C:\\Users\\RUNNER~1\\new\\a.ts", { platform: "win32", real: native, native, paths: win32 })).toBe("C:\\Users\\runneradmin\\new\\a.ts");
  });

  it("off Windows a link is followed only where it was before, and nothing asks for the native spelling", () => {
    const root = temp("omb-real-path-");
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "link"), "junction");
    const here: PathSystem = { platform: "linux", real: () => join(root, "real"), native: () => { throw new Error("not asked"); } };
    expect([realPath(join(root, "link"), here), canonicalPath(join(root, "link"), here)]).toEqual([join(root, "real"), join(root, "real")]);
    expect(comparablePath(join(root, "link", "..", "link"), here)).toBe(join(root, "link"));
  });
});
