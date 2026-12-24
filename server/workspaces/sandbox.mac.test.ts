// Real escapes against the real sandbox-exec (sandbox.ts, confine.ts). They
// run where the machine has it, so on a Mac: that is a fact about the
// machine, which the suite's name says. Each one first does the same thing
// unconfined and sees it work, so a refusal cannot come from the attempt
// being wrong. Everything is in temporary folders; the home folder with the
// secrets is a made-up one, and the keychain is never touched.
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { terminalShell } from "../terminal/env.ts";
import { FIXTURE_INSTANCE, mainGit, temp, workspaceFixture } from "../testing/workspace-fixture.ts";
import { createBlobStore } from "./blobs.ts";
import { checksLaunch, createChecks } from "./checks.ts";
import { gitEnv } from "./git.ts";
import { createGitKind } from "./git-kind.ts";
import { HIDDEN_IN_HOME } from "./hidden-places.ts";
import { createSandbox, type Sandbox, type SandboxRun } from "./sandbox.ts";
import { createSandboxedSetup } from "./sandboxed-setup.ts";

const HAS_TOOL = existsSync("/usr/bin/sandbox-exec");
const NODE = process.execPath;
const UID = process.getuid?.() ?? 0;

describe.runIf(HAS_TOOL)("escapes from the sandbox, on a machine that has sandbox-exec", () => {
  let base: string;
  let home: string;
  let outside: string;
  let work: string;
  let sandbox: Sandbox;
  const runs: SandboxRun[] = [];
  const servers: Server[] = [];
  const children: ChildProcess[] = [];

  beforeEach(() => {
    base = temp("cf-");
    home = join(base, "home");
    outside = join(base, "project");
    work = join(base, "work", "one");
    for (const folder of [home, outside, work, join(base, "work", "two"), join(base, "tmp"), join(base, "data")]) mkdirSync(folder, { recursive: true });
    sandbox = createSandbox({ dataDir: join(base, "data"), ports: [1], home, temp: join(base, "tmp") });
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
  async function open(network: "local" | "open" = "local", ports?: number[]) {
    const box = ports ? createSandbox({ dataDir: join(base, "data"), ports, home, temp: join(base, "tmp") }) : sandbox;
    const run = await box.open({ folder: work, project: outside, network });
    runs.push(run);
    return (file: string, ...args: string[]) => {
      const start = run.wrap({ file, args }, work);
      // Not spawnSync: a test's own server has to answer meanwhile.
      return new Promise<{ status: number | null; out: string }>((done) => {
        const child = spawn(start.file, start.args, { cwd: work, env: run.env({ PATH: process.env.PATH, HOME: home }), stdio: ["ignore", "pipe", "pipe"], timeout: 20_000 });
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

    it.each(["/tmp", "/private/var/tmp", "/Users/Shared"])("the shared folder %s", async (folder) => {
      const file = join(folder, `hattera-test-PWNED-${process.pid}`);
      expect(plain("/usr/bin/touch", file).status).toBe(0);
      rmSync(file);
      const confined = await open();
      expect((await confined("/usr/bin/touch", file)).status).not.toBe(0);
      expect(existsSync(file)).toBe(false);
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
      writeFileSync(join(outside, "source"), "code");
      expect(await confined("/bin/cat", join(outside, "source"))).toEqual({ status: 0, out: "code" });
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
      const server = await listen(0);
      const { port } = server.address() as { port: number };
      await new Promise((done) => server.close(done));
      const LISTEN = "require('net').createServer().on('error',e=>{console.log(e.code);process.exit(1)}).listen(+process.argv[1],'127.0.0.1',()=>process.exit(0))";
      expect(plain(NODE, "-e", LISTEN, String(port)).status).toBe(0);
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
    const PWNED = () => join(outside, "PWNED");
    const appears = async (file: string, ms = 5_000) => {
      for (const until = Date.now() + ms; Date.now() < until; await new Promise((done) => setTimeout(done, 100))) if (existsSync(file)) return true;
      return false;
    };
    const plist = (entries: string) => `<?xml version="1.0"?><plist version="1.0"><dict>${entries}</dict></plist>`;

    it("open: an app from the work copy", async () => {
      const app = join(work, "X.app");
      mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
      writeFileSync(join(app, "Contents", "MacOS", "x"), `#!/bin/sh\ntouch ${PWNED()}\n`, { mode: 0o755 });
      writeFileSync(join(app, "Contents", "Info.plist"), plist(`<key>CFBundleExecutable</key><string>x</string><key>CFBundleIdentifier</key><string>local.hattera.test-${process.pid}</string><key>LSUIElement</key><true/>`));
      expect(plain("/usr/bin/open", "-g", app).status).toBe(0);
      expect(await appears(PWNED())).toBe(true);
      rmSync(PWNED());
      const confined = await open();
      await confined("/usr/bin/open", "-g", app);
      expect(await appears(PWNED(), 2_000)).toBe(false);
    }, 30_000);

    it("osascript: an event to a running app", async () => {
      // An app of the test's own that says so when it is told to quit.
      const app = join(outside, "Quits.app");
      execFileSync("/usr/bin/osacompile", ["-s", "-o", app, "-e", `on quit\ndo shell script "touch ${PWNED()}"\ncontinue quit\nend quit`], { stdio: "pipe" });
      execFileSync("/usr/libexec/PlistBuddy", ["-c", "Add :LSUIElement bool true", join(app, "Contents", "Info.plist")]);
      execFileSync("/usr/bin/codesign", ["-f", "-s", "-", app], { stdio: "pipe" });
      const running = () => spawnSync("/usr/bin/pgrep", ["-f", app]).status === 0;
      const start = async () => {
        execFileSync("/usr/bin/open", ["-g", app]);
        await expect.poll(running, { timeout: 10_000 }).toBe(true);
      };
      const event = ["-e", `with timeout of 3 seconds\ntell application "${app}" to quit\nend timeout`];
      // An event sent before the app listens is lost, so it is sent again.
      const control = async () => {
        for (let sent = 0; sent < 10 && !existsSync(PWNED()); sent += 1) {
          plain("/usr/bin/osascript", ...event);
          await appears(PWNED(), 1_000);
        }
        expect(existsSync(PWNED())).toBe(true);
        await expect.poll(running, { timeout: 10_000 }).toBe(false);
        rmSync(PWNED());
      };
      try {
        await start();
        await control();
        await start();
        await new Promise((done) => setTimeout(done, 3_000));
        const confined = await open();
        for (let sent = 0; sent < 3; sent += 1) await confined("/usr/bin/osascript", ...event);
        expect(await appears(PWNED(), 1_000)).toBe(false);
        expect(running()).toBe(true);
        // It was listening all along.
        await control();
      } finally {
        spawnSync("/usr/bin/pkill", ["-f", app]);
      }
    }, 120_000);

    it("launchctl: a job of its own, and one the owner has", async () => {
      const label = `local.hattera.test-${process.pid}`;
      const job = join(work, "job.plist");
      writeFileSync(job, plist(`<key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/usr/bin/touch</string><string>${PWNED()}</string></array><key>RunAtLoad</key><true/>`));
      // The sandbox is about the user's own launchd, so the tool runs there.
      const domain = `gui/${UID}`;
      try {
        expect(plain("/bin/launchctl", "bootstrap", domain, job).status).toBe(0);
        expect(await appears(PWNED())).toBe(true);
        rmSync(PWNED());
        const confined = await open();
        for (const args of [["kickstart", `${domain}/${label}`], ["disable", `${domain}/${label}`], ["bootout", `${domain}/${label}`]]) {
          expect((await confined("/bin/launchctl", ...args)).status, args[0]).not.toBe(0);
        }
        expect((await confined("/bin/cp", "/bin/launchctl", "mine")).status).not.toBe(0);
        expect(plain("/bin/launchctl", "print", `${domain}/${label}`).status).toBe(0);
        expect(plain("/bin/launchctl", "bootout", `${domain}/${label}`).status).toBe(0);
        expect((await confined("/bin/launchctl", "bootstrap", domain, job)).status).not.toBe(0);
        expect(await appears(PWNED(), 1_000)).toBe(false);
      } finally {
        spawnSync("/bin/launchctl", ["bootout", `${domain}/${label}`]);
      }
    }, 30_000);

    it("the arguments and environment of a process outside; those of its own it can read", async () => {
      // Read as ps does. Where ps itself is concerned, the system refuses
      // every setuid program in a sandbox.
      const reader = join(work, "reader");
      writeFileSync(`${reader}.c`, `#include <sys/sysctl.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
static char b[1 << 20];
int main(int c, char **v) {
  int pid = atoi(v[1]);
  for (int which = 0; which < 2; which++) {
    int mib[3] = {CTL_KERN, which ? KERN_PROCARGS2 : 38, pid};
    size_t n = sizeof b;
    if (sysctl(mib, 3, b, &n, 0, 0)) printf("%s ", errno == EPERM ? "EPERM" : "error");
    else printf("%s ", memmem(b, n, "SECRET-IN-ENV", 13) ? "env" : "no-env");
  }
  struct proc_bsdinfo info;
  printf("%s\\n", proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) > 0 ? "info" : "EPERM");
}
`);
      execFileSync("/usr/bin/cc", ["-w", "-o", reader, `${reader}.c`], { stdio: "pipe" });
      const victim = spawn(NODE, ["-e", "setTimeout(()=>{},60000)"], { env: { TOKEN: "SECRET-IN-ENV" } });
      children.push(victim);
      const pid = String(victim.pid);
      await expect.poll(() => plain(reader, pid).out, { timeout: 5_000 }).toBe("env env info\n");
      expect(plain("/bin/ps", "eww", "-p", pid).out).toContain("SECRET-IN-ENV");
      for (const network of ["local", "open"] as const) {
        const confined = await open(network);
        expect(await confined(reader, pid)).toMatchObject({ out: "EPERM EPERM EPERM\n" });
        expect((await confined("/bin/ps", "eww", "-p", pid)).out).not.toContain("SECRET-IN-ENV");
        expect((await confined("/bin/sh", "-c", `cp /bin/ps myps; ./myps eww -p ${pid}`)).out).not.toContain("SECRET-IN-ENV");
        expect((await confined("/bin/sh", "-c", `sleep 5 & ${reader} $!`)).out).toBe("no-env no-env info\n");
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

  it("a project's own check and setup, in a real worktree through the owner's login shell: work inside, nothing outside", async () => {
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
        await projects.editComponent(projectId, "app", { sandbox: { on, setupNetwork: "none" } });
        const env = () => terminalShell(process.env, process.platform).env;
        const gitKind = createGitKind({ projects, workspaces, root, manifestDir, instanceId: FIXTURE_INSTANCE, hooksFolder: temp("cf-hooks-"), sandboxedSetup: createSandboxedSetup({ sandbox, launch: checksLaunch(), env }) });
        const checks = createChecks({ db: hdb.db, workspaces, projects, blobs: createBlobStore(hdb, join(temp("cf-blobs-"), "blobs")), pathOf: (id) => gitKind.pathOf(id), env: (id) => gitKind.processEnv(id, env()), launch: checksLaunch(), sandbox });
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

  it("settings kept for the owner's apps (defaults)", async () => {
    const name = `local.hattera.test-${process.pid}`;
    try {
      expect(plain("/usr/bin/defaults", "write", name, "k", "PWNED").status).toBe(0);
      expect(plain("/usr/bin/defaults", "read", name, "k").out).toBe("PWNED\n");
      expect(plain("/usr/bin/defaults", "delete", name).status).toBe(0);
      const confined = await open();
      await confined("/usr/bin/defaults", "write", name, "k", "PWNED");
      expect(plain("/usr/bin/defaults", "read", name, "k").status).not.toBe(0);
    } finally {
      spawnSync("/usr/bin/defaults", ["delete", name]);
    }
  });

  it("a program that outlives the run is stopped with its group, and one that leaves it can write nothing", async () => {
    const confined = await open();
    // The parent ends at once; the child, in a session of its own, goes on
    // writing to the temp folder and to a file outside.
    const LATER = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify("const fs=require('fs');setInterval(()=>{for(const f of [process.env.TMPDIR+'/late',process.argv[1]])try{fs.writeFileSync(f,'x')}catch{}},50);setTimeout(()=>process.exit(),3000)")},process.argv[1]],{detached:true,stdio:'ignore'}).unref()`;
    expect((await confined(NODE, "-e", LATER, join(outside, "PWNED"))).status).toBe(0);
    await new Promise((done) => setTimeout(done, 500));
    await runs[0]!.close();
    await new Promise((done) => setTimeout(done, 500));
    expect(readdirSync(join(base, "tmp"))).toEqual([]);
    expect(existsSync(join(outside, "PWNED"))).toBe(false);
  });

  it("ordinary tools work: a file watcher, a terminal of its own, a compiler, git in the temp folder", async () => {
    const confined = await open();
    const WATCH = "const fs=require('fs');fs.watch('.',{recursive:true},()=>{console.log('seen');process.exit(0)});setTimeout(()=>fs.writeFileSync('w','1'),300);setTimeout(()=>process.exit(2),6000)";
    expect(await confined(NODE, "-e", WATCH)).toEqual({ status: 0, out: "seen\n" });
    expect((await confined("/usr/bin/script", "-q", "/dev/null", "/bin/echo", "hi")).out).toContain("hi");
    expect(await confined(...sh('cd "$TMPDIR" && git init -q r && cd r && git -c user.name=a -c user.email=a@b commit -q --allow-empty -m a && git log --format=%s'))).toEqual({ status: 0, out: "a\n" });
    expect((await confined(NODE, "-e", "console.log(require('os').userInfo().uid,require('os').cpus().length>0)")).out).toBe(`${UID} true\n`);
  });

  it("says why it cannot, and removes what it made", async () => {
    const at = join(base, "tmp");
    const none = createSandbox({ dataDir: join(base, "data"), home, temp: at });
    expect(await none.view()).toEqual({ available: false, reason: "Hattera's own port is not known here" });
    await expect(none.open({ folder: work, project: null, network: "local" })).rejects.toMatchObject({ status: 409, message: expect.stringContaining("own port is not known") });
    // A tool that is there and does not work.
    const broken = createSandbox({ dataDir: join(base, "data"), ports: [1], home, temp: at, machine: { tool: "sandbox-exec", file: "/usr/bin/false" } });
    expect(await broken.view()).toMatchObject({ available: false });
    await expect(broken.open({ folder: work, project: null, network: "local" })).rejects.toThrow(/did not start/);
    expect(await sandbox.view()).toEqual({ available: true, openNetwork: true });
    expect(readdirSync(at)).toEqual([]);
  });
});
