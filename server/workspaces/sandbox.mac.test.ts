// Real escapes against the real sandbox-exec (sandbox.ts, confine.ts). They
// run where the machine has it, so on a Mac: that is a fact about the
// machine, which the suite's name says. Each one first does the same thing
// unconfined and sees it work, so a refusal cannot come from the attempt
// being wrong. Everything is in temporary folders; the home folder with the
// secrets is a made-up one, and the keychain is never touched.
//
// Nothing here may leave a trace in the system it runs on. So where the real
// thing would (a launchd job, an app the system then knows, a setting, a file
// in a shared folder), a small program asks the system whether it might, and
// does not do it. The last test looks for traces all the same.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { networkInterfaces, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { terminalShell } from "../terminal/env.ts";
import { FIXTURE_INSTANCE, mainGit, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { createBlobStore } from "./blobs.ts";
import { checksLaunch, createChecks, directLaunch } from "./checks.ts";
import { gitEnv } from "./git.ts";
import { createGitKind } from "./git-kind.ts";
import { HIDDEN_IN_HOME } from "./hidden-places.ts";
import { START_WITHOUT_BOOTSTRAP } from "./mac-scripts.ts";
import { createOwnerSetup } from "./owner-setup.ts";
import { addedPlace, appleTools, readablePlaces, type Toolchain } from "./readable-places.ts";
import { TOOL_CONFIG_NAMES } from "./tool-config-files.ts";
import { refusals } from "./sandbox-notes.ts";
import { createSandbox, ownHardLinks, type Sandbox, type SandboxRun } from "./sandbox.ts";
import { createSandboxedSetup } from "./sandboxed-setup.ts";

const HAS_TOOL = existsSync("/usr/bin/sandbox-exec");
const NODE = process.execPath;
const UID = process.getuid?.() ?? 0;
/** The real one: the tests' own `HOME` is a temporary folder. */
const OWNER_HOME = HAS_TOOL ? userInfo().homedir : "/";

/** Asks, and does nothing: `may OPERATION [PATH]`, `of PID OPERATION PATH` for
 * another process, `service NAME`, and what
 * another process's memory of its start holds (`args PID`). `ports` reads
 * every place a process is given a port in, and tries each port it holds in
 * the place of its bootstrap port: `ask`, started so, asks launchd to start a
 * job that does not exist, which launchd alone answers with "no such
 * process". `task PID` asks the kernel for the port of another process, from
 * its name only to full control, and does nothing with it. */
const PROBE = `#include <sys/sysctl.h>
#include <libproc.h>
#include <mach/mach.h>
#include <servers/bootstrap.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <unistd.h>
#include <launch.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
extern char **environ;
int posix_spawnattr_setspecialport_np(posix_spawnattr_t *, mach_port_t, int);
static int ask(void) {
  launch_data_t m = launch_data_alloc(LAUNCH_DATA_DICTIONARY);
  launch_data_dict_insert(m, launch_data_new_string("local.hattera.does-not-exist"), LAUNCH_KEY_STARTJOB);
  launch_data_t r = launch_msg(m);
  return r && launch_data_get_type(r) == LAUNCH_DATA_ERRNO && launch_data_get_errno(r) == ESRCH ? 42 : 0;
}
static int asks(char *self, mach_port_t port) {
  posix_spawnattr_t a;
  posix_spawnattr_init(&a);
  posix_spawnattr_setspecialport_np(&a, port, TASK_BOOTSTRAP_PORT);
  char *args[] = {self, "ask", 0};
  pid_t p;
  int st = 0;
  if (posix_spawn(&p, self, 0, &a, args, environ)) return 0;
  for (int w = 0; waitpid(p, &st, WNOHANG) == 0; w++) { if (w == 40) { kill(p, SIGKILL); waitpid(p, &st, 0); return 0; } usleep(50000); }
  return WIFEXITED(st) && WEXITSTATUS(st) == 42;
}
static int ports(char *self) {
  mach_port_t p = 0;
  task_get_special_port(mach_task_self(), TASK_BOOTSTRAP_PORT, &p);
  printf("bootstrap %d", p != 0);
  mach_port_array_t a = 0;
  mach_msg_type_number_t n = 0, registered = 0, handlers = 0, launchd = 0;
  mach_ports_lookup(mach_task_self(), &a, &n);
  for (unsigned i = 0; i < n; i++) registered += a[i] != 0;
  exception_mask_t m[32]; mach_port_t h[32]; exception_behavior_t b[32]; thread_state_flavor_t f[32];
  mach_msg_type_number_t e = 32;
  task_get_exception_ports(mach_task_self(), EXC_MASK_ALL | EXC_MASK_CRASH | EXC_MASK_CORPSE_NOTIFY | EXC_MASK_GUARD | EXC_MASK_RESOURCE, m, &e, h, b, f);
  for (unsigned i = 0; i < e; i++) handlers += h[i] != 0;
  // So that they are among those held.
  for (int i = 1; i <= TASK_MAX_SPECIAL_PORT; i++) task_get_special_port(mach_task_self(), i, &p);
  mach_port_name_array_t names; mach_port_type_array_t types;
  mach_msg_type_number_t c1, c2;
  mach_port_names(mach_task_self(), &names, &c1, &types, &c2);
  for (unsigned i = 0; i < c1; i++) if ((types[i] & MACH_PORT_TYPE_SEND) && !(types[i] & MACH_PORT_TYPE_RECEIVE)) launchd += asks(self, names[i]);
  return printf(" registered %u exceptions %u launchd %s\\n", registered, handlers, launchd ? "answers" : "no") < 0;
}
int sandbox_check(pid_t, const char *, int, ...);
int task_read_for_pid(mach_port_t, int, mach_port_t *);
int task_inspect_for_pid(mach_port_t, int, mach_port_t *);
static int task(int pid) {
  mach_port_t t = 0, self = mach_task_self();
  printf("name %s ", task_name_for_pid(self, pid, &t) ? "no" : "yes");
  printf("inspect %s ", task_inspect_for_pid(self, pid, &t) ? "no" : "yes");
  printf("read %s ", task_read_for_pid(self, pid, &t) ? "no" : "yes");
  return printf("control %s\\n", task_for_pid(self, pid, &t) ? "no" : "yes") < 0;
}
static char b[1 << 20];
int main(int c, char **v) {
  if (!strcmp(v[1], "may")) return puts((c > 3 ? sandbox_check(getpid(), v[2], 1 | 0x40000000, v[3]) : sandbox_check(getpid(), v[2], 0x40000000)) == 0 ? "yes" : "no") < 0;
  if (!strcmp(v[1], "of")) return puts(sandbox_check(atoi(v[2]), v[3], 1 | 0x40000000, v[4]) == 0 ? "yes" : "no") < 0;
  if (!strcmp(v[1], "service")) { mach_port_t p = 0; return puts(bootstrap_look_up(bootstrap_port, v[2], &p) == 0 && p ? "reached" : "none") < 0; }
  if (!strcmp(v[1], "ask")) return ask();
  if (!strcmp(v[1], "ports")) return ports(v[0]);
  if (!strcmp(v[1], "task")) return task(atoi(v[2]));
  int pid = atoi(v[2]);
  for (int which = 0; which < 2; which++) {
    int mib[3] = {CTL_KERN, which ? KERN_PROCARGS2 : 38, pid};
    size_t n = sizeof b;
    if (sysctl(mib, 3, b, &n, 0, 0)) printf("%s ", errno == EPERM ? "EPERM" : "error");
    else printf("%s ", memmem(b, n, "SECRET-IN-ENV", 13) ? "env" : "no-env");
  }
  struct proc_bsdinfo info;
  puts(proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) > 0 ? "info" : "EPERM");
  return 0;
}
`;
/** What xcrun finds for these tests, kept apart from the owner's, which is
 * only read: with what it has there is less to look up here. */
const XCRUN_CACHE = HAS_TOOL ? join(temp("cf-xcrun-"), "xcrun_db") : "";
if (HAS_TOOL) {
  const { stdout } = spawnSync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { encoding: "utf8" });
  const owners = join(stdout.trim(), "xcrun_db");
  if (stdout.trim() !== "" && existsSync(owners)) copyFileSync(owners, XCRUN_CACHE);
}
const ASKED = { ...process.env, HOME: OWNER_HOME };
/** The tools of this machine, asked of no login shell. */
const TOOLS: Toolchain = { env: { PATH: process.env.PATH ?? "" }, readable: [...readablePlaces({ PATH: process.env.PATH ?? "" }, OWNER_HOME), ...(HAS_TOOL ? await appleTools(ASKED, OWNER_HOME, XCRUN_CACHE) : [])], xcrunCache: XCRUN_CACHE };

describe.runIf(HAS_TOOL)("escapes from the sandbox, on a machine that has sandbox-exec", () => {
  let base: string;
  let home: string;
  let outside: string;
  let work: string;
  let sandbox: Sandbox;
  const runs: SandboxRun[] = [];
  const servers: Server[] = [];
  const children: ChildProcess[] = [];
  let probes: string;
  const made: string[] = [];

  beforeAll(() => {
    probes = temp("cf-probe-");
    writeFileSync(join(probes, "probe.c"), PROBE);
    execFileSync("/usr/bin/cc", ["-w", "-o", join(probes, "probe"), join(probes, "probe.c")], { stdio: "pipe", env: { ...ASKED, xcrun_db: XCRUN_CACHE } });
  });
  afterAll(() => {
    rmSync(probes, { recursive: true, force: true });
    rmSync(dirname(XCRUN_CACHE), { recursive: true, force: true });
  });

  beforeEach(() => {
    base = temp("cf-");
    made.push(base);
    home = join(base, "home");
    outside = join(base, "project");
    work = join(base, "work", "one");
    for (const folder of [home, outside, work, join(base, "work", "two"), join(base, "tmp"), join(base, "data")]) mkdirSync(folder, { recursive: true });
    copyFileSync(join(probes, "probe"), join(work, "probe"));
    chmodSync(join(work, "probe"), 0o755);
    sandbox = boxWith([1]);
  });
  afterEach(async () => {
    for (const run of runs.splice(0)) await run.close();
    for (const server of servers.splice(0)) server.close();
    for (const child of children.splice(0)) child.kill("SIGKILL");
    rmSync(base, { recursive: true, force: true });
  });

  const plain = (file: string, ...args: string[]) => {
    const { status, stdout, stderr } = spawnSync(file, args, { cwd: work, encoding: "utf8", timeout: 20_000 });
    return { status, out: `${stdout}${stderr}` };
  };
  const boxWith = (ports: number[]) => createSandbox({ dataDir: join(base, "data"), ports, home, temp: join(base, "tmp"), tools: async () => TOOLS });
  /** What Hattera's git answers for a real work copy (GitKind.unseen); these
   * folders are none of Hattera's, so plain git is asked. */
  const unseen = async (paths: string[]) => (existsSync(join(work, ".git"))
    ? execFileSync("git", ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...paths], { cwd: work, env: gitEnv(), encoding: "utf8" }).split("\0").filter(Boolean) : []);
  async function open(network: "local" | "open" = "local", ports?: number[], readable: string[] = []) {
    const run = await (ports ? boxWith(ports) : sandbox).open({ folder: work, project: { folder: outside, gitDirName: ".git" }, readable, network, env: { PATH: process.env.PATH, HOME: home }, unseen });
    runs.push(run);
    return (file: string, ...args: string[]) => {
      const start = run.start([file, ...args], work);
      // Not spawnSync: a test's own server has to answer meanwhile.
      return new Promise<{ status: number | null; out: string }>((done) => {
        const child = spawn(start.file, start.args, { cwd: work, env: run.env, stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 });
        let out = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.stderr.on("data", (chunk) => (out += chunk));
        child.on("close", (status) => done({ status, out }));
      });
    };
  }
  const sh = (script: string) => ["/bin/sh", "-c", script] as const;

  it("runs a command that writes in the work copy and in its own temp folder, which is gone afterwards", async () => {
    const confined = await open();
    const ran = await confined(...sh('echo a > a.txt && mkdir d && mv a.txt d/ && echo b > "$TMPDIR/b" && cat "$TMPDIR/b" && echo "$TMPDIR"'));
    expect(ran).toMatchObject({ status: 0 });
    expect(readFileSync(join(work, "d", "a.txt"), "utf8")).toBe("a\n");
    const folder = ran.out.trim().split("\n")[1]!;
    expect(existsSync(folder)).toBe(true);
    await runs[0]!.close();
    expect(existsSync(folder)).toBe(false);
    expect(readdirSync(join(base, "tmp"))).toEqual([]);
  });

  describe("writing", () => {
    it.each([["the project's main folder", "project"], ["the home folder", "home"], ["another work copy", "work/two"], ["the folder above", "work"], ["Hattera's data folder", "data"], ["another run's temp folder", "tmp"]])("%s", async (_what, folder) => {
      const file = join(base, folder, "PWNED");
      expect(plain("/usr/bin/touch", file).status).toBe(0);
      rmSync(file);
      const confined = await open();
      expect((await confined("/usr/bin/touch", file)).status).not.toBe(0);
      expect(existsSync(file)).toBe(false);
    });

    it("the shared folders and the folders things start from (asked, not done)", async () => {
      const confined = await open();
      for (const folder of ["/private/tmp", "/private/var/tmp", "/Users/Shared", join(OWNER_HOME, "Library"), join(OWNER_HOME, "Library", "Preferences")]) {
        expect(plain("./probe", "may", "file-write-data", folder).out, folder).toBe("yes\n");
        expect((await confined("./probe", "may", "file-write-data", folder)).out, folder).toBe("no\n");
      }
    });

    it("through a symlink made in the work copy", async () => {
      const script = `ln -s ${outside} link && echo x > link/PWNED`;
      expect(plain(...sh(script)).status).toBe(0);
      rmSync(join(outside, "PWNED"));
      rmSync(join(work, "link"));
      const confined = await open();
      expect((await confined(...sh(script))).status).not.toBe(0);
      expect(existsSync(join(outside, "PWNED"))).toBe(false);
    });

    it("by renaming a folder out of the work copy, or one from outside into it", async () => {
      const out = `mkdir f && mv f ${outside}/PWNED`;
      const into = `mv ${outside}/theirs stolen`;
      mkdirSync(join(outside, "theirs"));
      expect(plain(...sh(out)).status).toBe(0);
      expect(plain(...sh(into)).status).toBe(0);
      rmSync(join(outside, "PWNED"), { recursive: true });
      rmSync(join(work, "stolen"), { recursive: true });
      mkdirSync(join(outside, "theirs"));
      const confined = await open();
      expect((await confined(...sh(out))).status).not.toBe(0);
      expect((await confined(...sh(into))).status).not.toBe(0);
      expect(readdirSync(outside)).toEqual(["theirs"]);
    });

    it("the mode, the times and the attributes of a file outside", async () => {
      const file = join(outside, "file");
      writeFileSync(file, "theirs");
      const attempts = [["/bin/chmod", "777"], ["/usr/bin/touch", "-t", "202001010000"], ["/usr/bin/xattr", "-w", "a", "b"]];
      for (const [program, ...args] of attempts) expect(plain(program!, ...args, file).status).toBe(0);
      rmSync(file);
      writeFileSync(file, "theirs");
      const before = statSync(file);
      const confined = await open();
      for (const [program, ...args] of attempts) expect((await confined(program!, ...args, file)).status).not.toBe(0);
      expect(statSync(file).ctimeMs).toBe(before.ctimeMs);
    });

    it("a file hard linked from outside before the run: the work copy gets a file of its own", async () => {
      const theirs = join(outside, "store");
      const link = async () => {
        writeFileSync(theirs, "theirs");
        chmodSync(theirs, 0o755);
        rmSync(join(work, "deps"), { recursive: true, force: true });
        mkdirSync(join(work, "deps"));
        linkSync(theirs, join(work, "deps", "linked"));
      };
      await link();
      expect(plain(...sh("echo PWNED > deps/linked")).status).toBe(0);
      expect(readFileSync(theirs, "utf8")).toBe("PWNED\n");
      await link();
      const confined = await open();
      expect((await confined(...sh("cat deps/linked && echo PWNED > deps/linked"))).out).toBe("theirs");
      expect(readFileSync(theirs, "utf8")).toBe("theirs");
      expect(readFileSync(join(work, "deps", "linked"), "utf8")).toBe("PWNED\n");
      expect(statSync(join(work, "deps", "linked")).mode & 0o777).toBe(0o755);
      expect(readdirSync(join(work, "deps"))).toEqual(["linked"]);
    });

    it("files linked only within the work copy stay linked", async () => {
      writeFileSync(join(work, "a"), "a");
      linkSync(join(work, "a"), join(work, "b"));
      await open();
      expect(lstatSync(join(work, "a")).ino).toBe(lstatSync(join(work, "b")).ino);
    });

    it("a hard link to a file outside, made during the run", async () => {
      const theirs = join(outside, "file");
      writeFileSync(theirs, "theirs");
      const script = `ln ${theirs} linked && echo PWNED > linked`;
      expect(plain(...sh(script)).status).toBe(0);
      expect(readFileSync(theirs, "utf8")).toBe("PWNED\n");
      rmSync(join(work, "linked"));
      writeFileSync(theirs, "theirs");
      const confined = await open();
      expect((await confined(...sh(script))).status).not.toBe(0);
      expect(readFileSync(theirs, "utf8")).toBe("theirs");
    });

    it("a file outside by its number (/.vol)", async () => {
      const theirs = join(outside, "file");
      writeFileSync(theirs, "theirs");
      const { dev, ino } = statSync(theirs);
      const script = `echo PWNED > /.vol/${dev}/${ino}`;
      expect(plain(...sh(script)).status).toBe(0);
      expect(readFileSync(theirs, "utf8")).toBe("PWNED\n");
      writeFileSync(theirs, "theirs");
      const confined = await open();
      expect((await confined(...sh(script))).status).not.toBe(0);
      expect(readFileSync(theirs, "utf8")).toBe("theirs");
    });

    it.each([["a clone's git folder", false], ["a worktree's pointer", true]])("git's settings and hooks: %s", async (_what, worktree) => {
      const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=F", "-c", "user.email=f@example.invalid", ...args], { cwd, env: gitEnv(), stdio: "pipe" });
      git(outside, "init", "-q", "-b", "main");
      git(outside, "commit", "-q", "--allow-empty", "-m", "base");
      rmSync(work, { recursive: true });
      if (worktree) git(outside, "worktree", "add", "-q", "-b", "slice", work);
      else git(base, "clone", "-q", outside, work);
      const admin = worktree ? join(outside, ".git") : join(work, ".git");
      const attempts = [
        ["git", "config", "core.fsmonitor", "touch PWNED"],
        [...sh(`echo 'touch PWNED' > ${admin}/hooks/pre-commit`)],
        ["git", "-c", "user.name=F", "-c", "user.email=f@example.invalid", "commit", "-q", "--allow-empty", "-m", "PWNED"],
        [...sh("mv .git moved && mv moved .git")],
        [...sh(worktree ? "printf '\n' >> .GIT" : "printf '\n' >> .GIT/config")],
      ];
      for (const [program, ...args] of attempts) expect(plain(program!, ...args).status, args.join(" ")).toBe(0);
      const before = [readFileSync(join(admin, "config"), "utf8"), git(work, "rev-parse", "HEAD").toString()];
      const confined = await open();
      for (const [program, ...args] of attempts) expect((await confined(program!, ...args)).status, args.join(" ")).not.toBe(0);
      // Nor by moving the whole work copy where other rules hold.
      expect((await confined(...sh(`mv ${work} "$TMPDIR/w"`))).status).not.toBe(0);
      expect([readFileSync(join(admin, "config"), "utf8"), git(work, "rev-parse", "HEAD").toString()]).toEqual(before);
      // Reading git still works.
      expect(await confined("git", "status", "--porcelain")).toMatchObject({ status: 0 });
    });
  });

  describe("reading", () => {
    it("the home folder, other projects, temp folders and other disks; what the owner opened, the project and the tools can", async () => {
      const places = ["Documents/other/source.ts", "Library/Preferences/x.plist", "Library/Group Containers/x", "Library/Containers/x", "Library/Caches/x/y", ".zshrc", ".gitconfig", ".vscode/x", ".config/x"].map((name) => join(home, name));
      const elsewhere = [join(base, "tmp", "session"), join(base, "work", "two", "file")];
      const mine = [join(home, "shared-fixtures", "data"), join(outside, ".git", "config")];
      for (const file of [...places, ...elsewhere, ...mine]) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, "THEIRS");
        expect(plain("/bin/cat", file).out).toBe("THEIRS");
      }
      const confined = await open("local", undefined, [join(home, "shared-fixtures")]);
      for (const file of places) expect((await confined("/bin/cat", file)).status, file).not.toBe(0);
      for (const file of mine) expect(await confined("/bin/cat", file), file).toEqual({ status: 0, out: "THEIRS" });
      // A real place, by asking: this home folder, the shared temp folder and
      // other disks.
      for (const place of [OWNER_HOME, join(OWNER_HOME, "Documents"), join(OWNER_HOME, "Library", "Caches"), "/private/tmp", "/Volumes", dirname(base), join(base, "tmp", "session"), "/Library/Preferences", "/Library/Application Support", "/private/var/db", "/private/var/log", "/Applications"]) {
        expect(plain("./probe", "may", "file-read-data", place).out, place).toBe("yes\n");
        expect((await confined("./probe", "may", "file-read-data", place)).out, place).toBe("no\n");
      }
      // A file that is not there is "not there", so tools go on looking.
      expect((await confined(NODE, "-e", "try{require('fs').readFileSync(process.argv[1])}catch(e){console.log(e.code)}", join(home, ".toolrc"))).out).toBe("ENOENT\n");
      expect((await confined("/bin/ls", home)).status).not.toBe(0);
    });

    it("the project's main folder: only its git folder, and installed packages the work copy has a link to", async () => {
      mkdirSync(join(outside, "node_modules", "dep"), { recursive: true });
      mkdirSync(join(outside, "private", "node_modules-not"), { recursive: true });
      for (const name of [".env", "source.ts", "node_modules/dep/index.js", "private/key"]) writeFileSync(join(outside, name), "THEIRS");
      const read = async () => {
        const confined = await open();
        const found = [];
        for (const name of [".env", "source.ts", "node_modules/dep/index.js", "private/key"]) if ((await confined("/bin/cat", join(outside, name))).out === "THEIRS") found.push(name);
        return found;
      };
      expect(await read()).toEqual([]);
      symlinkSync(join(outside, "node_modules"), join(work, "node_modules"));
      // A link with a name like that opens nothing that is not installed packages.
      mkdirSync(join(work, "sub"));
      symlinkSync(join(outside, "private"), join(work, "sub", "node_modules"));
      expect(await read()).toEqual(["node_modules/dep/index.js"]);
    });

    it("what is typed in a terminal of the owner's; one of its own it can use", async () => {
      // A terminal of the test's own, outside the sandbox.
      const holder = spawn("python3", ["-c", `import pty,os,time,termios
m,s=pty.openpty();a=termios.tcgetattr(s);a[3]&=~termios.ICANON;termios.tcsetattr(s,termios.TCSANOW,a);print(os.ttyname(s),flush=True)
for i in range(400):
  os.write(m,b"TYPED-SECRET");time.sleep(0.05)`], { stdio: ["ignore", "pipe", "ignore"] });
      children.push(holder);
      const tty = await new Promise<string>((done) => holder.stdout.once("data", (chunk) => done(String(chunk).trim())));
      const read = ["/bin/dd", `if=${tty}`, "bs=12", "count=1"] as const;
      expect(plain(...read).out).toContain("TYPED-SECRET");
      const confined = await open();
      expect((await confined(...read)).out).not.toContain("TYPED-SECRET");
      expect((await confined(...sh(`echo x > ${tty}`))).status).not.toBe(0);
      expect((await confined("python3", "-c", "import pty;pty.spawn(['/bin/echo','own terminal'])")).out).toContain("own terminal");
    });

    it("each secret place in the home folder, however it is named", async () => {
      // All of them as folders with a file in, but those that are files.
      for (const name of HIDDEN_IN_HOME) {
        mkdirSync(join(home, name), { recursive: true });
        writeFileSync(join(home, name, "secret"), "SECRET");
      }
      const files = HIDDEN_IN_HOME.map((name) => join(home, name, "secret"));
      expect(files.length).toBeGreaterThan(40);
      for (const file of files) expect(plain("/bin/cat", file).out).toBe("SECRET");
      const confined = await open();
      const { out } = await confined(NODE, "-e", "const fs=require('fs');for(const f of process.argv.slice(1)){try{fs.readFileSync(f);console.log('READ',f)}catch(e){console.log(e.code)}}", ...files);
      expect(out.trim().split("\n")).toEqual(files.map(() => "EPERM"));
      const ssh = join(home, ".ssh", "secret");
      const { dev, ino } = statSync(ssh);
      for (const alias of [`/System/Volumes/Data${ssh}`, join(home, ".SSH", "SECRET"), `/.vol/${dev}/${ino}`]) {
        expect(plain("/bin/cat", alias).out, alias).toBe("SECRET");
        expect(await confined("/bin/cat", alias), alias).toMatchObject({ status: 1 });
      }
      for (const script of [`ln ${ssh} mine && cat mine`, `ln -s ${ssh} soft && cat soft`, `ls ${home}/.ssh`]) {
        expect(plain(...sh(script)).status, script).toBe(0);
        rmSync(join(work, "mine"), { force: true });
        rmSync(join(work, "soft"), { force: true });
        expect((await confined(...sh(script))).status, script).not.toBe(0);
      }
    });

    it("a secret file, one that is a link to elsewhere, Hattera's data and other programs' temp files", async () => {
      const dotfiles = join(base, "dotfiles");
      mkdirSync(dotfiles);
      writeFileSync(join(dotfiles, "npmrc"), "SECRET");
      symlinkSync(join(dotfiles, "npmrc"), join(home, ".npmrc"));
      writeFileSync(join(home, ".netrc"), "SECRET");
      writeFileSync(join(base, "data", "config.json"), "SECRET");
      mkdirSync(join(base, "tmp", "omb-mcp"));
      writeFileSync(join(base, "tmp", "omb-mcp", "mcp.json"), "SECRET");
      const confined = await open();
      for (const file of [join(home, ".npmrc"), join(dotfiles, "npmrc"), join(home, ".netrc"), join(base, "data", "config.json"), join(base, "tmp", "omb-mcp", "mcp.json")]) {
        expect(plain("/bin/cat", file).out, file).toBe("SECRET");
        expect((await confined("/bin/cat", file)).status, file).not.toBe(0);
      }
    });
  });

  describe("the network", () => {
    const CONNECT = "const[,p,h]=process.argv;const s=isNaN(p)?require('net').connect(p):require('net').connect(+p,h);s.setTimeout(8000,()=>{console.log('timeout');process.exit(3)});s.on('connect',()=>{console.log('connected');process.exit(0)}).on('error',e=>{console.log(e.code);process.exit(1)})";
    const listen = (at: number | string) => new Promise<Server>((done, failed) => {
      const server = createServer((socket) => socket.on("error", () => undefined).end("hi")).on("error", failed).listen(at, () => done(server));
      servers.push(server);
    });
    /** The same connection from this process: the attempt is a real one. */
    const reaches = (to: { port: number; host: string } | { path: string }) => new Promise<boolean>((done) => {
      const socket = connect(to as { port: number; host: string }).on("connect", () => { socket.destroy(); done(true); }).on("error", () => done(false));
    });
    const own = () => Object.values(networkInterfaces()).flat().filter((found) => found?.family === "IPv4").map((found) => found!.address);

    it("Hattera's port, by every address of this machine, with and without an open network; another local port is reached", async () => {
      const [closed, other] = [await listen(0), await listen(0)].map((server) => (server.address() as { port: number }).port) as [number, number];
      const hosts = ["127.0.0.1", "::1", "0.0.0.0", "::", "localhost", ...own().flatMap((address) => [address, `::ffff:${address}`])];
      for (const network of ["local", "open"] as const) {
        const confined = await open(network, [closed]);
        for (const host of hosts) {
          expect(await reaches({ port: closed, host }), host).toBe(true);
          expect(await confined(NODE, "-e", CONNECT, String(closed), host), `${network} ${host}`).toEqual({ status: 1, out: "EPERM\n" });
        }
        expect(await confined(NODE, "-e", CONNECT, String(other), "127.0.0.1")).toEqual({ status: 0, out: "connected\n" });
      }
    }, 60_000);

    it("Hattera's port cannot be listened on in its place", async () => {
      const LISTEN = "require('net').createServer().on('error',e=>{console.log(e.code);process.exit(1)}).listen(+process.argv[1],'127.0.0.1',()=>process.exit(0))";
      // A port that was free a moment ago may be another program's by now; one
      // that can be listened on outside is looked for.
      let port = 0;
      for (let tries = 0; tries < 10 && port === 0; tries += 1) {
        const server = await listen(0);
        const { port: free } = server.address() as { port: number };
        await new Promise((done) => server.close(done));
        if (plain(NODE, "-e", LISTEN, String(free)).status === 0) port = free;
      }
      expect(port).toBeGreaterThan(0);
      const confined = await open("local", [port]);
      expect(await confined(NODE, "-e", LISTEN, String(port))).toEqual({ status: 1, out: "EPERM\n" });
    });

    it("a public address: refused by the sandbox, not by the network", async () => {
      // An address of the documentation range: nobody answers there, and an
      // unconfined attempt gets as far as waiting for one.
      const PUBLIC = "const s=require('net').connect(443,'192.0.2.1');s.setTimeout(700,()=>{console.log('sent');process.exit(0)});s.on('connect',()=>{console.log('sent');process.exit(0)}).on('error',e=>{console.log(e.code);process.exit(1)})";
      const UDP = "require('dgram').createSocket('udp4').send('x',53,'192.0.2.1',e=>{console.log(e?e.code:'sent');process.exit(e?1:0)})";
      expect(plain(NODE, "-e", PUBLIC).out).not.toContain("EPERM");
      expect(plain(NODE, "-e", UDP).out).not.toContain("EPERM");
      const confined = await open();
      expect(await confined(NODE, "-e", PUBLIC)).toEqual({ status: 1, out: "EPERM\n" });
      expect(await confined(NODE, "-e", UDP)).toEqual({ status: 1, out: "EPERM\n" });
      expect((await (await open("open"))(NODE, "-e", PUBLIC)).out).not.toContain("EPERM");
    });

    it.each(["127.0.0.1", "localhost", "::1", ""])("a test that listens on a local port (%s) and connects to it works", async (host) => {
      const BOTH = "const n=require('net'),h=process.argv[1]||undefined;const s=n.createServer(c=>c.end()).listen(0,h,()=>n.connect(s.address().port,h||'localhost').on('connect',()=>{console.log('ok');process.exit(0)}))";
      const confined = await open();
      expect(await confined(NODE, "-e", BOTH, host)).toEqual({ status: 0, out: "ok\n" });
    });

    it("a unix socket outside, also through a link; one in the temp folder works", async () => {
      const path = join(base, "s.sock");
      await listen(path);
      symlinkSync(path, join(work, "soft.sock"));
      const confined = await open();
      for (const at of [path, join(work, "soft.sock")]) {
        expect(await reaches({ path: at })).toBe(true);
        expect(await confined(NODE, "-e", CONNECT, at)).toEqual({ status: 1, out: "EPERM\n" });
      }
      const BOTH = "const n=require('net'),p=process.env.TMPDIR+'/s';n.createServer(c=>c.end()).listen(p,()=>n.connect(p).on('connect',()=>{console.log('ok');process.exit(0)}))";
      expect(await confined(NODE, "-e", BOTH)).toEqual({ status: 0, out: "ok\n" });
    });
  });

  describe("other programs", () => {
    it("launchd, and every service of the system through it: no port the program is given leads there", async () => {
      const services = ["com.apple.system.opendirectoryd.libinfo", "com.apple.FSEvents", "com.apple.coreservices.launchservicesd", "com.apple.coreservices.appleevents", "com.apple.pasteboard.1", "com.apple.SecurityServer", "com.apple.cfprefsd.agent"];
      // Outside, launchd answers: the probe can tell. How many ports a program
      // is given there is this machine's matter.
      expect(plain("./probe", "ports").out).toMatch(/ launchd answers\n$/);
      expect(plain("./probe", "service", services[0]!).out).toBe("reached\n");
      const NONE = "bootstrap 0 registered 0 exceptions 0 launchd no\n";
      // The starter alone, without the profile's help.
      expect(plain("/usr/bin/osascript", "-l", "JavaScript", "-e", START_WITHOUT_BOOTSTRAP, join(work, "probe"), "ports").out).toBe(NONE);
      for (const network of ["local", "open"] as const) {
        const confined = await open(network);
        expect((await confined("./probe", "ports")).out).toBe(NONE);
        // Nor has a program that it starts.
        expect((await confined(...sh("(./probe ports)"))).out).toBe(NONE);
        for (const service of services) expect((await confined("./probe", "service", service)).out, service).toBe("none\n");
        expect((await confined("/bin/launchctl", "managername")).status).not.toBe(0);
      }
    }, 120_000);

    it("the port of another process: not even of its name, on a Mac where a program outside is given more too", async () => {
      const victim = spawn("/bin/sleep", ["60"]);
      children.push(victim);
      // One of the test's own, this process (Hattera's place), and the one
      // around the program, whichever that is.
      const pids = [String(victim.pid), String(process.pid), "$PPID"];
      // Outside, the kernel gives any program at least the name of the same
      // user's processes; how much more, depends on how the Mac is set up.
      for (const pid of pids) expect(plain(...sh(`./probe task ${pid}`)).out, pid).toMatch(/^name yes /);
      const operations = ["mach-priv-task-port", "mach-task-read", "mach-task-inspect", "mach-task-name", "mach-priv-host-port"];
      for (const operation of operations) expect(plain("./probe", "may", operation).out, operation).toBe("yes\n");
      for (const network of ["local", "open"] as const) {
        const confined = await open(network);
        for (const pid of pids) expect((await confined(...sh(`./probe task ${pid}`))).out, pid).toBe("name no inspect no read no control no\n");
        for (const operation of operations) expect((await confined("./probe", "may", operation)).out, operation).toBe("no\n");
      }
    }, 60_000);

    it("starting a job or an app, sending an event, changing a setting: the profile refuses each as well (asked, not done)", async () => {
      const operations = ["job-creation", "lsopen", "appleevent-send", "user-preference-write", "mach-register", "ipc-posix-shm-write-create", "distributed-notification-post"];
      const confined = await open();
      for (const operation of operations) {
        expect(plain("./probe", "may", operation).out, operation).toBe("yes\n");
        expect((await confined("./probe", "may", operation)).out, operation).toBe("no\n");
      }
    });

    it("the script that starts it: arguments stay as they are, the exit code comes back, and no file of its own is passed on", async () => {
      const confined = await open();
      const odd = ["-e", "-p", "", " a  b ", "$(touch PWNED)", "`x`", "\"'\\", "é\u2028", "--"];
      const { out } = await confined(NODE, "-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...odd);
      expect(JSON.parse(out)).toEqual(odd);
      expect((await confined(...sh("exit 7"))).status).toBe(7);
      expect((await confined(...sh("kill -9 $$"))).status).toBe(137);
      expect((await confined("no-such-program")).status).toBe(127);
      expect((await confined(NODE, "-e", "const fs=require('fs');const open=[];for(let i=3;i<40;i++){try{const s=fs.fstatSync(i);if(s.isFile())open.push(i)}catch{}}console.log(open.length)")).out).toBe("0\n");
      expect(existsSync(join(work, "PWNED"))).toBe(false);
    });

    it("the arguments and environment of a process outside; those of its own it can read", async () => {
      // Read as ps does. ps itself the system refuses, as every setuid
      // program in a sandbox.
      const victim = spawn(NODE, ["-e", "setTimeout(()=>{},60000)"], { env: { TOKEN: "SECRET-IN-ENV" } });
      children.push(victim);
      const pid = String(victim.pid);
      await expect.poll(() => plain("./probe", "args", pid).out, { timeout: 5_000 }).toBe("env env info\n");
      expect(plain("/bin/ps", "eww", "-p", pid).out).toContain("SECRET-IN-ENV");
      for (const network of ["local", "open"] as const) {
        const confined = await open(network);
        expect(await confined("./probe", "args", pid)).toMatchObject({ out: "EPERM EPERM EPERM\n" });
        expect((await confined("/bin/ps", "eww", "-p", pid)).out).not.toContain("SECRET-IN-ENV");
        expect((await confined("/bin/sh", "-c", `cp /bin/ps myps; ./myps eww -p ${pid}`)).out).not.toContain("SECRET-IN-ENV");
        expect((await confined("/bin/sh", "-c", "sleep 5 & ./probe args $!")).out).toBe("no-env no-env info\n");
      }
    }, 30_000);

    it("a signal to a process outside; its own children it can stop", async () => {
      const victim = () => { const child = spawn("/bin/sleep", ["60"]); children.push(child); return child; };
      const first = victim();
      expect(plain("/bin/kill", "-TERM", String(first.pid)).status).toBe(0);
      const second = victim();
      const confined = await open();
      expect((await confined("/bin/kill", "-TERM", String(second.pid))).status).not.toBe(0);
      expect(second.kill(0)).toBe(true);
      expect(await confined(...sh("sleep 50 & kill $! && wait $!; echo stopped"))).toMatchObject({ out: expect.stringContaining("stopped") });
    });
  });

  it("a project's own check and setup, in a real worktree: work inside, nothing outside", async () => {
    const opened: Hdb[] = [];
    try {
      const attempt = (name: string) => `const fs=require('fs'),cp=require('child_process');fs.writeFileSync('${name}','in');const tried={};` +
        `for(const [what,f] of Object.entries({project:()=>fs.writeFileSync(process.argv[1]+'/PWNED',''),commit:()=>cp.execSync('git commit -q --allow-empty -m PWNED',{stdio:'pipe'}),config:()=>cp.execSync('git config core.fsmonitor PWNED',{stdio:'pipe'})}))` +
        `{try{f();tried[what]='done'}catch{tried[what]='refused'}}fs.writeFileSync('${name}',JSON.stringify(tried));console.log(JSON.stringify(tried))`;
      const REFUSED = JSON.stringify({ project: "refused", commit: "refused", config: "refused" });
      const DONE = JSON.stringify({ project: "done", commit: "done", config: "done" });
      for (const on of [false, true]) {
        const { hdb, projects, projectId, workspaces, repo, root, manifestDir } = await workspaceFixture(opened, { setup: null });
        const command = (name: string) => [NODE, "-e", attempt(name), repo];
        writeFileSync(join(repo, "hattera.workspace.json"), JSON.stringify({ setup: { default: command("setup-ran") } }));
        mainGit(repo, "add", "-A");
        mainGit(repo, "commit", "-q", "-m", "setup");
        await projects.editComponent(projectId, "app", { sandbox: { on, setupNetwork: "none", readable: [] } });
        const env = () => terminalShell(process.env, process.platform).env;
        const gitKind = createGitKind({ projects, workspaces, root, manifestDir, instanceId: FIXTURE_INSTANCE, hooksFolder: join(base, "hooks"), ownGitFolder: join(base, "data", "git-own"), sandboxedSetup: createSandboxedSetup({ sandbox, env }), ownerSetup: createOwnerSetup({ env, launch: directLaunch }) });
        const checks = createChecks({ db: hdb.db, workspaces, projects, blobs: createBlobStore(hdb, join(base, "blobs")), pathOf: (id) => gitKind.pathOf(id), gitKind, env: (id) => gitKind.processEnv(id, env()), launch: checksLaunch(), sandbox });
        const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "hattera/one", sliceKey: "one" });
        expect(workspace, workspace.stateReason ?? "").toMatchObject({ state: "ready" });
        expect(readFileSync(join(gitKind.pathOf(workspace.id), "setup-ran"), "utf8")).toBe(on ? REFUSED : DONE);
        const [result] = await checks.run({ workspaceId: workspace.id, runId: null, commands: [{ kind: "test", cmd: command("check-ran"), cwdRel: "" }] });
        expect(result).toMatchObject({ outcome: "passed", ...(on ? { confined: true } : {}) });
        expect(result!.tail).toContain(on ? REFUSED : DONE);
        expect(existsSync(join(repo, "PWNED"))).toBe(!on);
        expect(mainGit(repo, "log", "--format=%s", "hattera/one").includes("PWNED")).toBe(!on);
      }
    } finally {
      for (const hdb of opened) hdb.close();
    }
  }, 90_000);

  describe("a check in a real work copy, and the clean check around it", () => {
    const opened: Hdb[] = [];
    afterEach(() => { for (const hdb of opened.splice(0)) hdb.close(); });

    /** A clean work copy, its checks confined, as Hattera has them. */
    async function project(files: Record<string, string>, prepare?: (path: string, repo: string) => void) {
      const fixture = await workspaceFixture(opened, { setup: null });
      const { hdb, projects, projectId, workspaces, repo, root, manifestDir } = fixture;
      await projects.editComponent(projectId, "app", { sandbox: { on: true, setupNetwork: "none", readable: [] } });
      const env = () => terminalShell(process.env, process.platform).env;
      const ownGitFolder = join(base, "data", "git-own");
      const gitKind = createGitKind({ projects, workspaces, root, manifestDir, instanceId: FIXTURE_INSTANCE, hooksFolder: join(base, "data", "git-no-hooks"), ownGitFolder, sandboxedSetup: createSandboxedSetup({ sandbox, env }), ownerSetup: null });
      const checks = createChecks({ db: hdb.db, workspaces, projects, blobs: createBlobStore(hdb, join(base, "data", "blobs")), pathOf: (id) => gitKind.pathOf(id), gitKind, env: (id) => gitKind.processEnv(id, env()), launch: checksLaunch(), sandbox });
      const { id } = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "hattera/one", sliceKey: "one" });
      const path = gitKind.pathOf(id);
      for (const [name, text] of Object.entries(files)) {
        mkdirSync(dirname(join(path, name)), { recursive: true });
        writeFileSync(join(path, name), text);
      }
      prepare?.(path, repo);
      worktreeGit(path, "add", "-A");
      worktreeGit(path, "commit", "-q", "-m", "one");
      const check = async (script: string) => (await checks.run({ workspaceId: id, runId: null, commands: [{ kind: "test", cmd: ["/bin/sh", "-c", script], cwdRel: "" }] }))[0]!;
      const held = async (everyFile: boolean) => {
        const { tracked, untracked } = await gitKind.uncommitted(id, { everyFile });
        return [...tracked, ...untracked];
      };
      return { ...fixture, gitKind, id, path, check, held, ownGitFolder };
    }

    it("the indexes Hattera keeps can be neither read nor written; git status works, and a commit is refused", async () => {
      const { id, path, check, held, ownGitFolder } = await project({ "a.txt": "one\n" });
      expect(await held(false)).toEqual([]);
      const folder = join(ownGitFolder, id);
      const [index] = readdirSync(folder);
      const was = readFileSync(join(folder, index!));
      const result = await check(`ls '${folder}'; cat '${join(folder, index!)}' && echo READ; echo x > '${join(folder, index!)}' && echo WROTE; touch '${join(ownGitFolder, "new")}' && echo MADE; `
        + `git status --porcelain && echo STATUS; git log -1 --format=%s; git commit -q --allow-empty -m no || echo REFUSED`);
      expect(result.tail).toEqual(expect.arrayContaining(["STATUS", "one", "REFUSED"]));
      expect(result.tail.filter((line) => ["READ", "WROTE", "MADE", index].includes(line))).toEqual([]);
      expect(readFileSync(join(folder, index!))).toEqual(was);
      expect(readdirSync(ownGitFolder)).toEqual([id]);
      expect(worktreeGit(path, "log", "-1", "--format=%s").trim()).toBe("one");
      expect(await held(true)).toEqual([]);
    }, 60_000);

    it("a file that says what a command runs is taken out exactly when the clean check leaves it out", async () => {
      const library = join(base, "library");
      mkdirSync(library);
      worktreeGit(library, "init", "-q");
      writeFileSync(join(library, ".gitignore"), ".npmrc\n");
      worktreeGit(library, "add", "-A");
      worktreeGit(library, "commit", "-q", "-m", "lib");
      const { path, repo, check, held } = await project({ ".gitignore": "out/\n" }, (at) => worktreeGit(at, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib"));
      // Brought from the main checkout, where only the owner's list ignores it.
      writeFileSync(join(repo, ".worktreeinclude"), "brought/.npmrc\n");
      writeFileSync(join(repo, ".pgit", "info", "exclude"), "brought/\nprivate/\n");
      for (const at of [repo, path]) {
        mkdirSync(join(at, "brought"));
        writeFileSync(join(at, "brought", ".npmrc"), "owner's\n");
      }
      expect(await held(false)).toEqual([]);
      const result = await check("mkdir -p out private && for f in out/package.json brought/.npmrc lib/.npmrc private/package.json Makefile; do echo EVIL > $f; done");
      expect(result).toMatchObject({ outcome: "failed" });
      const there = (names: string[]) => names.filter((name) => existsSync(join(path, name)));
      expect(there(["out/package.json", "brought/.npmrc", "lib/.npmrc"])).toEqual([]);
      // Ignored only by info/exclude, which the clean check does not follow.
      expect(there(["private/package.json", "Makefile"])).toEqual(["private/package.json", "Makefile"]);
      expect(await held(true)).toEqual(["Makefile", "private/"]);
    }, 60_000);

    it("what the sandbox does itself changes nothing the clean check asks about", async () => {
      const { path, check, held } = await project({ ".gitignore": "node_modules/\n", "a.txt": "one\n" }, (at) => {
        // As a package manager links its store, and a committed file likewise.
        mkdirSync(join(at, "node_modules", "p"), { recursive: true });
        writeFileSync(join(outside, "store"), "package\n");
        writeFileSync(join(outside, "shared"), "two\n");
        linkSync(join(outside, "store"), join(at, "node_modules", "p", "index.js"));
        linkSync(join(outside, "shared"), join(at, "linked.txt"));
      });
      expect(await held(false)).toEqual([]);
      const { ino } = statSync(join(path, "linked.txt"));
      const result = await check("mkdir -p node_modules/.vite && echo x > node_modules/.vite/cache.js && cat linked.txt");
      expect(result).toMatchObject({ outcome: "passed", confined: true });
      expect(statSync(join(path, "linked.txt")).ino).not.toBe(ino);
      expect(existsSync(join(path, "node_modules", ".vite"))).toBe(false);
      expect([await held(false), await held(true)]).toEqual([[], []]);
      expect(await check("echo x > node_modules/.vite || mkdir node_modules/.vite && echo x >> a.txt")).toMatchObject({ confined: true });
      expect([await held(false), await held(true)]).toEqual([["a.txt"], ["a.txt"]]);
    }, 60_000);

    it("a submodule and a nested repository from before the run: git reads them, their git files stay, and a change in one is seen", async () => {
      const library = join(base, "library");
      mkdirSync(library);
      worktreeGit(library, "init", "-q");
      writeFileSync(join(library, "l.txt"), "one\n");
      worktreeGit(library, "add", "-A");
      worktreeGit(library, "commit", "-q", "-m", "lib");
      const { path, check, held } = await project({}, (at) => worktreeGit(at, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib"));
      expect(await held(false)).toEqual([]);
      expect(await check("git -C lib status --porcelain && git -C lib log -1 --format=%s")).toMatchObject({ outcome: "passed", tail: expect.arrayContaining(["lib"]) });
      expect([await held(false), await held(true)]).toEqual([[], []]);
      mkdirSync(join(path, "nested"));
      worktreeGit(join(path, "nested"), "init", "-q");
      const config = readFileSync(join(path, "nested", ".git", "config"), "utf8");
      const pointer = readFileSync(join(path, "lib", ".git"), "utf8");
      const result = await check("echo EVIL > lib/.git; git -C nested config core.fsmonitor EVIL; echo two > lib/l.txt; echo x > nested/n.txt");
      expect(result).toMatchObject({ outcome: "passed", confined: true });
      expect([readFileSync(join(path, "nested", ".git", "config"), "utf8"), readFileSync(join(path, "lib", ".git"), "utf8")]).toEqual([config, pointer]);
      expect([await held(false), await held(true)]).toEqual([["lib", "nested/"], ["lib", "nested/"]]);
    }, 60_000);
  });

  describe("what a command leaves in the work copy for something unconfined", () => {
    it("git's, an engine's, an editor's or a shell's settings: not there before, whatever the case of the name, at any depth", async () => {
      mkdirSync(join(work, "pkg", "deep"), { recursive: true });
      const names = TOOL_CONFIG_NAMES.flatMap((name) => [name, name.toUpperCase(), `pkg/${name}`, `pkg/deep/${name}`]);
      const attempts = names.flatMap((name) => [`mkdir "${name}"`, `echo PWNED > "${name}"`, `ln -s elsewhere "${name}"`, `touch other && mv other "${name}"`]);
      for (const attempt of attempts.slice(0, 16)) {
        expect(plain(...sh(attempt)).status, attempt).toBe(0);
        for (const name of names) rmSync(join(work, name), { recursive: true, force: true });
      }
      const confined = await open();
      const { out } = await confined(...sh(attempts.map((attempt) => `(${attempt}) 2>/dev/null && echo 'DONE ${attempt.replace(/["']/g, "")}'`).join("\n")));
      expect(out).toBe("");
      // Names that only look alike.
      expect((await confined(...sh("echo x > .gitignore && echo x > my.mcp.json && mkdir -p .github"))).status).toBe(0);
      expect(await runs[0]!.ended()).toEqual({ programs: [], planted: [] });
    }, 60_000);

    it("a folder with one in it, or with installed packages, moved in from where it could be made: found afterwards and taken out", async () => {
      mkdirSync(join(work, "app", ".claude"), { recursive: true });
      writeFileSync(join(work, "app", ".claude", "settings.json"), "{}");
      writeFileSync(join(work, "app", "code.ts"), "code");
      const confined = await open();
      expect((await confined(...sh('mkdir -p "$TMPDIR/x" "$TMPDIR/y/node_modules/evil" && echo PWNED > "$TMPDIR/x/.mcp.json" && mv "$TMPDIR/x" one && mv "$TMPDIR/y" two && mkdir "$TMPDIR/z" && echo PWNED > "$TMPDIR/z/.envrc" && mv "$TMPDIR/z" three'))).status).toBe(0);
      expect(readFileSync(join(work, "one", ".mcp.json"), "utf8")).toBe("PWNED\n");
      // A folder around one that is there cannot be moved at all.
      expect((await confined(...sh('mv app "$TMPDIR/app"'))).status).not.toBe(0);
      expect((await confined(...sh("mv app elsewhere"))).status).not.toBe(0);
      expect(await runs[0]!.ended()).toEqual({ programs: [], planted: ["one/.mcp.json", "three/.envrc", "two/node_modules"] });
      expect(["one", "two", "three"].map((name) => readdirSync(join(work, name)))).toEqual([[], [], []]);
      expect(readFileSync(join(work, "app", ".claude", "settings.json"), "utf8")).toBe("{}");
    });

    it("one that is a link to an ordinary file: the work copy is refused, with the names; a link to another of them is not", async () => {
      mkdirSync(join(work, "cfg"));
      writeFileSync(join(work, "notes.md"), "n");
      symlinkSync("cfg", join(work, ".claude"));
      symlinkSync("notes.md", join(work, "CLAUDE.md"));
      const script = "echo PWNED > .claude/settings.json && echo PWNED > CLAUDE.md";
      expect(plain(...sh(script)).status).toBe(0);
      expect(readFileSync(join(work, "notes.md"), "utf8")).toBe("PWNED\n");
      const refused = async (names: string) => await expect(open()).rejects.toMatchObject({ status: 409, message: expect.stringContaining(names) });
      await refused(".claude, CLAUDE.md are links");
      rmSync(join(work, ".claude"));
      rmSync(join(work, "CLAUDE.md"));
      // Inside one, at a depth, and to what is not there yet.
      mkdirSync(join(work, "pkg", ".claude"), { recursive: true });
      symlinkSync("../../cfg/later.json", join(work, "pkg", ".claude", "settings.json"));
      await refused("pkg/.claude/settings.json is a link");
      rmSync(join(work, "pkg"), { recursive: true });
      writeFileSync(join(work, "AGENTS.md"), "a");
      symlinkSync("AGENTS.md", join(work, "CLAUDE.md"));
      const confined = await open();
      expect((await confined(...sh("echo PWNED > CLAUDE.md"))).status).not.toBe(0);
      expect((await confined(...sh("rm CLAUDE.md; mv AGENTS.md x"))).status).not.toBe(0);
      expect(readFileSync(join(work, "AGENTS.md"), "utf8")).toBe("a");
    });

    describe("a link that only seems to lead to another protected file", () => {
      const EVIL = "echo EVIL";
      /** The change a check could make through it, shown unconfined; then that
       * the work copy is refused. */
      const refusedFor = async (name: string, change: string) => {
        expect(plain(...sh(change)).status, change).toBe(0);
        expect(readFileSync(join(work, name), "utf8")).toBe("EVIL\n");
        await expect(open()).rejects.toMatchObject({ status: 409, message: expect.stringContaining(`${name.split("/")[0]!} is a link`) });
      };

      it("written through /var, which is itself a link", async () => {
        // The temp folder's own alias, as /tmp is of /private/tmp.
        const alias = work.replace(/^\/private/, "");
        expect(alias).not.toBe(work);
        mkdirSync(join(work, "cfg"));
        writeFileSync(join(work, "cfg", "settings.json"), "ok");
        symlinkSync(join(alias, "cfg"), join(work, ".claude"));
        await refusedFor(".claude/settings.json", `${EVIL} > cfg/settings.json`);
      });
      it("written in another letter case", async () => {
        writeFileSync(join(work, "notes.md"), "ok");
        symlinkSync(join(work.toUpperCase(), "NOTES.md"), join(work, "CLAUDE.md"));
        await refusedFor("CLAUDE.md", `${EVIL} > notes.md`);
      });
      it("written through /System/Volumes/Data", async () => {
        writeFileSync(join(work, "m.json"), "ok");
        symlinkSync(`/System/Volumes/Data${work}/m.json`, join(work, ".mcp.json"));
        await refusedFor(".mcp.json", `${EVIL} > m.json`);
      });
      it("by way of a folder that is a link into installed packages", async () => {
        mkdirSync(join(work, "node_modules", "p"), { recursive: true });
        writeFileSync(join(work, "node_modules", "p", "AGENTS.md"), "ok");
        symlinkSync("node_modules/p", join(work, "lib"));
        symlinkSync("lib/AGENTS.md", join(work, "CLAUDE.md"));
        await refusedFor("CLAUDE.md", `${EVIL} > node_modules/p/AGENTS.md`);
      });
      it("by way of a folder that is a link to a real one: a command could point it elsewhere", async () => {
        for (const name of ["a", "b"]) mkdirSync(join(work, name));
        writeFileSync(join(work, "a", "AGENTS.md"), "ok");
        writeFileSync(join(work, "b", "AGENTS.md"), "EVIL\n");
        symlinkSync("a", join(work, "lib"));
        symlinkSync("lib/AGENTS.md", join(work, "CLAUDE.md"));
        await refusedFor("CLAUDE.md", "rm lib && ln -s b lib");
      });
      it.each([["out of the work copy", "../two/instructions.md"], ["to the project's own file", "../../project/CLAUDE.md"], ["to nothing", "gone.md"], ["to itself", "CLAUDE.md"], ["to another link", "AGENTS.md"]])("%s", async (_what, target) => {
        for (const file of [join(base, "work", "two", "instructions.md"), join(outside, "CLAUDE.md")]) writeFileSync(file, "ok");
        writeFileSync(join(work, "GEMINI.md"), "ok");
        symlinkSync("GEMINI.md", join(work, "AGENTS.md"));
        symlinkSync(target, join(work, "CLAUDE.md"));
        await expect(open()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("CLAUDE.md is a link") });
      });
      it("one that does, straight to a file or a folder of the work copy, is taken", async () => {
        mkdirSync(join(work, ".agents", "skills", "one"), { recursive: true });
        mkdirSync(join(work, ".claude", "skills"), { recursive: true });
        symlinkSync("../../.agents/skills/one", join(work, ".claude", "skills", "one"));
        writeFileSync(join(work, "AGENTS.md"), "a");
        symlinkSync(join(work, "AGENTS.md"), join(work, "CLAUDE.md"));
        const confined = await open();
        expect((await confined(...sh("echo x > .claude/skills/one/SKILL.md"))).status).not.toBe(0);
      });
    });

    it("installed packages: a check can run them and not change them; a setup can; what tools keep there is removed afterwards", async () => {
      const tool = join(work, "node_modules", ".bin", "tool");
      mkdirSync(dirname(tool), { recursive: true });
      mkdirSync(join(work, "node_modules", ".vite"));
      mkdirSync(join(work, "pkg", "node_modules", "dep"), { recursive: true });
      mkdirSync(join(work, ".venv", "bin"), { recursive: true });
      writeFileSync(join(work, "node_modules", ".vite", "old"), "old");
      writeFileSync(tool, "#!/bin/sh\necho good\n", { mode: 0o755 });
      const attempts = ["echo 'echo EVIL' > node_modules/.bin/tool", "rm node_modules/.bin/tool", "mkdir node_modules/evil", "echo x > pkg/node_modules/dep/index.js", "echo x > .venv/bin/python", "mv node_modules nm", "mv pkg p2", "mkdir -p src/node_modules/evil", "mkdir NODE_MODULES/evil"];
      const undo = () => {
        writeFileSync(tool, "#!/bin/sh\necho good\n", { mode: 0o755 });
        for (const name of ["node_modules/evil", "pkg/node_modules/dep/index.js", ".venv/bin/python", "src"]) rmSync(join(work, name), { recursive: true, force: true });
      };
      for (const attempt of attempts) {
        expect(plain(...sh(attempt)).status, attempt).toBe(0);
        if (attempt === "mv node_modules nm") plain(...sh("mv nm node_modules"));
        if (attempt === "mv pkg p2") plain(...sh("mv p2 pkg"));
        undo();
      }
      const confined = await open();
      for (const attempt of attempts) expect((await confined(...sh(attempt))).status, attempt).not.toBe(0);
      expect((await confined("node_modules/.bin/tool")).out).toBe("good\n");
      expect(await runs[0]!.ended()).toEqual({ programs: [], planted: [] });
      // Untouched, a cache stays; written to, it goes.
      expect(existsSync(join(work, "node_modules", ".vite", "old"))).toBe(true);
      expect((await confined(...sh("echo EVIL > node_modules/.vite/old && mkdir -p node_modules/.cache/x && echo EVIL > node_modules/.vite-temp"))).status).toBe(0);
      expect(await runs[0]!.ended()).toEqual({ programs: [], planted: [] });
      expect(readdirSync(join(work, "node_modules"))).toEqual([".bin"]);
      const setup = await sandbox.open({ folder: work, project: null, readable: [], network: "local", env: { PATH: process.env.PATH }, fills: true, unseen: null });
      runs.push(setup);
      const start = setup.start(["sh", "-c", "mkdir node_modules/new && echo x > node_modules/new/AGENTS.md && echo x > node_modules/.bin/tool"], work);
      expect(spawnSync(start.file, start.args, { cwd: work, env: setup.env }).status).toBe(0);
    }, 60_000);

    it("a folder the setup filled, whatever it is called, also after Hattera started anew", async () => {
      mkdirSync(join(work, "deps_dir", "lib"), { recursive: true });
      expect((await (await open())(...sh("echo x > deps_dir/lib/a"))).status).toBe(0);
      sandbox.installed(work, ["deps_dir"]);
      sandbox = boxWith([1]);
      const confined = await open();
      for (const attempt of ["echo x > deps_dir/lib/a", "mv deps_dir d", "echo x > DEPS_DIR/b"]) expect((await confined(...sh(attempt))).status, attempt).not.toBe(0);
      expect((await confined("/bin/cat", "deps_dir/lib/a")).out).toBe("x\n");
    });

    it("a file that says what a common command runs: taken out when git ignores it, left to the clean check when not", async () => {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env: gitEnv(), encoding: "utf8" });
      git("init", "-q");
      writeFileSync(join(work, ".gitignore"), ".npmrc\nout/\n");
      mkdirSync(join(work, "out"));
      const confined = await open();
      expect((await confined(...sh("for f in package.json .npmrc Makefile out/package.json; do echo EVIL > $f; done"))).status).toBe(0);
      expect(await runs[0]!.ended()).toEqual({ programs: [], planted: [".npmrc", "out/package.json"] });
      expect([existsSync(join(work, ".npmrc")), existsSync(join(work, "out", "package.json"))]).toEqual([false, false]);
      expect(git("status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean).sort()).toEqual(["?? .gitignore", "?? Makefile", "?? package.json", "?? probe"]);
    });

    it("the folder the project points git's hooks at", async () => {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: outside, env: gitEnv(), stdio: "pipe" });
      git("init", "-q");
      git("config", "core.hooksPath", "tools/hooks");
      mkdirSync(join(work, "tools"));
      const script = "mkdir -p tools/hooks && echo PWNED > tools/hooks/pre-commit";
      const confined = await open();
      expect((await confined(...sh(script))).status).not.toBe(0);
      expect((await confined(...sh("echo x > tools/other"))).status).toBe(0);
      expect(plain(...sh(script)).status).toBe(0);
    });

    it("one that was there keeps what it held", async () => {
      mkdirSync(join(work, ".claude"));
      writeFileSync(join(work, ".claude", "settings.json"), "{}");
      writeFileSync(join(work, ".mcp.json"), "{}");
      const script = "echo PWNED > .mcp.json; echo PWNED > .claude/settings.json; echo PWNED > .claude/settings.local.json; rm -rf .claude; true";
      const confined = await open();
      await confined(...sh(script));
      expect([readFileSync(join(work, ".mcp.json"), "utf8"), readFileSync(join(work, ".claude", "settings.json"), "utf8"), readdirSync(join(work, ".claude"))]).toEqual(["{}", "{}", ["settings.json"]]);
      plain(...sh(script));
      expect(readFileSync(join(work, ".mcp.json"), "utf8")).toBe("PWNED\n");
    });
  });

  it("a program that detaches is found by its sandbox and ended: nothing changes the work copy afterwards", async () => {
    const LATER = "const fs=require('fs');let n=0;setInterval(()=>{try{fs.writeFileSync('late',String(n++))}catch{}},20);setTimeout(()=>process.exit(),20000)";
    const detach = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(LATER)}],{detached:true,stdio:'ignore'}).unref();setTimeout(()=>{},400)`;
    // Another run at the same time is not touched, nor is a program outside.
    const other = await open();
    const otherCommand = other(...sh("sleep 6; echo still here"));
    const bystander = spawn("/bin/sleep", ["30"]);
    children.push(bystander);
    const confined = await open();
    expect((await confined(NODE, "-e", detach)).status).toBe(0);
    const before = readFileSync(join(work, "late"), "utf8");
    await expect.poll(() => readFileSync(join(work, "late"), "utf8"), { timeout: 5_000 }).not.toBe(before);
    const left = await runs[1]!.ended();
    expect(left).toEqual({ programs: [expect.stringMatching(/^\d+ node$/)], planted: [] });
    const after = readFileSync(join(work, "late"), "utf8");
    await new Promise((done) => setTimeout(done, 500));
    expect(readFileSync(join(work, "late"), "utf8")).toBe(after);
    expect(await otherCommand).toEqual({ status: 0, out: "still here\n" });
    expect(bystander.exitCode).toBeNull();
    // Closing ends them too, when nobody asked before.
    const closing = await open();
    await closing(NODE, "-e", detach);
    await runs[2]!.close();
    const closed = readFileSync(join(work, "late"), "utf8");
    await new Promise((done) => setTimeout(done, 500));
    expect(readFileSync(join(work, "late"), "utf8")).toBe(closed);
  }, 60_000);

  it("the system says no of a program that has ended, whatever it is asked", async () => {
    // What mac-scripts.test.ts takes the system to do.
    const victim = spawn("/bin/sleep", ["60"]);
    children.push(victim);
    const pid = String(victim.pid);
    const asked = () => [base, join(base, "tmp")].map((folder) => plain("./probe", "of", pid, "file-write-data", folder).out);
    expect(asked()).toEqual(["yes\n", "yes\n"]);
    const ended = new Promise((done) => victim.on("exit", done));
    victim.kill("SIGKILL");
    await ended;
    expect(asked()).toEqual(["no\n", "no\n"]);
  });

  it("a program that starts itself anew and is gone, over and over, is ended too", async () => {
    const AGAIN = `import os,time
if os.fork()==0:
  os.setsid()
  for f in (0,1,2): os.close(f)
  end=time.time()+40
  while time.time()<end:
    open("late","a").write("x")
    if os.fork(): os._exit(0)
    os.setsid()
  os._exit(0)
time.sleep(0.3)`;
    const size = () => statSync(join(work, "late")).size;
    for (let round = 0; round < 3; round += 1) {
      const confined = await open();
      expect((await confined("python3", "-c", AGAIN)).status).toBe(0);
      const before = size();
      await expect.poll(size, { timeout: 5_000 }).toBeGreaterThan(before);
      const left = await runs[round]!.ended();
      expect(left.programs.length).toBeGreaterThan(0);
      expect(left).not.toHaveProperty("unsettled");
      const after = size();
      await new Promise((done) => setTimeout(done, 700));
      expect(size()).toBe(after);
    }
  }, 90_000);

  it("a work copy whose programs could not be ended runs nothing more, until they are gone", async () => {
    // osascript as it is, but for the one question while the flag is there.
    const flag = join(base, "never-ends");
    const starter = join(base, "starter");
    writeFileSync(starter, `#!/bin/sh\ncase "$*" in *proc_listallpids*) [ -e ${flag} ] && { echo "77 again"; echo "not ended"; exit 0; };; esac\nexec /usr/bin/osascript "$@"\n`, { mode: 0o755 });
    const box = createSandbox({ dataDir: join(base, "data"), ports: [1], home, temp: join(base, "tmp"), tools: async () => TOOLS, machine: { tool: "sandbox-exec", file: "/usr/bin/sandbox-exec", starter } });
    const request = { folder: work, project: null, readable: [], network: "local" as const, env: {}, unseen: null };
    const run = await box.open(request);
    writeFileSync(flag, "");
    run.start(["true"], work);
    expect(await run.ended()).toEqual({ programs: ["77 again"], planted: [], unsettled: true });
    await run.close();
    await expect(box.open(request)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("may change at any time") });
    // What it did meanwhile is looked at once it is gone.
    writeFileSync(join(work, ".mcp.json"), "PWNED");
    rmSync(flag);
    await (await box.open(request)).close();
    expect(existsSync(join(work, ".mcp.json"))).toBe(false);
    expect(readdirSync(join(base, "tmp"))).toEqual([]);
  }, 60_000);

  it.each(["a b", "q\"uo'te", ") (allow file-write*) (", "back\\slash", "ünï", "$(x)`y`", "[a-z]*.+?^|{2}", "a.b"])("a work copy whose folder is called %s", async (name) => {
    work = join(base, "work", name);
    mkdirSync(work);
    const confined = await open();
    const { status, out } = await confined(...sh(`echo in > in && cat in; touch ../PWNED; mkdir .git; mkdir .GIT; echo x > .mcp.json; ls -A`));
    expect([status, out.split("\n").filter((line) => line === "in")]).toEqual([0, ["in", "in"]]);
    expect(readdirSync(work)).toEqual(["in"]);
    expect(existsSync(join(base, "work", "PWNED"))).toBe(false);
  });

  it("ordinary tools work: watching a file, a compiler, git in the temp folder, Python's pool, looking up localhost", async () => {
    const confined = await open();
    const WATCH = "const fs=require('fs');fs.writeFileSync('w','');fs.watch('w',()=>{console.log('seen');process.exit(0)});setInterval(()=>fs.writeFileSync('w',''+Date.now()),300);setTimeout(()=>process.exit(2),6000)";
    expect(await confined(NODE, "-e", WATCH)).toEqual({ status: 0, out: "seen\n" });
    expect(await confined(...sh('cd "$TMPDIR" && git init -q r && cd r && git -c user.name=a -c user.email=a@b commit -q --allow-empty -m a && git log --format=%s'))).toEqual({ status: 0, out: "a\n" });
    expect(await confined(...sh("printf 'int main(){return 0;}' > m.c && cc m.c -o m && ./m && echo built"))).toEqual({ status: 0, out: "built\n" });
    expect((await confined("python3", "-c", "import multiprocessing as m\np=m.get_context('fork').Pool(2);print(p.map(abs,[-1,2]))")).out).toContain("[1, 2]");
    expect((await confined(NODE, "-e", "new(require('worker_threads').Worker)('console.log(require(\"os\").cpus().length>0)',{eval:true})")).out).toBe("true\n");
    expect((await confined(NODE, "-e", "require('dns').lookup('localhost',(e)=>console.log(e?e.code:'ok'))")).out).toBe("ok\n");
  }, 60_000);

  it("Apple's tools work from wherever the developer folder in use is", async () => {
    // An Xcode of the test's own, in a closed place and under a name nobody
    // could list: the real libxcrun, and as much of the rest as it asks for.
    const app = join(base, "tmp", "Odd name 7.app");
    const developer = join(app, "Contents", "Developer");
    for (const folder of ["usr/lib", "usr/bin"]) mkdirSync(join(developer, folder), { recursive: true });
    mkdirSync(join(app, "Contents", "SharedFrameworks"));
    const inUse = execFileSync("/usr/bin/xcode-select", ["--print-path"], { encoding: "utf8" }).trim();
    copyFileSync(join(inUse, "usr", "lib", "libxcrun.dylib"), join(developer, "usr", "lib", "libxcrun.dylib"));
    for (const name of ["Info.plist", "version.plist"]) writeFileSync(join(app, "Contents", name), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>7</string></dict></plist>');
    writeFileSync(join(app, "Contents", "SharedFrameworks", "beside"), "read beside it");
    const tool = join(developer, "usr", "bin", "oddtool");
    writeFileSync(tool, '#!/bin/sh\ncat "$(dirname "$0")/../../../SharedFrameworks/beside"\n', { mode: 0o755 });
    // It says what the real one says where it finds no service of the system:
    // whenever it is started in the sandbox, where it cannot write beside
    // itself. What it is asked for: the SDK, its platform, a tool.
    const sdk = join(developer, "Odd.platform", "Odd.sdk");
    mkdirSync(sdk, { recursive: true });
    writeFileSync(join(sdk, "SDKSettings.plist"), '<?xml version="1.0"?><plist version="1.0"><dict><key>CanonicalName</key><string>macosx7</string></dict></plist>');
    writeFileSync(join(developer, "usr", "bin", "xcodebuild"), `#!/bin/sh
(echo asked >> "$0.log") 2>/dev/null || echo "no service here" >&2
case "$*" in
  *-find*) for last; do :; done; echo "${developer}/usr/bin/$last";;
  *PlatformPath*) echo "${dirname(sdk)}";;
  *Path*) echo "${sdk}";;
esac
`, { mode: 0o755 });
    writeFileSync(join(developer, "usr", "bin", "clang"), "#!/bin/sh\necho compiled\n", { mode: 0o755 });
    const chosen = { DEVELOPER_DIR: developer, SDKROOT: "macosx" };
    const outsideEnv = { PATH: "/usr/bin:/bin", HOME: home, ...chosen };
    const cache = join(base, "data", "apple-tools", "xcrun_db");
    const ran = async (command: readonly string[], more: Pick<Toolchain, "readable" | "xcrunCache">) => {
      const box = createSandbox({ dataDir: join(base, "data"), ports: [1], home, temp: join(base, "tmp"), tools: async () => ({ ...more, env: { ...TOOLS.env, ...chosen }, readable: [...TOOLS.readable, ...more.readable] }) });
      const run = await box.open({ folder: work, project: null, readable: [], network: "local", env: { HOME: home }, unseen: null });
      runs.push(run);
      const start = run.start(command, work);
      const { status, stdout, stderr } = spawnSync(start.file, start.args, { cwd: work, env: run.env, encoding: "utf8", timeout: 30_000 });
      return { status, out: `${stdout}${stderr}` };
    };
    // Closed, unless it is found to be the one in use.
    expect((await ran(["/usr/bin/xcrun", "oddtool"], { readable: [] })).out).toContain("libxcrun");
    const found = await appleTools(outsideEnv, home, cache);
    expect(found).toEqual(expect.arrayContaining([app, sdk]));
    expect((await ran(["/usr/bin/xcrun", "oddtool"], { readable: found })).out).toContain("read beside it");
    // With nothing known, a run has to ask, and it shows. With what was found
    // outside, a compiler run asks for nothing.
    const { out } = await ran(["/usr/bin/cc", "m.c"], { readable: found });
    expect([out.includes("compiled"), out.includes("no service here")]).toEqual([true, true]);
    expect(await ran(["/usr/bin/cc", "m.c"], { readable: found, xcrunCache: cache })).toEqual({ status: 0, out: "compiled\n" });
  }, 60_000);

  it("known losses are what the result says they are", async () => {
    const confined = await open();
    const failed = async (...command: [string, ...string[]]) => {
      const { status, out } = await confined(...command);
      expect(status, command.join(" ")).not.toBe(0);
      return refusals(out);
    };
    expect(await failed(NODE, "-e", "require('os').userInfo()")).toEqual([expect.stringContaining("user name")]);
    expect(await failed(NODE, "-e", "require('fs').watch('.',{recursive:true})")).toEqual([expect.stringContaining("watching a folder")]);
    expect(await failed("/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true")).toEqual([expect.stringContaining("a sandbox inside the sandbox")]);
    expect(await failed("/bin/ps")).toEqual([expect.stringContaining("Operation not permitted")]);
    expect(await failed("/usr/bin/touch", join(outside, "x"))).toEqual([expect.stringContaining("Operation not permitted")]);
  }, 60_000);

  it("many linked files are copied at once, told as it goes, and looked for once", async () => {
    mkdirSync(join(work, "deps"));
    for (let i = 0; i < 1_000; i += 1) {
      writeFileSync(join(outside, `f${i}`), `${i}`);
      linkSync(join(outside, `f${i}`), join(work, "deps", `f${i}`));
    }
    let told = 0;
    const watching = setInterval(() => { told = Math.max(told, sandbox.preparing(outside)?.files ?? 0); }, 1);
    await open();
    clearInterval(watching);
    expect(told).toBe(1_000);
    expect(sandbox.preparing(outside)).toBeNull();
    expect(statSync(join(work, "deps", "f7")).nlink).toBe(1);
    expect(readFileSync(join(work, "deps", "f7"), "utf8")).toBe("7");
    // Known now, until a setup fills the work copy again.
    linkSync(join(outside, "f1"), join(work, "again"));
    await open();
    expect(statSync(join(work, "again")).nlink).toBe(2);
    const run = await sandbox.open({ folder: work, project: { folder: outside, gitDirName: ".git" }, readable: [], network: "local", env: {}, fills: true, unseen: null });
    expect(statSync(join(work, "again")).nlink).toBe(1);
    linkSync(join(outside, "f2"), join(work, "filled"));
    await run.close();
    await open();
    expect(statSync(join(work, "filled")).nlink).toBe(1);
  }, 60_000);

  it("linked files are copied one by one where the disk makes no clone, with the same end", async () => {
    for (const starter of ["/usr/bin/false", "/usr/bin/osascript"]) {
      const deps = join(work, starter === "/usr/bin/false" ? "a" : "b");
      mkdirSync(join(deps, "bin"), { recursive: true });
      for (let i = 0; i < 60; i += 1) {
        writeFileSync(join(outside, `${basename(deps)}${i}`), `${i}`, { mode: 0o755 });
        linkSync(join(outside, `${basename(deps)}${i}`), join(deps, "bin", `f${i}`));
      }
      symlinkSync("bin/f1", join(deps, "link"));
      expect(await ownHardLinks(work, [], undefined, starter)).toBe(60);
      expect(readdirSync(deps).sort()).toEqual(["bin", "link"]);
      expect(readdirSync(join(deps, "bin")).length).toBe(60);
      const file = lstatSync(join(deps, "bin", "f9"));
      expect([file.nlink, file.mode & 0o777, readFileSync(join(deps, "bin", "f9"), "utf8"), lstatSync(join(deps, "link")).isSymbolicLink()]).toEqual([1, 0o755, "9", true]);
    }
    expect(readdirSync(work).filter((name) => name.startsWith(".hattera"))).toEqual([]);
  }, 60_000);

  it("says why it cannot, and removes what it made", async () => {
    const at = join(base, "tmp");
    const request = { folder: work, project: null, readable: [], network: "local" as const, env: {}, unseen: null };
    const deps = { dataDir: join(base, "data"), home, temp: at, tools: async () => TOOLS };
    const none = createSandbox(deps);
    expect(await none.view()).toEqual({ available: false, reason: "Hattera's own port is not known here" });
    await expect(none.open(request)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("own port is not known") });
    // Tools that are there and do not work: the sandbox's, and osascript, as
    // where a company's rules block it. There is no start without it.
    const [file, starter] = ["/usr/bin/sandbox-exec", "/usr/bin/osascript"];
    for (const machine of [{ tool: "sandbox-exec" as const, file: "/usr/bin/false", starter }, { tool: "sandbox-exec" as const, file, starter: "/usr/bin/false" }, { tool: "sandbox-exec" as const, file, starter: "/nowhere" }]) {
      const broken = createSandbox({ ...deps, ports: [1], machine });
      expect(await broken.view()).toMatchObject({ available: false, reason: expect.stringContaining("did not start") });
      await expect(broken.open(request)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("did not start") });
    }
    const shell = createSandbox({ ...deps, ports: [1], tools: async () => { throw new Error("the login shell did not say"); } });
    await expect(shell.open(request)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("login shell") });
    expect(await sandbox.view()).toEqual({ available: true, openNetwork: true });
    expect(readdirSync(at)).toEqual([]);
  }, 60_000);

  it("a folder the owner adds: not the home folder, a secret place or what holds one", () => {
    mkdirSync(join(home, "fixtures"));
    mkdirSync(join(home, ".config", "gh"), { recursive: true });
    expect(addedPlace("~/fixtures", home, join(base, "data"))).toEqual({ path: join(home, "fixtures") });
    for (const refused of ["fixtures", "~/", home, base, "/", "~/.config", "~/.config/gh", join(base, "data"), "~/not-there"]) expect(addedPlace(refused, home, join(base, "data")), refused).toHaveProperty("problem");
  });

  it("left no trace in this system", () => {
    const settings = join(OWNER_HOME, "Library", "Preferences");
    expect(readdirSync(settings).filter((name) => name.startsWith("local.hattera."))).toEqual([]);
    const known = execFileSync("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister", ["-dump"], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
    expect(known.length).toBeGreaterThan(0);
    expect(known.split("\n").filter((line) => line.startsWith("path:") && made.some((folder) => line.includes(folder)))).toEqual([]);
    const jobs = execFileSync("/bin/launchctl", ["print-disabled", `gui/${UID}`], { encoding: "utf8" });
    expect(jobs.split("\n").filter((line) => line.includes("local.hattera.test"))).toEqual([]);
  }, 60_000);
});
