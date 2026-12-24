// The confined start as pure rules (confine.ts): the argument lists of both
// systems, what is refused, and the machine's answer. What the macOS profile
// really stops is sandbox.mac.test.ts; bwrap's arguments are only read here.
import { describe, expect, it } from "vitest";

import { START_WITHOUT_BOOTSTRAP } from "./mac-scripts.ts";
import { bwrapArgs, confine, confineMachine, seatbeltProfile, within, type ConfineMachine, type ConfinePolicy } from "./confine.ts";

const policy: ConfinePolicy = {
  writable: ["/w/one", "/t/run/t"], keep: ["/w/one/.git"], keepNames: { folder: "/w/one", names: [".git", "a.b"], except: "node_modules" }, packages: null, readable: ["/home/o/.hattera/project"],
  hidden: [{ path: "/home/o/.hattera", is: "folder" }, { path: "/home/o/.netrc", is: "file" }, { path: "/home/o/.aws", is: "missing" }, { path: "/t", is: "folder" }],
  network: "local", closedPorts: [8799],
};
const start = { file: "/bin/zsh", args: ["-l", "-c", 'exec "$@"', "x", "a b; rm", "$HOME"] };
const MAC: ConfineMachine = { tool: "sandbox-exec", file: "/usr/bin/sandbox-exec", starter: "/usr/bin/osascript" };
const LINUX: ConfineMachine = { tool: "bwrap", file: "/usr/bin/bwrap" };
/** Where each argument list is in the whole. */
const at = (args: readonly string[], ...part: string[]) => args.findIndex((_arg, index) => part.every((one, offset) => args[index + offset] === one));

describe("the confined start", () => {
  it("wraps the start as it is: its arguments stay separate words, after the tool's own", () => {
    for (const machine of [MAC, LINUX]) {
      const confined = confine(machine, start, policy, "/w/one/sub");
      if (!confined.ok) throw new Error(confined.reason);
      expect(confined.start.file).toBe(machine === MAC ? "/usr/bin/osascript" : "/usr/bin/bwrap");
      expect(confined.start.args.slice(-start.args.length - 2)).toEqual(["--", start.file, ...start.args]);
    }
  });

  it("starts on a Mac through one fixed script, the same whatever is run and wherever", () => {
    const script = (change: Partial<ConfinePolicy>, command = start, cwd = "/w/one") => {
      const confined = confine(MAC, command, { ...policy, ...change }, cwd);
      if (!confined.ok) throw new Error(confined.reason);
      expect(confined.start.args.slice(0, 3)).toEqual(["-l", "JavaScript", "-e"]);
      expect(confined.start.args.slice(4, 6)).toEqual(["/usr/bin/sandbox-exec", "-p"]);
      return confined.start.args[3];
    };
    expect(script({ writable: ["/w/other"], network: "open" }, { file: "/x", args: ["$(y)"] }, "/z")).toBe(script({}));
    expect(script({})).toBe(START_WITHOUT_BOOTSTRAP);
  });

  it("refuses what it cannot do: no tool, a path it cannot state, the whole disk, no folder, an open network beside a port to keep closed on Linux", () => {
    const why = (machine: ConfineMachine, change: Partial<ConfinePolicy>) => {
      const confined = confine(machine, start, { ...policy, ...change }, "/w/one");
      return confined.ok ? null : confined.reason;
    };
    expect(why({ tool: null, reason: "none here" }, {})).toBe("none here");
    for (const path of ["w", "/w/../etc", "/w/", "/w\n(allow default)", "/w\u0000"]) expect(why(MAC, { writable: [path] }), path).not.toBeNull();
    expect(why(MAC, { writable: [] })).toContain("no folder");
    expect(why(MAC, { writable: ["/"] })).toContain("whole disk");
    expect(why(MAC, { closedPorts: [0] })).toContain("port");
    expect(why(MAC, { network: "open" })).toBeNull();
    expect(why(LINUX, { network: "open" })).toContain("Hattera's own port");
  });

  it("knows a folder from one whose name only starts the same", () => {
    expect([within("/a/b", "/a"), within("/a", "/a"), within("/ab", "/a"), within("/a", "/")]).toEqual([true, true, false, true]);
    const windows = (path: string, folder: string) => within(path, folder, "win32");
    expect([windows("C:\\Users\\me\\.ssh", "C:\\Users\\me"), windows("c:\\users\\ME", "C:\\Users\\me"), windows("C:\\Users\\me", "C:\\"), windows("C:\\Users\\me\\..x", "C:\\Users\\me")]).toEqual([true, true, true, true]);
    expect([windows("C:\\Users\\me2", "C:\\Users\\me"), windows("C:\\Users", "C:\\Users\\me"), windows("D:\\x", "C:\\")]).toEqual([false, false, false]);
  });
});

describe("the macOS profile", () => {
  const lines = seatbeltProfile(policy).split("\n");
  it("starts from deny, and lets the deepest place decide what can be read", () => {
    expect(lines[0]).toBe("(version 2)");
    expect(lines).toContain("(deny default)");
    const order = ['(deny file-read* file-write* (subpath "/home/o/.hattera"))', '(allow file-read* (subpath "/home/o/.hattera/project"))'].map((line) => lines.indexOf(line));
    expect(order[0]).toBeGreaterThan(0);
    expect(order[1]).toBeGreaterThan(order[0]!);
    expect(lines.indexOf('(allow file-read* file-write* (subpath "/t/run/t"))')).toBeGreaterThan(lines.indexOf('(deny file-read* file-write* (subpath "/t"))'));
    expect(lines.indexOf('(deny file-write* (regex "^/w/one/\\\\.[gG][iI][tT](/|$)"))')).toBeGreaterThan(lines.indexOf('(allow file-read* file-write* (subpath "/w/one"))'));
  });
  it("keeps the names at every depth, but in installed packages that are not in one of them", () => {
    const deny = lines.findIndex((line) => line.startsWith('(deny file-write* (regex "^/w/one/(.*/)?'));
    expect(lines[deny]).toContain('(regex "^/w/one/(.*/)?[aA]\\\\.[bB](/|$)")');
    expect(lines[deny + 1]).toMatch(/^\(allow file-write\* \(require-all \(regex "\^\/w\/one\/\(\.\*\/\)\?node_modules\/"\) \(require-not /);
    expect(deny).toBeGreaterThan(lines.indexOf('(allow file-read* file-write* (subpath "/w/one"))'));
  });
  it("keeps a check from installed packages but for their caches, and folders around what is kept where they are", () => {
    const check = seatbeltProfile({ ...policy, keep: ["/w/one/a/b/.claude"], packages: { within: "/w/one", name: "node_modules", folders: ["/w/one/pkg/deps"], caches: [".vite"] } }).split("\n");
    const deny = check.findIndex((line) => line.startsWith("(deny file-write* (regex") && line.includes("[nN][oO][dD][eE]_"));
    expect(check[deny]).toContain("^/w/one/pkg/[dD][eE][pP][sS](/|$)");
    expect(check[deny + 1]).toMatch(/^\(allow file-write\* \(regex .*\.vite\(\/\|\$\)"\)\)$/);
    // Protected names come after, and count in packages too.
    expect(check[deny + 2]).toContain("[gG][iI][tT]");
    expect(check[deny + 3]).not.toContain("require-not");
    expect(check).toContain('(deny file-write-unlink (literal "/w/one/a") (literal "/w/one/a/b") (literal "/w/one/pkg"))');
  });
  it("closes the whole disk before anything in it is opened, and leaves the empty device usable", () => {
    const whole = seatbeltProfile({ ...policy, hidden: [{ path: "/", is: "folder", names: true }], readable: ["/usr"] }).split("\n");
    const order = ['(deny file-read* file-write* (subpath "/"))', '(allow file-read* (subpath "/usr"))', '(deny file-read* file-write* (subpath "/dev"))'].map((line) => whole.indexOf(line));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(whole.findIndex((line) => line.startsWith("(allow file-read* (literal \"/dev\")"))).toBeGreaterThan(order[2]!);
  });
  it("gives no port of another process, whatever this Mac gives", () => {
    expect(lines).toContain("(deny mach-priv-task-port mach-task* mach-priv-host-port)");
    expect(lines.filter((line) => line.startsWith("(allow mach"))).toEqual([]);
  });
  it("reaches no service, and of the devices no terminal but its own", () => {
    expect(lines.filter((line) => line.includes("mach-lookup"))).toEqual([]);
    expect(lines).toContain('(deny file-read* file-write* (subpath "/dev"))');
    expect(lines.filter((line) => line.includes("ttys"))).toEqual([expect.stringContaining('(extension "com.apple.sandbox.pty")')]);
  });
  it("closes Hattera's ports last, on every host, also with an open network", () => {
    for (const network of ["local", "open"] as const) {
      const rules = seatbeltProfile({ ...policy, network }).split("\n");
      expect(rules.slice(-2)).toEqual(['(deny network-outbound (remote ip "*:8799"))', '(deny network-bind (local ip "*:8799"))']);
      expect(rules.includes("(allow network-outbound (remote ip))")).toBe(network === "open");
    }
  });
  it("quotes a name that has the profile's own signs in it", () => {
    expect(seatbeltProfile({ ...policy, writable: ['/w/a") (allow default) ("\\'] })).toContain('(subpath "/w/a\\") (allow default) (\\"\\\\")');
  });
});

describe("bwrap's arguments (Linux; read here, not run)", () => {
  const args = bwrapArgs(policy);
  it("has namespaces of its own, the network too, lets none be made in it, and ends with Hattera", () => {
    for (const flag of ["--die-with-parent", "--new-session", "--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-ipc", "--unshare-net", "--unshare-cgroup"]) expect(args).toContain(flag);
  });
  it("shows the system's folders and the run's own, never the whole disk: no socket or secret elsewhere is there, made before or during the run", () => {
    expect(at(args, "--ro-bind", "/", "/")).toBe(-1);
    const shown = args.flatMap((arg, index) => (["--ro-bind", "--ro-bind-try", "--bind"].includes(arg) ? [args[index + 2]!] : []));
    expect(shown.filter((path) => ["/home", "/var", "/run", "/mnt", "/root", "/srv"].some((folder) => within(path, folder)))).toEqual(["/home/o/.hattera/project"]);
    for (const folder of ["/run", "/tmp", "/var/tmp"]) expect(at(args, "--tmpfs", folder), folder).toBeGreaterThan(0);
    // Not shown, so there is nothing to cover.
    expect(args).not.toContain("/home/o/.netrc");
    expect(args).not.toContain("/home/o/.aws");
  });
  it("binds installed packages read only, and their caches in them", () => {
    const inside = bwrapArgs({ ...policy, packages: { within: "/w/one", name: "node_modules", folders: ["/w/one/node_modules"], caches: [".vite"] } });
    const steps = [at(inside, "--bind", "/w/one", "/w/one"), at(inside, "--ro-bind-try", "/w/one/node_modules", "/w/one/node_modules"), at(inside, "--bind-try", "/w/one/node_modules/.vite", "/w/one/node_modules/.vite")];
    expect(steps.every((step) => step >= 0)).toBe(true);
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
  });
  it("covers a secret place in a folder that is shown, and binds the work copy before what is kept in it", () => {
    const steps = [at(args, "--tmpfs", "/tmp"), at(args, "--bind", "/w/one", "/w/one"), at(args, "--ro-bind-try", "/w/one/.git", "/w/one/.git")];
    expect(steps.every((step) => step >= 0)).toBe(true);
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
    const inside = bwrapArgs({ ...policy, readable: ["/home/o/tool"], hidden: [{ path: "/home/o/tool/key", is: "file" }, { path: "/home/o/tool/keys", is: "folder" }] });
    expect(at(inside, "--ro-bind", "/dev/null", "/home/o/tool/key")).toBeGreaterThan(at(inside, "--ro-bind-try", "/home/o/tool", "/home/o/tool"));
    expect(at(inside, "--tmpfs", "/home/o/tool/keys")).toBeGreaterThan(at(inside, "--ro-bind-try", "/home/o/tool", "/home/o/tool"));
  });
});

describe("what a machine has", () => {
  it("names the system's own tool, never one on a PATH, or says why there is none", () => {
    expect(confineMachine("darwin", () => true)).toEqual(MAC);
    expect(confineMachine("darwin", () => false)).toMatchObject({ tool: null });
    expect(confineMachine("darwin", (path) => path !== "/usr/bin/osascript")).toEqual({ tool: null, reason: "this Mac has no /usr/bin/osascript" });
    expect(confineMachine("linux", (path) => path === "/usr/bin/bwrap")).toEqual(LINUX);
    expect(confineMachine("linux", () => false)).toMatchObject({ tool: null, reason: expect.stringContaining("not installed") });
    expect(confineMachine("win32", () => true)).toMatchObject({ tool: null, reason: expect.stringContaining("Windows") });
  });
});
