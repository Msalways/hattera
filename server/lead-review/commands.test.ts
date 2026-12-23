// A line read as the commands it runs (commands.ts).
import { describe, expect, it } from "vitest";

import { readCommands } from "./commands.ts";

const programs = (line: string) => {
  const { commands, unclear } = readCommands(line);
  return unclear === null ? commands.map(({ program, args }) => [program, ...args].join(" ")) : `unclear: ${unclear}`;
};

describe("readCommands", () => {
  it("finds the program behind keywords, assignments, quotes, folders and wrappers", () => {
    for (const line of ["rm x", "if true; then rm x; fi", "while true; do rm x; done", "for f in a; do rm x; done", "case x in a|b) rm x;; esac", "! rm x", "time -p rm x", "{ rm x; }", "(rm x)", "f() { rm x; }", "function f { rm x; }",
      "A=b C=d rm x", "'rm' x", "r''m x", "\\rm x", "r\\\nm x", "/bin/rm x", "\"$HOME/bin/rm\" x", "command rm x", "command -p -- rm x", "env -i -u C A=b rm x", "/usr/bin/env rm x", "nohup nice -n 5 rm x", "timeout -k 5 30 rm x",
      "stdbuf -oL rm x", "find . -exec rm x \\;", "find . -name a -execdir env rm x +", "ls 2>&1 | rm x", ">f rm x", "2>f rm x", "ls &>f; rm x", "A=(b c); rm x", "ls # it's\nrm x", "npx -y rm x", "repeat 2 rm x", "env ' A=b' 1=2 rm x", "- rm x", "ls; rm x\\"]) {
      expect(programs(line), line).toContain("rm x");
    }
  });

  it("lists nothing that is only a word", () => {
    expect(programs("echo rm x")).toEqual(["echo rm x"]);
    expect(programs("for f in rm x; do ls; done")).toEqual(["ls"]);
    expect(programs("case rm in rm) ls;; esac")).toEqual(["ls"]);
    expect(programs("command -v rm")).toEqual(["command -v rm"]);
    expect(programs("A=(rm x)")).toEqual([]);
    expect(programs("ls > rm")).toEqual(["ls"]);
    expect(programs("ls # rm x")).toEqual(["ls"]);
  });

  it("reads `&>` both ways, as shells differ on it", () => {
    expect(programs("git &>f push")).toContain("git push");
    expect(programs("ls &>f rm x")).toContain("rm x");
  });

  it("says when it cannot tell", () => {
    for (const line of ["$X y", "\"$X\" y", "$X/rm y", "r* x", "{rm,x}", "'' x", "echo 'a", "env --unknown rm x", "timeout --what 5 rm x", "A=(b\nrm x", "A=(b) rm x", "{ rm}", "$'rm' x"]) expect(programs(line), line).toMatch(/^unclear/);
  });
});
