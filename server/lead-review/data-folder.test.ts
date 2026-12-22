// A3: Hattera's data folder by where a path lands, not by its text.
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { temp } from "../testing/workspace-fixture.ts";
import { dataFolderGuard, placeCommand, resolvePhysical, shellWords, type ResolveFs } from "./data-folder.ts";

function layout() {
  const base = realpathSync(temp("omb-data-folder-"));
  const data = join(base, ".hattera");
  const desk = join(data, "workspaces", "bot-a");
  const otherDesk = join(data, "workspaces", "bot-b");
  const ws = join(base, "Hattera", "worktrees", "proj", "slice");
  for (const folder of [desk, otherDesk, join(ws, "src")]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(data, "config.json"), "{}");
  symlinkSync(data, join(ws, "src", "link"));
  symlinkSync(join(data, "not-yet.json"), join(ws, "dangling"));
  symlinkSync("../../../../.hattera", join(ws, "relative-link"));
  symlinkSync(data, join(desk, "out"));
  const guard = dataFolderGuard({ dataFolders: [data], desks: [desk] });
  return { base, data, desk, otherDesk, ws, guard };
}

describe("resolvePhysical", () => {
  it("follows links, also to a target that does not exist yet, and takes `..` after them", () => {
    const { data, ws } = layout();
    expect(resolvePhysical(join(ws, "src", "link", "config.json"))).toEqual({ path: join(data, "config.json") });
    expect(resolvePhysical(join(ws, "dangling"))).toEqual({ path: join(data, "not-yet.json") });
    expect(resolvePhysical(join(ws, "relative-link", "config.json"))).toEqual({ path: join(data, "config.json") });
    // `link/..` is the parent of the link's target, not the link's folder.
    expect(resolvePhysical(`${ws}/src/link/../.hattera/config.json`)).toEqual({ path: join(data, "config.json") });
    expect(resolvePhysical(join(ws, "src", "new", "file.ts"))).toEqual({ path: join(ws, "src", "new", "file.ts") });
  });

  it("is unknown on a relative path, `..` after a missing folder, a file used as a folder, and any error but ENOENT", () => {
    const { ws } = layout();
    expect(resolvePhysical("src/a.ts")).toHaveProperty("unknown");
    expect(resolvePhysical(`${ws}/missing/../src`)).toHaveProperty("unknown");
    writeFileSync(join(ws, "file"), "");
    expect(resolvePhysical(join(ws, "file", "inside"))).toHaveProperty("unknown");
    const denied: ResolveFs = { lstat: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); }, readlink: () => "" };
    expect(resolvePhysical("/a/b", denied)).toHaveProperty("unknown");
    const loop: ResolveFs = { lstat: () => ({ isSymbolicLink: () => true, isDirectory: () => false }), readlink: () => "/loop" };
    expect(resolvePhysical("/loop", loop)).toHaveProperty("unknown");
  });
});

describe("dataFolderGuard", () => {
  it("places paths in the data folder, outside it, or in the requester's own desk", () => {
    const { data, desk, otherDesk, ws, guard } = layout();
    expect(guard.place(join(data, "config.json"))).toBe("protected");
    expect(guard.place(join(ws, "dangling"))).toBe("protected");
    expect(guard.place(join(ws, "src", "app.ts"))).toBe("free");
    expect(guard.place(join(desk, "notes.md"))).toBe("free");
    expect(guard.place(join(otherDesk, "notes.md"))).toBe("protected");
    // A link in the desk that leads out of it.
    expect(guard.place(join(desk, "out", "config.json"))).toBe("protected");
    expect(guard.place("relative.txt")).toBe("unknown");
  });

  it("compares without case on macOS and Windows", () => {
    const { data } = layout();
    const guard = dataFolderGuard({ dataFolders: [data], platform: "darwin" });
    expect(guard.place(data.replace(".hattera", ".HATTERA"))).toBe("protected");
  });
});

describe("placeCommand", () => {
  it("reads every word from the folder, and from every folder a cd moves to", () => {
    const { data, desk, ws, guard } = layout();
    expect(placeCommand("git add -A && git commit -m 'fix'", ws, guard).place).toBe("free");
    expect(placeCommand(`cd ${ws}/src && cat link/config.json`, ws, guard).place).toBe("protected");
    expect(placeCommand("cd src && cat link/config.json", ws, guard).place).toBe("protected");
    expect(placeCommand(`cp src/a ${ws}/dangling`, ws, guard).place).toBe("protected");
    expect(placeCommand("cat ../../config.json", desk, guard).place).toBe("protected");
    expect(placeCommand("cat --file=src/link/config.json", ws, guard).place).toBe("protected");
    expect(placeCommand("ls", join(data, "wt", "p", "w"), guard)).toMatchObject({ place: "protected", why: "runs in Hattera's data folder" });
    expect(placeCommand("ls notes", desk, guard).place).toBe("free");
  });

  it("judges a command whose paths cannot be told by its folder alone", () => {
    const { data, ws, guard } = layout();
    for (const command of ["cat $HOME/x", "ls *", "cat ~/x", "eval x", "bash -c 'cat x'", "git -C /x status", "git --git-dir=/x log", "cat 'open"]) {
      expect(placeCommand(command, ws, guard).place, command).toBe("free");
      expect(placeCommand(command, data, guard).place, command).toBe("protected");
    }
    expect(placeCommand("cd - && ls", ws, guard).place).toBe("unknown");
    expect(placeCommand("popd", ws, guard).place).toBe("unknown");
  });

  it("splits words as the shell does", () => {
    expect(shellWords(`cat "a b" 'c d' e\\ f;ls|wc>out`)).toEqual(["cat", "a b", "c d", "e f", "ls", "wc", "out"]);
    expect(shellWords(`cat "open`)).toBeNull();
  });
});
