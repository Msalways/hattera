// The fixed scripts Hattera gives to macOS's own `osascript`, which can
// call system functions, so nothing native has to be built and shipped.
// Neither has any text put into it: what they work on comes as separate
// arguments, and those are never read as a script.

/** Starts the program and arguments it is given, and ends as it ends.
 *
 * The program gets no bootstrap port: the way every process has to launchd,
 * and through it to every other service of the system. A sandbox profile
 * cannot close that way: launchd takes requests about jobs that exist
 * already from a confined program as from any other. A process cannot get
 * the port back, and what it starts has none either. The system's lookup of
 * users and its folder watching go with it.
 *
 * It also gets only its three standard files, whatever osascript has open.
 * It is started as a child, not in osascript's place: replacing a process
 * that has other threads now and then left one that never began. Anything
 * that does not work ends the script with an error before a start. */
export const START_WITHOUT_BOOTSTRAP = `ObjC.import("Foundation");
[["_NSGetArgv", "unsigned long", []], ["_NSGetArgc", "unsigned long", []], ["_NSGetEnviron", "unsigned long", []], ["memcpy", "void *", ["void *", "unsigned long", "unsigned long"]],
 ["posix_spawnattr_init", "int", ["void *"]], ["posix_spawnattr_setflags", "int", ["void *", "short"]], ["posix_spawnattr_setspecialport_np", "int", ["void *", "unsigned int", "int"]],
 ["posix_spawn_file_actions_init", "int", ["void *"]], ["posix_spawn_file_actions_addinherit_np", "int", ["void *", "int"]],
 ["posix_spawn", "int", ["void *", "char *", "void *", "void *", "void *", "unsigned long"]], ["waitpid", "int", ["int", "void *", "int"]], ["_exit", "void", ["int"]],
].forEach(([name, returns, takes]) => ObjC.bindFunction(name, [returns, takes]));
function run(args) {
  const CLOEXEC_DEFAULT = 0x4000, TASK_BOOTSTRAP_PORT = 4, NO_PORT = 0;
  const room = (length) => $.NSMutableData.dataWithLength(length);
  const word = (at) => { const d = room(8); $.memcpy(d.mutableBytes, at, 8); let n = 0; for (let i = 7; i >= 0; i--) n = n * 256 + d.bytes[i]; return n; };
  const ok = (code, what) => { if (code !== 0) throw new Error(what + " failed: " + code); };
  const argc = word($._NSGetArgc()) % 4294967296;
  const argv = room(8 * (args.length + 1)), attributes = room(8), files = room(8), pid = room(4), status = room(4);
  $.memcpy(argv.mutableBytes, word($._NSGetArgv()) + 8 * (argc - args.length), 8 * args.length);
  ok($.posix_spawnattr_init(attributes.mutableBytes), "posix_spawnattr_init");
  ok($.posix_spawnattr_setflags(attributes.mutableBytes, CLOEXEC_DEFAULT), "posix_spawnattr_setflags");
  ok($.posix_spawnattr_setspecialport_np(attributes.mutableBytes, NO_PORT, TASK_BOOTSTRAP_PORT), "posix_spawnattr_setspecialport_np");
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
 * no to any other), and "kill" to end them, again until none is left: one
 * may be starting another meanwhile. */
export const PROCESSES_IN_SANDBOX = `ObjC.import("Foundation");
[["proc_listallpids", "int", ["void *", "int"]], ["proc_name", "int", ["int", "void *", "unsigned int"]], ["sandbox_check", "int", ["int", "char *", "int", "char *", "long", "long", "long", "long", "char *"]], ["kill", "int", ["int", "int"]],
].forEach(([name, returns, takes]) => ObjC.bindFunction(name, [returns, takes]));
function run([inside, outside, what]) {
  const PATH_NO_REPORT = 1 | 0x40000000, BYTES = 4 * 65536;
  // The path is an argument of a variable list: on Apple's processors those
  // are read after the first eight, on Intel's in their place. It is given
  // in both.
  const may = (pid, path) => $.sandbox_check(pid, "file-write-data", PATH_NO_REPORT, path, 0, 0, 0, 0, path) === 0;
  const found = () => {
    const room = $.NSMutableData.dataWithLength(BYTES), count = $.proc_listallpids(room.mutableBytes, BYTES), pids = [];
    if (count <= 0) throw new Error("the processes could not be listed");
    for (let i = 0; i < count; i++) {
      const pid = room.bytes[4 * i] + 256 * room.bytes[4 * i + 1] + 65536 * room.bytes[4 * i + 2] + 16777216 * room.bytes[4 * i + 3];
      if (pid > 1 && may(pid, inside) && !may(pid, outside)) pids.push(pid);
    }
    return pids;
  };
  const name = (pid) => { const d = $.NSMutableData.dataWithLength(256), n = $.proc_name(pid, d.mutableBytes, 256); let s = ""; for (let i = 0; i < n; i++) s += String.fromCharCode(d.bytes[i]); return s; };
  const seen = {};
  for (let pass = 0; pass < 200; pass++) {
    const pids = found();
    pids.forEach((pid) => { seen[pid] = seen[pid] || name(pid); });
    if (what !== "kill" || pids.length === 0) return Object.keys(seen).map((pid) => pid + " " + seen[pid]).join("\\n");
    pids.forEach((pid) => $.kill(pid, 9));
    delay(0.02);
  }
  throw new Error("programs of the run could not be ended: " + Object.values(seen).join(", "));
}`;

/** Puts a clone of a folder in its place, by pairs of arguments: the folder,
 * and a free name beside it, which is the old folder afterwards. The disk
 * makes a clone in one step, however many files are in it, and none of them
 * is a hard link any more. The two change places in one step too, so the
 * folder is never missing or half there. Ends with an error at the first
 * that cannot be cloned (not every disk can). */
export const SWAP_FOR_CLONE = `ObjC.import("Foundation");
ObjC.bindFunction("clonefile", ["int", ["char *", "char *", "unsigned int"]]);
ObjC.bindFunction("renamex_np", ["int", ["char *", "char *", "unsigned int"]]);
function run(args) {
  const CLONE_NOFOLLOW = 1, RENAME_SWAP = 2;
  for (let i = 0; i + 1 < args.length; i += 2) {
    if ($.clonefile(args[i], args[i + 1], CLONE_NOFOLLOW) !== 0) throw new Error("clonefile failed");
    if ($.renamex_np(args[i + 1], args[i], RENAME_SWAP) !== 0) throw new Error("renamex_np failed");
  }
}`;
