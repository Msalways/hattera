// A test file leaves nothing behind in the real temp folder: setup.ts points
// every temp folder at one of the file's own, which also holds its throwaway
// home, and removes it when the file ends, read-only review copies included.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import { setTreeWritable } from "../workspaces/git-kind.ts";
import { removeTempDir } from "./cleanup.ts";

const inside = (parent: string, child: string) => {
  const path = relative(parent, child);
  return path !== "" && !path.startsWith("..");
};

describe("test temp folders", () => {
  it("land in this file's own temp folder, in this process and its children", () => {
    // setup.ts made the home in that folder, so removing it takes the home.
    expect(basename(tmpdir())).toMatch(/^omb-[^-]+$/);
    expect(dirname(homedir())).toBe(tmpdir());
    const made = mkdtempSync(join(tmpdir(), "omb-cleanup-"));
    expect(inside(tmpdir(), made)).toBe(true);
    const child = spawnSync(process.execPath, ["-p", "require('node:os').tmpdir()"], { encoding: "utf8" });
    expect(child.status).toBe(0);
    expect(child.stdout.trim()).toBe(tmpdir());
  });

  it("are removed whole when they hold a read-only review copy", async () => {
    const folder = mkdtempSync(join(tmpdir(), "omb-cleanup-review-"));
    const review = join(folder, "review");
    mkdirSync(join(review, "src", "nested"), { recursive: true });
    writeFileSync(join(review, "README.md"), "readme");
    writeFileSync(join(review, "src", "nested", "index.ts"), "export {};");
    setTreeWritable(review, false);

    await removeTempDir(folder);

    expect(existsSync(folder)).toBe(false);
  });
});
