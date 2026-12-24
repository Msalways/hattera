// The pure rules of `{changed}`: which files a command is given, how, and
// how a long list is split. What git answers is covered with real
// repositories in checks.test.ts, integrate.test.ts and try-commands.test.ts.
import { describe, expect, it } from "vitest";

import { argumentBytes, changedArguments, expandChanged, maxCommandBytes, parseRawDiff } from "./changed-files.ts";

const file = (path: string, absent: "deleted" | null = null) => ({ path, absent });

describe("parseRawDiff", () => {
  const sha = "a".repeat(40);
  const entry = (modes: string, status: string, name: string | Buffer) => Buffer.concat([Buffer.from(`:${modes} ${sha} ${sha} ${status}\0`), Buffer.from(name as string), Buffer.from("\0")]);

  it("reads each file, whatever its name, and marks a deleted file and a submodule as not there", () => {
    const raw = Buffer.concat([entry("100644 100644", "M", "a b\n:é.ts"), entry("100644 000000", "D", "gone.ts"), entry("000000 160000", "A", "vendor/lib"), entry("000000 120000", "A", "link")]);
    expect(parseRawDiff(raw)).toEqual([
      { path: "a b\n:é.ts", absent: null, link: false }, { path: "gone.ts", absent: "deleted", link: false }, { path: "vendor/lib", absent: "submodule", link: false }, { path: "link", absent: null, link: true },
    ]);
    expect(parseRawDiff(Buffer.alloc(0))).toEqual([]);
  });

  it("does not hand over a name that is not UTF-8, which would name another file", () => {
    const [bad, next] = parseRawDiff(Buffer.concat([entry("000000 100644", "A", Buffer.from([0x61, 0xff, 0x62])), entry("000000 100644", "A", "ok")]));
    expect(bad).toEqual({ path: "a\ufffdb", absent: "name", link: false });
    expect(next).toMatchObject({ path: "ok", absent: null });
  });
});

describe("changedArguments", () => {
  it("puts ./ in front, so a file name is never an option", () => {
    expect(changedArguments([file("--config=x"), file("src/a.ts")], "")).toEqual({ args: ["./--config=x", "./src/a.ts"], skipped: [] });
  });

  it("is relative to the command's folder; a deleted file and one outside it, a sibling with the same start too, are left out by their full path", () => {
    expect(changedArguments([file("web/src/a.ts"), file("web/old.ts", "deleted"), file("website/b.ts"), file("README.md")], "web"))
      .toEqual({ args: ["./src/a.ts"], skipped: [{ path: "web/old.ts", why: "deleted" }, { path: "website/b.ts", why: "outside" }, { path: "README.md", why: "outside" }] });
  });
});

describe("changedArguments with links", () => {
  it("hands over a link that leads to a file in the command's folder, and leaves out one that leads elsewhere or nowhere", () => {
    const link = (path: string, leadsTo: string | null) => ({ ...file(path), leadsTo });
    expect(changedArguments([link("web/in", "web/a.ts"), link("web/up", "server/a.ts"), link("web/out", null)], "web")).toEqual({ args: ["./in"], skipped: [{ path: "web/up", why: "link" }, { path: "web/out", why: "link" }] });
    expect(changedArguments([link("up", "server/a.ts"), link("out", null)], "")).toEqual({ args: ["./up"], skipped: [{ path: "out", why: "link" }] });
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

  it("counts what Windows adds to an argument, so the whole command line fits there too", () => {
    expect(argumentBytes("./a b.ts", "linux")).toBe(9);
    expect(argumentBytes("./a b.ts", "win32")).toBe(11);
    expect(argumentBytes('say "x\\y"', "win32")).toBe(15);
    // As libuv writes it, at its longest: every argument quoted.
    const written = (line: string[]) => line.map((arg) => `"${arg.replaceAll(/["\\]/g, "\\$&")}"`).join(" ").length;
    const files = Array.from({ length: 5_000 }, (_unused, index) => `./a ${index}`);
    const lines = expandChanged(["node", "-e", 'console.log("x")', "{changed}"], files, maxCommandBytes("win32"), "win32");
    expect(lines.flatMap((line) => line.slice(3))).toEqual(files);
    for (const line of lines) expect(written(line)).toBeLessThanOrEqual(maxCommandBytes("win32"));
  });

  it("stays under what one command line may hold on each system", () => {
    expect(maxCommandBytes("linux")).toBeLessThan(128 * 1024);
    expect(maxCommandBytes("win32")).toBeLessThan(8_191);
  });
});
