// K4: the Terminal tab opens only in a real project folder, canonicalised.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { checkTerminalFolder } from "./folder.ts";

let root: string;
let home: string;
let project: string;

beforeEach(() => {
  // .native, as the product resolves: it expands 8.3 names (C:\Users\RUNNER~1
  // on the Windows runner) where plain realpathSync keeps them.
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "omb-terminal-folder-")));
  home = join(root, "home");
  project = join(home, "code", "app");
  mkdirSync(project, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("the terminal's folder", () => {
  it("accepts a project folder, as its canonical path", () => {
    expect(checkTerminalFolder(project, home)).toEqual({ ok: true, folder: project });
  });

  it("follows a symlink to where it really points", () => {
    const link = join(root, "link");
    symlinkSync(project, link, "dir");
    expect(checkTerminalFolder(link, home)).toEqual({ ok: true, folder: project });
  });

  it("refuses a relative, missing or file path", () => {
    expect(checkTerminalFolder("code/app", home).ok).toBe(false);
    expect(checkTerminalFolder(join(root, "gone"), home)).toMatchObject({ ok: false, reason: "the working folder does not exist" });
    const file = join(project, "file.txt");
    writeFileSync(file, "x");
    expect(checkTerminalFolder(file, home)).toMatchObject({ ok: false, reason: "the working folder is not a folder" });
  });

  it("refuses the home folder itself, also through a symlink, but not a folder inside it", () => {
    expect(checkTerminalFolder(home, home).ok).toBe(false);
    const link = join(root, "home-link");
    symlinkSync(home, link, "dir");
    expect(checkTerminalFolder(link, home).ok).toBe(false);
    expect(checkTerminalFolder(join(home, "code"), home).ok).toBe(true);
  });

  it("refuses the filesystem root", () => {
    expect(checkTerminalFolder(parse(root).root, home)).toMatchObject({ ok: false, reason: "the terminal does not open at the filesystem root" });
  });
});
