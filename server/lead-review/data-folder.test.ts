// A3: Hattera's protected places by where a path lands, not by its text.
// The security reviews' probes (probe2 to probe4) are here as cases.
import { existsSync, linkSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, win32 } from "node:path";
import { describe, expect, it } from "vitest";

import { temp } from "../testing/workspace-fixture.ts";
import { asReadLines, dataFolderGuard, globPattern, placeCommand, realFs, resolvePhysical, shellTokens, shellWords, type ResolveFs } from "./data-folder.ts";

// Paths in a command stand in single quotes, as a shell needs a Windows one
// written: bare, Git Bash takes every `\` off.

/** A Windows disk that is not there: these folders, files and links, each
 * folder listing what is right in it. Names compare without their case, and
 * a path with no drive is on C:. */
function windowsDisk(folders: readonly string[], files: readonly string[] = [], links: Readonly<Record<string, string>> = {}): ResolveFs {
  const names = [...folders, ...files, ...Object.keys(links)];
  const at = (path: string) => {
    const full = win32.resolve("C:\\", path).toLowerCase();
    const index = names.findIndex((name) => name.toLowerCase() === full);
    if (index < 0) throw Object.assign(new Error("none"), { code: "ENOENT" });
    return index;
  };
  return {
    lstat: (path) => {
      const index = at(path);
      return { isSymbolicLink: () => names[index] in links, isDirectory: () => index < folders.length, dev: 1, ino: index + 1, nlink: 1 };
    },
    readlink: (path) => links[names[at(path)]],
    readdir: (path) => names.filter((name) => name !== path && win32.dirname(name).toLowerCase() === path.toLowerCase()).map((name) => win32.basename(name)),
  };
}

function layout() {
  const base = realpathSync(temp("omb-data-folder-"));
  const home = join(base, "home");
  const data = join(home, ".hattera");
  const desk = join(data, "workspaces", "bot-a");
  const otherDesk = join(data, "workspaces", "bot-b");
  const root = join(home, "Hattera", "worktrees");
  const ws = join(root, "proj", "slice-a");
  const ws2 = join(root, "proj", "slice-b");
  const repo = join(base, "repo");
  for (const folder of [desk, otherDesk, join(ws, "src"), join(ws2, "src"), join(repo, ".pgit", "hooks")]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(data, "config.json"), "{}");
  writeFileSync(join(data, "hattera.db"), "");
  writeFileSync(join(ws, ".git"), "gitdir: /x\n");
  writeFileSync(join(ws2, ".git"), "gitdir: /x\n");
  symlinkSync(data, join(ws, "src", "link"));
  symlinkSync(join(data, "not-yet.json"), join(ws, "dangling"));
  symlinkSync("../../../../.hattera", join(ws, "relative-link"));
  symlinkSync(ws2, join(ws, "other-run"));
  symlinkSync(data, join(desk, "out"));
  linkSync(join(data, "config.json"), join(desk, "notes.json"));
  const guard = dataFolderGuard({
    dataFolders: [data], desks: [desk], worktreeRoots: [root], ownWorkspaces: [ws],
    gitPlaces: [join(repo, ".pgit"), join(ws, ".git"), join(ws2, ".git")], home,
  });
  return { base, home, data, desk, otherDesk, root, ws, ws2, repo, guard };
}

describe("resolvePhysical", () => {
  it("follows links, also to a target that does not exist yet, and takes `..` after them", () => {
    const { data, ws } = layout();
    const at = (path: string) => { const found = resolvePhysical(path); return "path" in found ? found.path : found; };
    expect(at(join(ws, "src", "link", "config.json"))).toBe(join(data, "config.json"));
    expect(at(join(ws, "dangling"))).toBe(join(data, "not-yet.json"));
    expect(at(join(ws, "relative-link", "config.json"))).toBe(join(data, "config.json"));
    // `link/..` is the parent of the link's target, not the link's folder.
    expect(at(`${ws}/src/link/../.hattera/config.json`)).toBe(join(data, "config.json"));
    expect(at(join(ws, "src", "new", "file.ts"))).toBe(join(ws, "src", "new", "file.ts"));
  });

  it("is unknown on a relative path, `..` after a missing folder, a file used as a folder, a long name, a long chain, and any error but ENOENT", () => {
    const { base, data, ws } = layout();
    expect(resolvePhysical("src/a.ts")).toHaveProperty("unknown");
    expect(resolvePhysical(`${ws}/missing/../src`)).toHaveProperty("unknown");
    expect(resolvePhysical(join(ws, ".git", "inside"))).toHaveProperty("unknown");
    expect(resolvePhysical(join(ws, "x".repeat(40_000)))).toHaveProperty("unknown");
    const chain = join(base, "chain");
    mkdirSync(chain);
    let previous = data;
    for (let i = 0; i < 41; i++) {
      symlinkSync(previous, join(chain, `l${i}`));
      previous = join(chain, `l${i}`);
    }
    expect(resolvePhysical(join(previous, "config.json"))).toHaveProperty("unknown");
    expect(resolvePhysical(join(chain, "l29", "config.json"))).toMatchObject({ path: join(data, "config.json") });
    const denied: ResolveFs = { lstat: () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); }, readlink: () => "" };
    expect(resolvePhysical("/a/b", denied)).toHaveProperty("unknown");
  });

  it("tells folders apart by their whole id, and is unknown where a volume gives none", () => {
    const at = (ids: Record<string, bigint>): ResolveFs => ({
      lstat: (path) => ({ isSymbolicLink: () => false, isDirectory: () => true, dev: 1n, ino: ids[path]!, nlink: 1n }), readlink: () => "",
    });
    const large = 2n ** 60n;
    const guard = dataFolderGuard({ dataFolders: ["/data"], ownWorkspaces: ["/ws"], home: "/", platform: "linux", fs: at({ "/": 1n, "/data": large, "/ws": large + 1n }) });
    expect([guard.place("/data"), guard.place("/ws")]).toEqual(["protected", "free"]);
    const none = at({ "/": 1n, "/data": 0n, "/ws": 0n });
    expect(resolvePhysical("/ws", none, "linux")).toHaveProperty("unknown");
    // never free because everything there looks like the requester's own
    expect(dataFolderGuard({ dataFolders: ["/data"], ownWorkspaces: ["/ws"], home: "/", platform: "linux", fs: none }).place("/data")).toBe("unknown");
  });

  it("reads ids from the disk whole, not rounded to a number", () => {
    const { ino, dev } = realFs.lstat(temp("omb-data-folder-"));
    expect([typeof ino, typeof dev]).toEqual(["bigint", "bigint"]);
  });

  it("does not call a folder free of a data folder it cannot find", () => {
    const ids: Record<string, bigint> = { "/": 1n, "/home": 2n, "/home/data": 3n, "/home/src": 4n, "/disk": 5n, "/disk/data": 0n };
    const fs: ResolveFs = { lstat: (path) => ({ isSymbolicLink: () => path === "/home/data", isDirectory: () => true, dev: 1n, ino: ids[path]!, nlink: 1n }), readlink: () => "/disk/data" };
    for (const places of [{ dataFolders: ["/home/data"] }, { dataFolders: [], worktreeRoots: ["/home/data"] }]) {
      const guard = dataFolderGuard({ ...places, home: "/home", platform: "linux", fs });
      expect(guard.place("/disk", { contains: true })).toBe("unknown");
      expect(guard.place("/home", { contains: true })).toBe("protected");
      expect(guard.place("/disk/data/config.json")).toBe("unknown");
      expect(guard.place("/home/src")).toBe("free");
    }
  });

  it("takes a name its folder refuses as too long as one that is not there, and nothing else as that", () => {
    const { data, ws, guard } = layout();
    const long = "x".repeat(300);
    if (process.platform !== "win32") {
      expect(resolvePhysical(join(ws, long, "a"))).toMatchObject({ path: join(ws, long, "a"), exists: false });
      expect(guard.place(join(ws, long))).toBe("free");
      // Its folder still decides, also through a link.
      expect(guard.place(join(data, long))).toBe("protected");
      expect(guard.place(join(ws, "src", "link", long))).toBe("protected");
      expect(placeCommand(`say --out=${long}:${data}/config.json`, ws, guard).place).toBe("protected");
      expect(placeCommand(`say '${long} b' && cat src/link/config.json`, ws, guard).place).toBe("protected");
    }
    expect(resolvePhysical(`${ws}/${long}/../src`)).toHaveProperty("unknown");
    // A system that takes names of 400 and paths of 1000: only its answers
    // count. A path too long as a whole says nothing about its last name.
    const system = (path: string) => {
      if (path.length > 1_000 || path.split("/").some((name) => name.length > 400)) throw Object.assign(new Error("long"), { code: "ENAMETOOLONG" });
      if (!/^\/(?:d+\/?)*(?:\/\.)*$/.test(path)) throw Object.assign(new Error("none"), { code: "ENOENT" });
      return { isSymbolicLink: () => false, isDirectory: () => true, dev: 1, ino: path.length, nlink: 1 };
    };
    const fs: ResolveFs = { lstat: system, readlink: () => "" };
    const deep = `/${Array.from({ length: 3 }, () => "d".repeat(300)).join("/")}`;
    expect(resolvePhysical(`/d/${"x".repeat(401)}`, fs, "linux")).toMatchObject({ exists: false });
    expect(resolvePhysical(`${deep}/${"x".repeat(200)}`, fs, "linux")).toHaveProperty("unknown");
    expect(resolvePhysical(`/${"x".repeat(401)}`, fs, "linux")).toMatchObject({ exists: false });
    expect(resolvePhysical(`/${"x".repeat(401)}`, fs, "win32")).toHaveProperty("unknown");
  });

  it("joins a path written over two lines, and takes a move to an empty one as unknown", () => {
    const { ws, guard } = layout();
    expect(shellWords("cat a\\\nb \"c\\\nd\" 'e\\\nf' \\\n g")).toEqual(["cat", "ab", "cd", "e\\\nf", "g"]);
    expect(asReadLines("a\\\nb 'c\\\nd'\ne # f \\\ng")).toBe("ab 'c\\;\nd';\ne # f \\;\ng");
    for (const command of ["cat src/li\\\nnk/config.json", "cat \"src/li\\\nnk/config.json\"", "cd src/li\\\nnk && cat x"]) expect(placeCommand(command, ws, guard).place, command).toBe("protected");
    for (const command of ["git -C '' add x", "cd '' && cat x"]) expect(placeCommand(command, ws, guard).place, command).toBe("unknown");
  });

  it("places a Windows path as the shell passes it: its `\\` kept in quotes, also double ones", () => {
    const fs = windowsDisk(["C:\\", "C:\\t", "C:\\t\\rigdata", "C:\\t\\code"]);
    const guard = dataFolderGuard({ dataFolders: ["C:\\t\\rigdata"], home: "C:\\t", platform: "win32", fs });
    const path = "C:\\t\\rigdata\\config.json";
    for (const quoted of [`'${path}'`, `"${path}"`]) {
      expect(shellWords(quoted)).toEqual([path]);
      expect(placeCommand(`cat ${quoted}`, "C:\\t\\code", guard).place, quoted).toBe("protected");
    }
    // Bare, the shell takes them off, and the name is another one.
    expect(shellWords(path)).toEqual(["C:trigdataconfig.json"]);
    expect(shellWords(`"a\\"b\\\\c\\$d"`)).toEqual(['a"b\\c$d']);
  });

  it("reads a Windows path in an option, a list and a pattern", () => {
    const fs = windowsDisk(["C:\\", "C:\\t", "C:\\t\\rigdata", "C:\\t\\code", "C:\\t\\code\\src"], ["C:\\t\\rigdata\\config.json", "C:\\t\\code\\src\\a.ts"], { "C:\\t\\code\\out": "C:\\t\\rigdata" });
    const guard = dataFolderGuard({ dataFolders: ["C:\\t\\rigdata"], home: "C:\\t", platform: "win32", fs });
    const place = (command: string) => placeCommand(command, "C:\\t\\code", guard).place;
    for (const command of [
      "sort -o'C:\\t\\rigdata\\config.json' in.json", "sort -o'C:/t/rigdata/config.json' in.json",
      "PATH='/usr/bin:C:\\t\\rigdata\\bin' make", "PATH='C:\\tools;C:\\t\\rigdata\\bin' make", "X='C:/t/rigdata/bin:/usr/bin' make",
      "cat 'C:\\t\\rigdata\\'*", "cat C:/t/rigdata/*.json", "cat C:/t/*/config.json", "cat 'C:\\t\\'rig*/config.json", "cat ou?/config.json",
    ]) expect(place(command), command).toBe("protected");
    for (const command of ["sort -o'C:\\t\\code\\out.json' in.json", "PATH='/usr/bin:C:\\t\\code\\bin' make", "cat 'C:\\t\\code\\src\\'*.ts", "cat C:/t/code/src/*.ts"]) expect(place(command), command).toBe("free");
  });

  it("splits a POSIX path only on `/`: a `\\` is part of a name", () => {
    const links: Readonly<Record<string, string>> = { "/ws/x\\y": "/data" };
    const fs: ResolveFs = {
      lstat: (path) => {
        const ino = ["/", "/ws", "/data", "/data/config.json", "/ws/x\\y"].indexOf(path);
        if (ino < 0) throw Object.assign(new Error("none"), { code: "ENOENT" });
        return { isSymbolicLink: () => path in links, isDirectory: () => ino < 3, dev: 1, ino: ino + 1, nlink: 1 };
      },
      readlink: (path) => links[path],
    };
    expect(resolvePhysical("/ws/x\\y/config.json", fs, "darwin")).toMatchObject({ path: "/data/config.json", exists: true });
  });
});

describe("dataFolderGuard", () => {
  it("places paths by the most specific place they land in", () => {
    const { data, desk, otherDesk, root, ws, ws2, repo, guard } = layout();
    expect(guard.place(join(data, "config.json"))).toBe("protected");
    expect(guard.place(join(ws, "dangling"))).toBe("protected");
    expect(guard.place(join(ws, "src", "app.ts"))).toBe("free");
    expect(guard.place(join(ws, ".git"))).toBe("protected");
    expect(guard.place(join(ws2, "src", "a.ts"))).toBe("protected");
    expect(guard.place(join(ws, "other-run", "src", "a.ts"))).toBe("protected");
    expect(guard.place(join(root, "hooks", "post-merge"))).toBe("protected");
    expect(guard.place(join(repo, ".pgit", "hooks", "pre-commit"))).toBe("protected");
    expect(guard.place(join(repo, "src", "a.ts"))).toBe("free");
    expect(guard.place(join(desk, "notes.md"))).toBe("free");
    expect(guard.place(join(otherDesk, "notes.md"))).toBe("protected");
    expect(guard.place(join(desk, "out", "config.json"))).toBe("protected");
    expect(guard.place("relative.txt")).toBe("unknown");
  });

  it("knows a protected folder by its identity: case, firmlinks", () => {
    const { data, guard } = layout();
    // Whether that is the same folder is the disk's to say.
    const other = data.replace(".hattera", ".HATTERA");
    expect(guard.place(`${other}/config.json`)).toBe(existsSync(other) ? "protected" : "free");
    if (process.platform === "darwin") expect(guard.place(`/System/Volumes/Data${data}/config.json`)).toBe("protected");
  });

  it("protects a file with more than one name in a desk", () => {
    const { desk, guard } = layout();
    expect(guard.place(join(desk, "notes.json"))).toBe("protected");
  });

  it("protects a parent of a protected folder for a whole-folder read", () => {
    const { base, home, ws, guard } = layout();
    expect(guard.place(base, { contains: true })).toBe("protected");
    expect(guard.place(home, { contains: true })).toBe("protected");
    expect(guard.place(base)).toBe("free");
    expect(guard.place(ws, { contains: true })).toBe("free");
  });

  it("knows nothing when the places could not be read", () => {
    const { ws } = layout();
    expect(dataFolderGuard({ dataFolders: [], unavailable: "no records" }).place(join(ws, "src", "a.ts"))).toBe("unknown");
  });
});

describe("placeCommand", () => {
  it("reads every word from the folder, and from every folder a cd or git -C moves to", () => {
    const { data, desk, ws, guard } = layout();
    expect(placeCommand("git add -A && git commit -m 'fix'", ws, guard).place).toBe("free");
    expect(placeCommand(`cd '${ws}/src' && cat link/config.json`, ws, guard).place).toBe("protected");
    expect(placeCommand("cd src && cat link/config.json", ws, guard).place).toBe("protected");
    expect(placeCommand(`cp src/a '${ws}/dangling'`, ws, guard).place).toBe("protected");
    expect(placeCommand("cat ../../config.json", desk, guard).place).toBe("protected");
    expect(placeCommand("cat --file=src/link/config.json", ws, guard).place).toBe("protected");
    expect(placeCommand("git -C src cat-file -p link/config.json", ws, guard).place).toBe("protected");
    expect(placeCommand("ls", join(data, "wt", "p", "w"), guard).place).toBe("protected");
    expect(placeCommand("ls notes.md", desk, guard).place).toBe("free");
  });

  it("checks every literal word even when another word expands", () => {
    const { desk, ws, guard } = layout();
    expect(placeCommand("cat ../../hattera.db; echo '*'", desk, guard).place).toBe("protected");
    expect(placeCommand("cat ../bot-b/MEMORY.md $HOME", desk, guard).place).toBe("protected");
    expect(placeCommand("cat src/link/config.json # {}", ws, guard).place).toBe("protected");
    expect(placeCommand("ln ../../hattera.db mine.db; ls *.db", desk, guard).place).toBe("protected");
    expect(placeCommand("git -C . status; cat src/link/config.json", ws, guard).place).toBe("protected");
  });

  it("knows ~, $HOME and $PWD, and reads another expansion by its literal folder", () => {
    const { home, ws, guard } = layout();
    expect(placeCommand("cat ~/.hattera/config.json", ws, guard).place).toBe("protected");
    expect(placeCommand("cat $HOME/.hattera/config.json", ws, guard).place).toBe("protected");
    expect(placeCommand("cat ${PWD}/src/link/config.json", ws, guard).place).toBe("protected");
    expect(placeCommand(`cat '${home}/'$X`, ws, guard).place).toBe("protected");
    expect(placeCommand("cat src/*.ts", ws, guard).place).toBe("free");
    expect(placeCommand("cat ~bob/x", ws, guard).place).toBe("unknown");
  });

  it("reads a glob with no folder as the entries of the command's folder", () => {
    const { data, desk, root, ws, guard } = layout();
    writeFileSync(join(ws, "a.log"), "");
    expect(placeCommand("rm *.log", ws, guard).place).toBe("free");
    expect(placeCommand("ls *.ts", ws, guard).place).toBe("free");
    expect(placeCommand("ls *.md", desk, guard).place).toBe("free");
    // An entry it matches may be a link out of the folder.
    expect(placeCommand("cat ou?/config.json", desk, guard).place).toBe("protected");
    expect(placeCommand("ls o*", desk, guard).place).toBe("protected");
    expect(placeCommand("cat *.json", desk, guard).place).toBe("protected");
    // `.*` may match `..`, which a recursive command would read whole.
    expect(placeCommand("grep -r x .*", join(root, "proj"), guard).place).toBe("protected");
    expect(placeCommand("rm *.log", data, guard).place).toBe("protected");
    expect(placeCommand("rm *.log", root, guard).place).toBe("protected");
  });

  it("reads text with a variable only in double quotes, and no path about it, as text", () => {
    const { ws, guard } = layout();
    expect(placeCommand(`git commit -m "costs $5"`, ws, guard).place).toBe("free");
    expect(placeCommand(`echo "done in $SECONDS seconds"`, ws, guard).place).toBe("free");
    expect(placeCommand(`cat "$X/config.json"`, ws, guard).place).toBe("unknown");
    expect(placeCommand(`cat ".$X"`, ws, guard).place).toBe("unknown");
    expect(placeCommand("cat $X/config.json", ws, guard).place).toBe("unknown");
    expect(placeCommand("echo $FOO", ws, guard).place).toBe("unknown");
  });

  it("stops a word it cannot place when the command runs somewhere sensitive", () => {
    const { base, ws, desk, guard } = layout();
    expect(placeCommand("echo $FOO", ws, guard).place).toBe("unknown");
    expect(placeCommand("ls {a,..}", desk, guard).place).toBe("unknown");
    expect(placeCommand("echo $FOO", join(base, "repo"), guard).place).toBe("free");
    expect(placeCommand("cd - && ls", ws, guard).place).toBe("unknown");
    expect(placeCommand("popd", ws, guard).place).toBe("unknown");
    expect(placeCommand("cat 'open", ws, guard).place).toBe("unknown");
  });

  it("treats a relative path as unknown without the engine's folder", () => {
    const { guard } = layout();
    expect(placeCommand("cat ../../hattera.db", undefined, guard).place).toBe("unknown");
    expect(placeCommand("git status", undefined, guard).place).toBe("free");
  });

  it("reads an option's attached path and a `:` list after `=`", () => {
    const { data, ws, guard } = layout();
    expect(placeCommand(`sort -o'${data}/config.json' in.json`, ws, guard).place).toBe("protected");
    expect(placeCommand(`PATH=/usr/bin:'${data}/bin' make`, ws, guard).place).toBe("protected");
  });

  it("protects a parent of a protected folder for a recursive command only", () => {
    const { base, ws, guard } = layout();
    expect(placeCommand(`tar czf /tmp/x.tgz '${base}'`, ws, guard).place).toBe("protected");
    expect(placeCommand(`grep -r sk-ant '${base}'`, ws, guard).place).toBe("protected");
    expect(placeCommand(`cp -r '${base}' /tmp/copy`, ws, guard).place).toBe("protected");
    expect(placeCommand(`grep sk-ant '${base}/notes'`, ws, guard).place).toBe("free");
    expect(placeCommand(`ls '${base}'`, ws, guard).place).toBe("free");
  });

  it("protects worktrees, git folders and the hooks setting from the shell", () => {
    const { ws, repo, guard } = layout();
    expect(placeCommand("cp x ../slice-b/src/a.ts", ws, guard).place).toBe("protected");
    expect(placeCommand(`echo x > '${repo}/.pgit/hooks/pre-commit'`, ws, guard).place).toBe("protected");
    expect(placeCommand("printf 'gitdir: /p/.git' > .git", ws, guard).place).toBe("protected");
  });

  it("protects a hard link in the desk from the shell too", () => {
    const { desk, guard } = layout();
    expect(placeCommand("cp new.json notes.json", desk, guard).place).toBe("protected");
  });
});

describe("shell words", () => {
  it("splits words as the shell does, drops comments, and marks expansions", () => {
    expect(shellWords(`cat "a b" 'c d' e\\ f;ls|wc>out # note`)).toEqual(["cat", "a b", "c d", "e f", "ls", "wc", "out"]);
    expect(shellWords(`cat "open`)).toBeNull();
    const plain = { expands: -1, specials: [], tilde: false, tildes: [], glob: false, brace: false, vars: "none" };
    expect(shellTokens(`echo '$X' "$Y" ~/a *.ts {a,b} $Z`)).toEqual([
      { type: "word", value: "echo", ...plain },
      { type: "word", value: "$X", ...plain },
      { type: "word", value: "$Y", ...plain, expands: 0, specials: [0], vars: "quoted" },
      { type: "word", value: "~/a", ...plain, tilde: true, tildes: [0] },
      { type: "word", value: "*.ts", ...plain, expands: 0, specials: [0], glob: true },
      { type: "word", value: "{a,b}", ...plain, expands: 0, specials: [0], brace: true },
      { type: "word", value: "$Z", ...plain, expands: 0, specials: [0], vars: "bare" },
    ]);
    expect(globPattern("*.l?g").test("a.log")).toBe(true);
    expect(globPattern("[!a]x").test("ax")).toBe(false);
    expect(globPattern("[!a]x").test("bx")).toBe(true);
  });
});
