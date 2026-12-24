// The fixed scripts Hattera gives to macOS's own `osascript`, which can
// call system functions, so nothing native has to be built and shipped.
// Neither has any text put into it: what they work on comes as separate
// arguments, and those are never read as a script.

/** Starts the program and arguments it is given, and ends as it ends.
 *
 * What it is for: the program gets no way to launchd. launchd starts jobs,
 * and hands out the port of every other service of the system; and it takes
 * requests about jobs that exist already from a confined program as from any
 * other, which no sandbox profile can close. A process holds only the ports
 * it was given at its start or gets through those, so each way the system
 * has of giving one is dealt with here:
 *
 * - bootstrap port (task special port 4): launchd itself. Cleared.
 * - registered ports (three slots, mach_ports_lookup): the system puts
 *   launchd's port in the first of them as well. Cleared.
 * - exception ports of the task: where the system reports a crash of it
 *   (ReportCrash). Cleared, so a crash leaves no report with the owner. Those
 *   of a thread are never inherited.
 * - access port (9): the daemon the kernel asks who may debug whom
 *   (taskgated). The kernel refuses anyone to clear it. launchd does not
 *   answer through it, and it hands out no ports.
 * - debug control port (10): the kernel gives every new process one again,
 *   whatever its parent has, so it cannot be kept from it. It is not among
 *   the ports launchd says it hands out (`launchctl print`), and launchd
 *   does not answer through it; what does is not documented.
 * - task, host, name, inspect and read ports (1, 2, 3, 5, 6): objects of the
 *   kernel, not services. The host's is how a program counts processors.
 *   What more a privileged one could do needs the privileged host port, which
 *   only root's programs get.
 * - voucher: none is inherited.
 * - open files: ports can be sent over a socket. The program gets only its
 *   three standard files, whatever osascript has open; Hattera holds the
 *   other end of those and sends nothing but bytes.
 * - another process's ports: task_for_pid is refused, for its parent too.
 *
 * What it starts has only what it has itself. sandbox.mac.test.ts reads all
 * of these from inside, and tries every port the program holds as a way to
 * launchd. The system's lookup of users and its folder watching go with it.
 *
 * It is started as a child, not in osascript's place: replacing a process
 * that has other threads now and then left one that never began. Anything
 * that does not work ends the script with an error before a start. */
export const START_WITHOUT_BOOTSTRAP = `[["_NSGetArgv", "unsigned long", []], ["_NSGetArgc", "unsigned long", []], ["_NSGetEnviron", "unsigned long", []], ["memcpy", "void *", ["void *", "unsigned long", "unsigned long"]],
 ["posix_spawnattr_init", "int", ["void *"]], ["posix_spawnattr_setflags", "int", ["void *", "short"]], ["posix_spawnattr_setspecialport_np", "int", ["void *", "unsigned int", "int"]],
 ["posix_spawnattr_set_registered_ports_np", "int", ["void *", "void *", "unsigned int"]], ["posix_spawnattr_setexceptionports_np", "int", ["void *", "unsigned int", "unsigned int", "int", "int"]],
 ["posix_spawn_file_actions_init", "int", ["void *"]], ["posix_spawn_file_actions_addinherit_np", "int", ["void *", "int"]],
 ["posix_spawn", "int", ["void *", "char *", "void *", "void *", "void *", "unsigned long"]], ["waitpid", "int", ["int", "void *", "int"]], ["_exit", "void", ["int"]],
].forEach(([name, returns, takes]) => ObjC.bindFunction(name, [returns, takes]));
function run(args) {
  const CLOEXEC_DEFAULT = 0x4000, NO_PORT = 0, PORT_BYTES = 4;
  const BOOTSTRAP = 4, REGISTERED = 3, EVERY_EXCEPTION = 0x3ffe, EXCEPTION_DEFAULT = 1, NO_STATE = 0;
  const room = (length) => $.NSMutableData.dataWithLength(length);
  const word = (at) => { const d = room(8); $.memcpy(d.mutableBytes, at, 8); let n = 0; for (let i = 7; i >= 0; i--) n = n * 256 + d.bytes[i]; return n; };
  const ok = (code, what) => { if (code !== 0) throw new Error(what + " failed: " + code); };
  const argc = word($._NSGetArgc()) % 4294967296;
  const argv = room(8 * (args.length + 1)), attributes = room(8), files = room(8), pid = room(4), status = room(4);
  $.memcpy(argv.mutableBytes, word($._NSGetArgv()) + 8 * (argc - args.length), 8 * args.length);
  ok($.posix_spawnattr_init(attributes.mutableBytes), "posix_spawnattr_init");
  ok($.posix_spawnattr_setflags(attributes.mutableBytes, CLOEXEC_DEFAULT), "posix_spawnattr_setflags");
  ok($.posix_spawnattr_setspecialport_np(attributes.mutableBytes, NO_PORT, BOOTSTRAP), "posix_spawnattr_setspecialport_np");
  ok($.posix_spawnattr_set_registered_ports_np(attributes.mutableBytes, room(REGISTERED * PORT_BYTES).mutableBytes, REGISTERED), "posix_spawnattr_set_registered_ports_np");
  ok($.posix_spawnattr_setexceptionports_np(attributes.mutableBytes, EVERY_EXCEPTION, NO_PORT, EXCEPTION_DEFAULT, NO_STATE), "posix_spawnattr_setexceptionports_np");
  ok($.posix_spawn_file_actions_init(files.mutableBytes), "posix_spawn_file_actions_init");
  [0, 1, 2].forEach((fd) => ok($.posix_spawn_file_actions_addinherit_np(files.mutableBytes, fd), "posix_spawn_file_actions_addinherit_np"));
  ok($.posix_spawn(pid.mutableBytes, args[0], files.mutableBytes, attributes.mutableBytes, argv.mutableBytes, word($._NSGetEnviron())), "posix_spawn");
  const child = pid.bytes[0] + 256 * pid.bytes[1] + 65536 * pid.bytes[2] + 16777216 * pid.bytes[3];
  while ($.waitpid(child, status.mutableBytes, 0) === -1);
  const signal = status.bytes[0] % 128;
  $._exit(signal === 0 ? status.bytes[1] : 128 + signal);
}`;

/** The processes in one run's sandbox, a line each: number and name. Its
 * arguments: a folder a process of that sandbox may write to, the one around
 * it, which it may not (a process outside may write to both, and one in
 * another sandbox to neither or both; both have to be there, the system says
 * no to any other), and "kill" to end them.
 *
 * To end one that starts another and is gone before it is looked at, over
 * and over: the newest are looked at first, as the system lists them, and
 * the first found is stopped at once, so it starts no more, before the list
 * is read again. What is stopped is killed when nothing else is found. Then
 * the list has to stay empty for a number of looks in a row, with a wait
 * between. If that is not reached in time the last line says so. */
export const PROCESSES_IN_SANDBOX = `[["proc_listallpids", "int", ["void *", "int"]], ["proc_name", "int", ["int", "void *", "unsigned int"]], ["sandbox_check", "int", ["int", "char *", "int", "char *", "long", "long", "long", "long", "char *"]], ["kill", "int", ["int", "int"]],
].forEach(([name, returns, takes]) => ObjC.bindFunction(name, [returns, takes]));
function run([inside, outside, what]) {
  const PATH_NO_REPORT = 1 | 0x40000000, BYTES = 4 * 65536, SIGKILL = 9, SIGSTOP = 17, EMPTY_LOOKS = 6, WAIT_S = 0.03, BOUND_MS = 20000;
  // The path is an argument of a variable list: on Apple's processors those
  // are read after the first eight, on Intel's in their place. It is given
  // in both.
  const may = (pid, path) => $.sandbox_check(pid, "file-write-data", PATH_NO_REPORT, path, 0, 0, 0, 0, path) === 0;
  // The folder around it first. One that ends between the two questions gets a
  // no to the second: asked the other way round, any program of the owner's
  // that ended just then would look like one of the sandbox.
  const ours = (pid) => pid > 1 && !may(pid, outside) && may(pid, inside);
  const list = $.NSMutableData.dataWithLength(BYTES);
  /** The numbers of those not in "known"; only the first when "one". */
  const found = (known, one) => {
    const count = $.proc_listallpids(list.mutableBytes, BYTES), pids = [];
    if (count <= 0) throw new Error("the processes could not be listed");
    const bytes = list.bytes;
    for (let i = 0; i < count; i++) {
      const pid = bytes[4 * i] + 256 * bytes[4 * i + 1] + 65536 * bytes[4 * i + 2] + 16777216 * bytes[4 * i + 3];
      if (!known.has(pid) && ours(pid)) { pids.push(pid); if (one) break; }
    }
    return pids;
  };
  const name = (pid) => { const d = $.NSMutableData.dataWithLength(256), n = $.proc_name(pid, d.mutableBytes, 256); let s = ""; for (let i = 0; i < n; i++) s += String.fromCharCode(d.bytes[i]); return s; };
  const line = (pid) => pid + " " + name(pid);
  if (what !== "kill") return found(new Set(), false).map(line).join("\\n");
  // One that is ending already is given the time to.
  if (found(new Set(), true).length) delay(1);
  const seen = [], until = Date.now() + BOUND_MS;
  for (let empty = 0; empty < EMPTY_LOOKS;) {
    if (Date.now() > until) return seen.slice(0, 20).concat("not ended").join("\\n");
    const stopped = new Set();
    for (let pid; (pid = found(stopped, true)[0]) !== undefined && Date.now() < until;) {
      $.kill(pid, SIGSTOP);
      stopped.add(pid);
      if (seen.length < 20) seen.push(line(pid));
    }
    stopped.forEach((pid) => { if (ours(pid)) $.kill(pid, SIGKILL); });
    empty = stopped.size === 0 ? empty + 1 : 0;
    delay(WAIT_S);
  }
  return seen.join("\\n");
}`;

/** Puts a clone of a folder in its place, by pairs of arguments: the folder,
 * and a free name beside it, which is the old folder afterwards. The disk
 * makes a clone in one step, however many files are in it, and none of them
 * is a hard link any more. The two change places in one step too, so the
 * folder is never missing or half there. Ends with an error at the first
 * that cannot be cloned (not every disk can). */
export const SWAP_FOR_CLONE = `ObjC.bindFunction("clonefile", ["int", ["char *", "char *", "unsigned int"]]);
ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
function run(args) {
  const CLONE_NOFOLLOW = 1, RENAME_SWAP = 2;
  for (let i = 0; i + 1 < args.length; i += 2) {
    if ($.clonefile(args[i], args[i + 1], CLONE_NOFOLLOW) !== 0) throw new Error("clonefile failed");
    if ($.renamex_np(args[i + 1], args[i], RENAME_SWAP) !== 0) throw new Error("renamex_np failed");
  }
}`;
