// The confined start as pure rules (confine.ts): the argument lists of both
// systems, what is refused, and the machine's answer. What the macOS profile
// really stops is sandbox.mac.test.ts; bwrap's arguments are only read here.
import { describe, expect, it } from "vitest";

import { bwrapArgs, confine, confineMachine, seatbeltProfile, within, type ConfineMachine, type ConfinePolicy } from "./confine.ts";

const policy: ConfinePolicy = {
  writable: ["/w/one", "/t/run/t"], keep: ["/w/one/.git"], readable: ["/home/o/.hattera/project"],
  hidden: [{ path: "/home/o/.hattera", is: "folder" }, { path: "/home/o/.netrc", is: "file" }, { path: "/home/o/.aws", is: "missing" }, { path: "/t", is: "folder" }],
  network: "local", closedPorts: [8799],
};
const start = { file: "/bin/zsh", args: ["-l", "-c", 'exec "$@"', "x", "a b; rm", "$HOME"] };
const MAC: ConfineMachine = { tool: "sandbox-exec", file: "/usr/bin/sandbox-exec" };
const LINUX: ConfineMachine = { tool: "bwrap", file: "/usr/bin/bwrap" };
/** Where each argument list is in the whole. */
const at = (args: readonly string[], ...part: string[]) => args.findIndex((_arg, index) => part.every((one, offset) => args[index + offset] === one));

describe("the confined start", () => {
  it("wraps the start as it is: its arguments stay separate words, after the tool's own", () => {
    for (const machine of [MAC, LINUX]) {
      const confined = confine(machine, start, policy, "/w/one/sub");
      if (!confined.ok) throw new Error(confined.reason);
      expect(confined.start.file).toBe(machine.tool === null ? "" : machine.file);
      expect(confined.start.args.slice(-start.args.length - 2)).toEqual(["--", start.file, ...start.args]);
    }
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
    expect(lines.indexOf('(deny file-write* (subpath "/w/one/.git"))')).toBeGreaterThan(lines.indexOf('(allow file-read* file-write* (subpath "/w/one"))'));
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
  it("has namespaces of its own, the network too, and ends with Hattera", () => {
    for (const flag of ["--die-with-parent", "--new-session", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-net"]) expect(args).toContain(flag);
    expect(args.join(" ")).toContain("--ro-bind / / --dev /dev --proc /proc");
  });
  it("covers what is hidden, then binds what is inside it, the outer places first", () => {
    const steps = [
      at(args, "--ro-bind", "/", "/"),
      at(args, "--tmpfs", "/t"),
      at(args, "--bind", "/w/one", "/w/one"),
      at(args, "--ro-bind", "/w/one/.git", "/w/one/.git"),
    ];
    expect(steps.every((step) => step >= 0)).toBe(true);
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
    expect(at(args, "--bind", "/t/run/t", "/t/run/t")).toBeGreaterThan(at(args, "--tmpfs", "/t"));
    expect(at(args, "--ro-bind", "/home/o/.hattera/project", "/home/o/.hattera/project")).toBeGreaterThan(at(args, "--tmpfs", "/home/o/.hattera"));
    expect(at(args, "--ro-bind", "/dev/null", "/home/o/.netrc")).toBeGreaterThan(0);
    // Nothing is there, and there is nothing to mount on.
    expect(args).not.toContain("/home/o/.aws");
  });
  it("empties the folders that hold other programs' sockets", () => {
    for (const folder of ["/run", "/tmp", "/var/tmp"]) expect(at(args, "--tmpfs", folder), folder).toBeGreaterThan(0);
  });
});

describe("what a machine has", () => {
  it("names the system's own tool, never one on a PATH, or says why there is none", () => {
    expect(confineMachine("darwin", () => true)).toEqual(MAC);
    expect(confineMachine("darwin", () => false)).toMatchObject({ tool: null });
    expect(confineMachine("linux", (path) => path === "/usr/bin/bwrap")).toEqual(LINUX);
    expect(confineMachine("linux", () => false)).toMatchObject({ tool: null, reason: expect.stringContaining("not installed") });
    expect(confineMachine("win32", () => true)).toMatchObject({ tool: null, reason: expect.stringContaining("Windows") });
  });
});
