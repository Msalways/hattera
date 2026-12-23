// The pure rules of `{changed}`: which files a command is given, how, and
// how a long list is split. What git answers is covered with real
// repositories in checks.test.ts, integrate.test.ts and try-commands.test.ts.
import { describe, expect, it } from "vitest";

import { changedArguments, expandChanged, maxCommandBytes, parseRawDiff } from "./changed-files.ts";

const file = (path: string, present = true) => ({ path, present });

describe("parseRawDiff", () => {
  it("reads each file, whatever its name, and marks a deleted file and a submodule as not there", () => {
    const sha = "a".repeat(40);
    const raw = [
      `:100644 100644 ${sha} ${sha} M`, "a b\n:c.ts", `:100644 000000 ${sha} ${sha} D`, "gone.ts", `:000000 160000 ${sha} ${sha} A`, "vendor/lib", `:000000 120000 ${sha} ${sha} A`, "link", "",
    ].join("\0");
    expect(parseRawDiff(raw)).toEqual([file("a b\n:c.ts"), file("gone.ts", false), file("vendor/lib", false), file("link")]);
    expect(parseRawDiff("")).toEqual([]);
  });
});

describe("changedArguments", () => {
  it("puts ./ in front, so a file name is never an option", () => {
    expect(changedArguments([file("--config=x"), file("src/a.ts")], "")).toEqual({ args: ["./--config=x", "./src/a.ts"], skipped: [] });
  });

  it("is relative to the command's folder; a deleted file and one outside it, a sibling with the same start too, are left out by their full path", () => {
    expect(changedArguments([file("web/src/a.ts"), file("web/old.ts", false), file("website/b.ts"), file("README.md")], "web"))
      .toEqual({ args: ["./src/a.ts"], skipped: ["web/old.ts", "website/b.ts", "README.md"] });
  });
});

describe("expandChanged", () => {
  const cmd = ["vitest", "related", "{changed}", "--run"];

  it("puts every file where {changed} stands, each an argument of its own", () => {
    expect(expandChanged(cmd, ["./a b.ts", "./c.ts"])).toEqual([["vitest", "related", "./a b.ts", "./c.ts", "--run"]]);
  });

  it("gives no command line for no files", () => {
    expect(expandChanged(cmd, [])).toEqual([]);
  });

  it("splits a long list so each command line fits, in order, with nothing dropped or repeated", () => {
    const files = Array.from({ length: 100 }, (_unused, index) => `./é${index}.ts`);
    const bytes = (line: string[]) => line.reduce((sum, arg) => sum + Buffer.byteLength(arg) + 1, 0);
    const lines = expandChanged(cmd, files, 120);
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(bytes(line)).toBeLessThanOrEqual(120);
      expect([line[0], line[1], line.at(-1)]).toEqual(["vitest", "related", "--run"]);
    }
    expect(lines.flatMap((line) => line.slice(2, -1))).toEqual(files);
  });

  it("still hands over a file too long for any line, in a line of its own", () => {
    expect(expandChanged(cmd, ["./a", `./${"b".repeat(50)}`, "./c"], 30).map((line) => line.length)).toEqual([4, 4, 4]);
  });

  it("stays under what one command line may hold on each system", () => {
    expect(maxCommandBytes("linux")).toBeLessThan(128 * 1024);
    expect(maxCommandBytes("win32")).toBeLessThan(8_191);
  });
});
