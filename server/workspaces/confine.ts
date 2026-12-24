// How a command is started so that the operating system confines it (the
// sandbox plan's 3.3). Pure: given the program and its arguments, the
// folders and the network it may have, and what this machine has, it returns
// the program and arguments to start instead, or says why this machine
// cannot confine it. There is no third answer, so nothing that asks for a
// confined start can end up with an open one. Never a shell string: the start
// it is given is wrapped as it is.
//
// The policy, on both systems:
// - writing: the `writable` folders only, without what `keep` names in them,
//   and none of those folders may itself be moved away;
// - reading: the system's own folders, and of the `hidden` places (the home
//   folder, temp folders, other disks) nothing but what is `readable` or
//   writable in them: of the places a path is in, the deepest one decides;
// - network `local`: ports of this machine only, and never a closed port
//   (Hattera's own). `open`: any host, still never a closed port;
// - no other program is reached: not started through the system, not sent an
//   event or a signal, not spoken to over a socket outside the folders.
//
// macOS: `sandbox-exec` with a profile that starts from "deny everything",
// so what a newer macOS adds is refused until it is allowed here. Each
// allowance below says what needs it. The command is started without the port
// every process has to launchd (mac-scripts.ts), which no profile can close:
// so no service of the system is reached at all.
// Linux: `bwrap` with namespaces of its own. The command gets a loopback of
// its own, so neither Hattera's port nor any other local service is there. A
// namespace cannot leave out one port of a shared network, so an open network
// is refused there.
import { posix, win32 } from "node:path";

import { START_WITHOUT_BOOTSTRAP } from "./mac-scripts.ts";

export type ConfineTool = "sandbox-exec" | "bwrap";
export type ConfineNetwork = "local" | "open";

/** What this machine has: the tool's own path, or why there is none. */
export type ConfineMachine = { tool: "sandbox-exec"; file: string; starter: string } | { tool: "bwrap"; file: string } | { tool: null; reason: string };

export interface HiddenPlace {
  path: string;
  /** `bwrap` covers what is there, so it has to know what that is. */
  is: "folder" | "file" | "missing";
  /** Whether a path in it is there, and how large, may be asked by its exact
   * name (macOS): a tool that looks for its settings then hears "not there"
   * instead of an error. Nothing can be listed or read. */
  names?: true;
}

export interface ConfinePolicy {
  /** Real paths (links followed), as are all others here. */
  writable: readonly string[];
  /** Inside a writable folder, and not writable: there or not, whatever the
   * case of its name. */
  keep: readonly string[];
  /** Names not writable at any depth of a writable folder, in any case, but
   * in a folder called `except` that is not itself in one of them. On Linux
   * `keep` has to name those that are there (a mount needs something to
   * cover); macOS takes the pattern. */
  keepNames: { folder: string; names: readonly string[]; except: string } | null;
  /** Installed packages, not writable: `folders`, and in `within` every one
   * called `name`; but for what is called one of `caches` at the top of one.
   * Null for a run that installs them. */
  packages: { within: string; name: string; folders: readonly string[]; caches: readonly string[] } | null;
  hidden: readonly HiddenPlace[];
  /** Readable also when inside a hidden place. */
  readable: readonly string[];
  network: ConfineNetwork;
  /** Never reached, on any host, and never listened on. */
  closedPorts: readonly number[];
}

export interface CommandStart {
  file: string;
  args: string[];
}

export type Confined = { ok: true; start: CommandStart } | { ok: false; reason: string };

/** `path` is `folder` or below it. On Windows by its own rules: `\` parts
 * names too, and their case does not count. */
export function within(path: string, folder: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);
  const below = win32.relative(folder, path);
  return below !== ".." && !below.startsWith("..\\") && !win32.isAbsolute(below);
}

/** Why the policy cannot be applied as written, or null. */
function policyProblem(policy: ConfinePolicy): string | null {
  const paths = [...policy.writable, ...(policy.keepNames ? [policy.keepNames.folder] : []), ...(policy.packages ? [policy.packages.within, ...policy.packages.folders] : []), ...policy.keep, ...policy.readable, ...policy.hidden.map((place) => place.path)];
  for (const path of paths) {
    if (!posix.isAbsolute(path) || posix.normalize(path) !== path || (path.length > 1 && path.endsWith("/"))) return `${JSON.stringify(path)} is not a plain absolute path`;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(path)) return `${JSON.stringify(path)} has a control character in it`;
  }
  if (policy.writable.length === 0) return "no folder is writable";
  if (policy.writable.includes("/")) return "the whole disk would be writable";
  if (policy.closedPorts.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) return "a closed port is not a port number";
  return null;
}

type Rule = { path: string } & ({ rule: "read" | "write" | "keep" } | { rule: "hide"; is: HiddenPlace["is"]; names?: true });

/** What the policy says of each place, the outer places first, so that a
 * later rule is about a deeper place, or one of the same place that counts
 * more. */
function rules(policy: ConfinePolicy): Rule[] {
  const all: Rule[] = [
    ...policy.readable.map((path): Rule => ({ path, rule: "read" })),
    ...policy.hidden.map((place): Rule => ({ path: place.path, rule: "hide", is: place.is, ...(place.names ? { names: true as const } : {}) })),
    ...policy.writable.map((path): Rule => ({ path, rule: "write" })),
    ...policy.keep.map((path): Rule => ({ path, rule: "keep" })),
  ];
  const depth = (path: string) => path.split("/").filter(Boolean).length;
  return all.map((rule, at) => ({ rule, at })).sort((a, b) => depth(a.rule.path) - depth(b.rule.path) || a.at - b.at).map(({ rule }) => rule);
}

const quoted = (text: string) => `"${text.replace(/[\\"]/g, "\\$&")}"`;

// Patterns name a protected name in any case, since `.GIT` made where nothing
// is becomes `.git` on most Macs.
const plain = (text: string) => text.replace(/[^A-Za-z0-9/_\u0080-\uffff-]/g, "\\$&");
const inAnyCase = (name: string) => name.replace(/[^]/g, (char) => (/[a-z]/i.test(char) ? `[${char.toLowerCase()}${char.toUpperCase()}]` : plain(char)));
const pattern = (text: string) => `(regex ${quoted(text)})`;
const anyCase = (path: string) => pattern(`^${plain(posix.dirname(path))}/${inAnyCase(posix.basename(path))}(/|$)`);

/** The rules for installed packages. */
function packagesRules({ within: folder, name, folders, caches }: NonNullable<ConfinePolicy["packages"]>): string[] {
  const any = `^${plain(folder)}/(.*/)?${inAnyCase(name)}`;
  return [
    `(deny file-write* ${[pattern(`${any}(/|$)`), ...folders.map(anyCase)].join(" ")})`,
    ...(caches.length ? [`(allow file-write* ${caches.map((cache) => pattern(`${any}/${plain(cache)}(/|$)`)).join(" ")})`] : []),
  ];
}

/** No folder around one that is kept may be moved away with it, to where its
 * name says nothing. */
function aroundRules(policy: ConfinePolicy): string[] {
  const kept = [...policy.keep, ...(policy.packages?.folders ?? [])];
  const around = new Set(kept.flatMap((path) => above(path).filter((folder) => policy.writable.some((top) => folder !== top && within(folder, top)))));
  return around.size ? [`(deny file-write-unlink ${[...around].map((path) => `(literal ${quoted(path)})`).join(" ")})`] : [];
}

/** The rules for names at any depth of the folder; `inPackages`, whether
 * installed packages may hold them. */
function namesRules({ folder, names, except }: NonNullable<ConfinePolicy["keepNames"]>, inPackages: boolean): string[] {
  const inside = `^${plain(folder)}/(.*/)?`;
  const packages = `${plain(except)}/`;
  // A pattern a name: the profile's language has a limit on one string.
  const each = (after: string) => names.map((name) => pattern(`${inside}${inAnyCase(name)}${after}`)).join(" ");
  return [
    `(deny file-write* ${each("(/|$)")})`,
    ...(inPackages ? [`(allow file-write* (require-all ${pattern(`${inside}${packages}`)} (require-not (require-any ${each(`/(.*/)?${packages}`)}))))`] : []),
  ];
}

/** The folders above `path`, the root first. */
function above(path: string): string[] {
  const folders: string[] = [];
  for (let at = posix.dirname(path); ; at = posix.dirname(at)) {
    folders.unshift(at);
    if (at === "/") return folders;
  }
}

/** The macOS profile. In it the last rule that matches decides. */
export function seatbeltProfile(policy: ConfinePolicy): string {
  const places = rules(policy);
  const visible = places.filter((place) => place.rule === "read" || place.rule === "write").map((place) => place.path);
  const ancestors = [...new Set(visible.flatMap(above))];
  const files = places.flatMap((place) => {
    const at = `(subpath ${quoted(place.path)})`;
    switch (place.rule) {
      case "read": return [`(allow file-read* ${at})`];
      case "hide": return [`(deny file-read* file-write* ${at})`, ...(place.names ? [`(allow file-read-metadata ${at})`] : [])];
      case "keep": return [`(deny file-write* ${anyCase(place.path)})`];
      // A writable folder moved into another one would leave the rules about
      // what is in it behind.
      case "write": return [`(allow file-read* file-write* ${at})`, `(deny file-write-unlink (literal ${quoted(place.path)}))`];
    }
  });
  return [
    // Under version 1 the system never asks the profile about one read:
    // another process's arguments and environment. Under 2 it does.
    "(version 2)",
    "(deny default)",
    // What version 2 also asks about, and any program does: calls into the
    // system (each still judged by the rules on files, network and so on),
    // loading libraries, code made while running (JavaScript engines).
    "(allow syscall*)",
    "(allow system-fcntl)",
    "(allow system-mac-syscall)",
    "(allow file-test-existence)",
    "(allow file-map-executable)",
    "(allow dynamic-code-generation)",
    // Programs of its own, and signals to them alone. The system refuses
    // every setuid program (ps, sudo, crontab, at) by itself.
    "(allow process-fork)",
    "(allow process-exec)",
    "(allow signal (target same-sandbox))",
    "(allow process-info* (target same-sandbox))",
    // The number of processors, the system's version: any runtime at start.
    "(allow sysctl-read)",
    // The arguments and environment of processes outside, where tokens are.
    // Those of its own stay readable, by the process rule above.
    '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))',
    // No port of another process, by which it could be read, changed or used in
    // its place: not its task, in any of its strengths, and none of the
    // machine's own. On a Mac set up for debugging the kernel gives a program
    // those of the same user's processes; here it is refused before that is
    // asked. Refused already with everything else, and said so no later
    // allowance lets it in.
    "(deny mach-priv-task-port mach-task* mach-priv-host-port)",
    // Named locks (Python's multiprocessing). They carry no data.
    "(allow ipc-posix-sem*)",
    "(allow file-read*)",
    ...files.filter((rule) => !rule.startsWith("(deny file-write* (regex")),
    ...(policy.packages ? packagesRules(policy.packages) : []),
    ...(policy.keepNames ? namesRules(policy.keepNames, policy.packages === null) : []),
    ...aroundRules(policy),
    ...files.filter((rule) => rule.startsWith("(deny file-write* (regex")),
    // The names at the top of the disk: every program looks there at start.
    '(allow file-read* (literal "/"))',
    // Of the devices only those that belong to nobody. The owner's terminals
    // are devices too: what is typed there could be read.
    '(deny file-read* file-write* (subpath "/dev"))',
    '(allow file-read* (literal "/dev") (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom") (literal "/dev/stdin") (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))',
    '(allow file-read-metadata (subpath "/dev"))',
    // A terminal of its own.
    "(allow pseudo-tty)",
    '(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))',
    ...(ancestors.length ? [`(allow file-read-metadata ${ancestors.map((path) => `(literal ${quoted(path)})`).join(" ")})`] : []),
    '(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (regex #"^/dev/fd/"))',
    '(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
    // It could not reach launchd anyway, for want of the port.
    '(deny process-exec* file-read* (literal "/bin/launchctl"))',
    // Sockets of the internet kinds may be made; where they go is below.
    "(allow system-socket (socket-domain AF_INET) (socket-domain AF_INET6) (socket-domain AF_UNIX))",
    "(allow socket-option-set socket-option-get)",
    '(allow network-bind (local ip "localhost:*"))',
    '(allow network-inbound (local ip "localhost:*"))',
    ...(policy.network === "open"
      ? ["(allow network-outbound (remote ip))",
        // Names of hosts.
        '(allow network-outbound (literal "/private/var/run/mDNSResponder"))']
      : ['(allow network-outbound (remote ip "localhost:*"))']),
    // Sockets that are files, in its own folders.
    ...policy.writable.map((path) => `(allow network-bind network-outbound (subpath ${quoted(path)}))`),
    // On every host: this machine has more addresses than "localhost"
    // matches (an IPv4 one written as IPv6).
    ...policy.closedPorts.flatMap((port) => [`(deny network-outbound (remote ip "*:${port}"))`, `(deny network-bind (local ip "*:${port}"))`]),
  ].join("\n");
}

/** All a command sees of a Linux disk, besides its own places. Everything
 * else is not there, so nothing in it can be read, and no socket in it be
 * used: a read-only mount alone does not stop that. */
const LINUX_SYSTEM = ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64", "/libx32", "/etc", "/opt", "/nix/store", "/snap", "/sys/fs/cgroup"];

/** bwrap's arguments, up to the command. Mounts are made in order, and each
 * covers what an earlier one put there. A hidden place that is not there is
 * only named when it is in a folder that is shown; it cannot be covered, so
 * readable folders are chosen without any (readable-places.ts). */
export function bwrapArgs(policy: ConfinePolicy): string[] {
  const shown = [...LINUX_SYSTEM, ...policy.readable, ...policy.writable];
  const mounts = rules(policy).flatMap((place) => {
    switch (place.rule) {
      case "read": case "keep": return ["--ro-bind-try", place.path, place.path];
      case "write": return ["--bind", place.path, place.path];
      case "hide": return place.is === "missing" || !shown.some((folder) => within(place.path, folder)) ? [] : place.is === "folder" ? ["--tmpfs", place.path] : ["--ro-bind", "/dev/null", place.path];
    }
  });
  const packages = policy.packages?.folders.flatMap((folder) => ["--ro-bind-try", folder, folder, ...policy.packages!.caches.flatMap((cache) => ["--bind-try", `${folder}/${cache}`, `${folder}/${cache}`])]) ?? [];
  return [
    "--die-with-parent", "--new-session", "--unshare-user", "--disable-userns", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-cgroup", "--unshare-net", "--cap-drop", "ALL",
    ...LINUX_SYSTEM.flatMap((path) => ["--ro-bind-try", path, path]), "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp", "--tmpfs", "/run", "--tmpfs", "/var/tmp", ...mounts, ...packages,
  ];
}

/** Why an open network cannot be confined with this tool, or null. */
export const openNetworkProblem = (tool: ConfineTool): string | null =>
  tool === "bwrap" ? "on Linux a command with an open network could also reach Hattera's own port, so only one without network can be confined" : null;

/** `start`, confined by the policy, in the folder `cwd`. */
export function confine(machine: ConfineMachine, start: CommandStart, policy: ConfinePolicy, cwd: string): Confined {
  if (machine.tool === null) return { ok: false, reason: machine.reason };
  const problem = policyProblem(policy) ?? (policy.network === "open" ? openNetworkProblem(machine.tool) : null);
  if (problem !== null) return { ok: false, reason: problem };
  const command = ["--", start.file, ...start.args];
  if (machine.tool === "bwrap") return { ok: true, start: { file: machine.file, args: [...bwrapArgs(policy), "--chdir", cwd, ...command] } };
  return { ok: true, start: { file: machine.starter, args: ["-l", "JavaScript", "-e", START_WITHOUT_BOOTSTRAP, machine.file, "-p", seatbeltProfile(policy), ...command] } };
}

const LINUX_BWRAP = ["/usr/bin/bwrap", "/usr/local/bin/bwrap", "/bin/bwrap"];

/** What this machine has to confine a command with. The tool is looked for
 * in the system's own folders, never on a PATH. */
export function confineMachine(platform: NodeJS.Platform, exists: (path: string) => boolean): ConfineMachine {
  if (platform === "darwin") {
    const file = "/usr/bin/sandbox-exec";
    const starter = "/usr/bin/osascript";
    const missing = [file, starter].find((path) => !exists(path));
    return missing === undefined ? { tool: "sandbox-exec", file, starter } : { tool: null, reason: `this Mac has no ${missing}` };
  }
  if (platform === "linux") {
    const file = LINUX_BWRAP.find(exists);
    return file ? { tool: "bwrap", file } : { tool: null, reason: "bubblewrap (bwrap) is not installed on this machine" };
  }
  return { tool: null, reason: platform === "win32" ? "Hattera has no sandbox for commands on Windows yet" : `Hattera has no sandbox for commands on ${platform}` };
}
