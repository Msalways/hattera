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
// - reading: the whole disk except the `hidden` places. A `readable` or
//   writable folder inside a hidden place can still be read: of the places a
//   path is in, the deepest one decides;
// - network `local`: ports of this machine only, and never a closed port
//   (Hattera's own). `open`: any host, still never a closed port;
// - no other program is reached: not started through the system, not sent an
//   event or a signal, not spoken to over a socket outside the folders.
//
// macOS: `sandbox-exec` with a profile that starts from "deny everything",
// so what a newer macOS adds is refused until it is allowed here. Each
// allowance below says what needs it.
// Linux: `bwrap` with namespaces of its own. The command gets a loopback of
// its own, so neither Hattera's port nor any other local service is there. A
// namespace cannot leave out one port of a shared network, so an open network
// is refused there.
import { posix } from "node:path";

export type ConfineTool = "sandbox-exec" | "bwrap";
export type ConfineNetwork = "local" | "open";

/** What this machine has: the tool's own path, or why there is none. */
export type ConfineMachine = { tool: ConfineTool; file: string } | { tool: null; reason: string };

export interface HiddenPlace {
  path: string;
  /** `bwrap` covers what is there, so it has to know what that is. */
  is: "folder" | "file" | "missing";
}

export interface ConfinePolicy {
  /** Real paths (links followed), as are all others here. */
  writable: readonly string[];
  /** Inside a writable folder, and not writable. */
  keep: readonly string[];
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

/** `path` is `folder` or below it. */
export const within = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

/** Why the policy cannot be applied as written, or null. */
function policyProblem(policy: ConfinePolicy): string | null {
  const paths = [...policy.writable, ...policy.keep, ...policy.readable, ...policy.hidden.map((place) => place.path)];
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

type Rule = { path: string } & ({ rule: "read" | "write" | "keep" } | { rule: "hide"; is: HiddenPlace["is"] });

/** What the policy says of each place, the outer places first, so that a
 * later rule is about a deeper place, or one of the same place that counts
 * more. */
function rules(policy: ConfinePolicy): Rule[] {
  const all: Rule[] = [
    ...policy.readable.map((path): Rule => ({ path, rule: "read" })),
    ...policy.hidden.map((place): Rule => ({ path: place.path, rule: "hide", is: place.is })),
    ...policy.writable.map((path): Rule => ({ path, rule: "write" })),
    ...policy.keep.map((path): Rule => ({ path, rule: "keep" })),
  ];
  const depth = (path: string) => path.split("/").filter(Boolean).length;
  return all.map((rule, at) => ({ rule, at })).sort((a, b) => depth(a.rule.path) - depth(b.rule.path) || a.at - b.at).map(({ rule }) => rule);
}

const quoted = (text: string) => `"${text.replace(/[\\"]/g, "\\$&")}"`;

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
      case "hide": return [`(deny file-read* file-write* ${at})`];
      case "keep": return [`(deny file-write* ${at})`];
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
    // Who the user is (getpwuid): node's os.userInfo, git, ssh.
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))',
    // Which files changed: every file watcher.
    '(allow mach-lookup (global-name "com.apple.FSEvents"))',
    // Named locks (Python's multiprocessing). They carry no data.
    "(allow ipc-posix-sem*)",
    // A terminal of its own; the owner's terminals are not covered.
    "(allow pseudo-tty)",
    '(allow file-read* file-write* file-ioctl (literal "/dev/ptmx"))',
    "(allow file-read*)",
    ...files,
    ...(ancestors.length ? [`(allow file-read-metadata ${ancestors.map((path) => `(literal ${quoted(path)})`).join(" ")})`] : []),
    '(allow file-write-data (literal "/dev/null") (literal "/dev/zero") (literal "/dev/stdout") (literal "/dev/stderr") (regex #"^/dev/fd/"))',
    '(allow file-read* file-write* file-ioctl (require-all (regex #"^/dev/ttys[0-9]+$") (extension "com.apple.sandbox.pty")))',
    // launchd takes some requests of a confined program: stop, start or
    // switch off a job the owner already has.
    '(deny process-exec* file-read* (literal "/bin/launchctl"))',
    // Sockets of the internet kinds may be made; where they go is below.
    "(allow system-socket (socket-domain AF_INET) (socket-domain AF_INET6) (socket-domain AF_UNIX))",
    "(allow socket-option-set socket-option-get)",
    '(allow network-bind (local ip "localhost:*"))',
    '(allow network-inbound (local ip "localhost:*"))',
    ...(policy.network === "open"
      ? ["(allow network-outbound (remote ip))",
        // Names of hosts, and the system's check of certificates.
        '(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
        '(allow mach-lookup (global-name "com.apple.trustd.agent") (global-name "com.apple.SystemConfiguration.configd"))']
      : ['(allow network-outbound (remote ip "localhost:*"))']),
    // Sockets that are files, in its own folders.
    ...policy.writable.map((path) => `(allow network-bind network-outbound (subpath ${quoted(path)}))`),
    // On every host: this machine has more addresses than "localhost"
    // matches (an IPv4 one written as IPv6).
    ...policy.closedPorts.flatMap((port) => [`(deny network-outbound (remote ip "*:${port}"))`, `(deny network-bind (local ip "*:${port}"))`]),
  ].join("\n");
}

/** Folders of sockets and other programs' files, empty for the command. A
 * read-only mount alone does not stop a program from using a socket. */
const LINUX_EMPTY = ["/run", "/tmp", "/var/tmp"];

/** bwrap's arguments, up to the command. Mounts are made in order, and each
 * covers what an earlier one put there. */
export function bwrapArgs(policy: ConfinePolicy): string[] {
  const empty = LINUX_EMPTY.filter((path) => !policy.hidden.some((place) => place.path === path)).map((path): HiddenPlace => ({ path, is: "folder" }));
  const mounts = rules({ ...policy, hidden: [...empty, ...policy.hidden] }).flatMap((place) => {
    switch (place.rule) {
      case "read": case "keep": return ["--ro-bind", place.path, place.path];
      case "write": return ["--bind", place.path, place.path];
      case "hide": return place.is === "missing" ? [] : place.is === "folder" ? ["--tmpfs", place.path] : ["--ro-bind", "/dev/null", place.path];
    }
  });
  return [
    "--die-with-parent", "--new-session", "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net", "--cap-drop", "ALL",
    "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", ...mounts,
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
  const args = machine.tool === "sandbox-exec" ? ["-p", seatbeltProfile(policy)] : [...bwrapArgs(policy), "--chdir", cwd];
  return { ok: true, start: { file: machine.file, args: [...args, "--", start.file, ...start.args] } };
}

const LINUX_BWRAP = ["/usr/bin/bwrap", "/usr/local/bin/bwrap", "/bin/bwrap"];

/** What this machine has to confine a command with. The tool is looked for
 * in the system's own folders, never on a PATH. */
export function confineMachine(platform: NodeJS.Platform, exists: (path: string) => boolean): ConfineMachine {
  if (platform === "darwin") {
    const file = "/usr/bin/sandbox-exec";
    return exists(file) ? { tool: "sandbox-exec", file } : { tool: null, reason: `this Mac has no ${file}` };
  }
  if (platform === "linux") {
    const file = LINUX_BWRAP.find(exists);
    return file ? { tool: "bwrap", file } : { tool: null, reason: "bubblewrap (bwrap) is not installed on this machine" };
  }
  return { tool: null, reason: platform === "win32" ? "Hattera has no sandbox for commands on Windows yet" : `Hattera has no sandbox for commands on ${platform}` };
}
