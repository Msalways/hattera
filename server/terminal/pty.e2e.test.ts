// K4 end to end: the Terminal tab's real shell, through node-pty, on the CI
// runners (Linux, Windows, and macOS on main). This file starts a real login
// shell, so it runs in CI, never on a developer's own machine by hand.
//
// It checks what the unit tests cannot: the shell starts in the folder, with
// the allowlisted environment and none of this server's secrets; output and
// input flow; and closing the session ends the shell and the jobs it started.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { terminalShell } from "./env.ts";
import { checkTerminalFolder } from "./folder.ts";
import { loadPty, type Pty } from "./pty.ts";
import { createTerminalSessions, type TerminalSession } from "./sessions.ts";

const windows = process.platform === "win32";
let folder: string;
let sessions: ReturnType<typeof createTerminalSessions<string>>;

beforeEach(() => {
  // The folder the server hands the shell: checkTerminalFolder resolves it
  // with realpathSync.native, which expands 8.3 names (C:\Users\RUNNER~1 on
  // the Windows runner) to the long form the shell reports. Plain
  // realpathSync kept the short form, so the test expected a folder the
  // product never passes.
  const checked = checkTerminalFolder(mkdtempSync(join(tmpdir(), "omb-terminal-e2e-")));
  if (!checked.ok) throw new Error(checked.reason);
  folder = checked.folder;
  sessions = createTerminalSessions<string>({
    spawn: (shell, cwd, cols, rows) => {
      const loaded = loadPty();
      if (!loaded.ok) throw new Error(`node-pty did not load: ${loaded.reason}`);
      return loaded.pty.spawn(shell.file, shell.args, { name: "xterm-256color", cwd, env: shell.env, cols, rows }) as Pty;
    },
    audit: () => {},
    killGraceMs: 500,
  });
});

afterEach(() => {
  sessions.closeAll();
  rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function open(source: NodeJS.ProcessEnv): { session: TerminalSession; output: () => string; ended: () => string | null } {
  let output = "";
  let ended: string | null = null;
  const opened = sessions.open({
    owner: "desktop", actor: "desktop", threadId: "t1", botId: "b1", folder, shell: terminalShell(source, process.platform),
    cols: 200, rows: 40,
    sink: { output: (chunk) => { output += chunk; }, end: (reason) => { ended = reason; } },
  });
  if (!opened.ok) throw new Error("not opened");
  // Without colour and cursor sequences (ConPTY and prompts add them).
  const plain = () => stripVTControlCharacters(output);
  return { session: opened.session, output: plain, ended: () => ended };
}

async function until<T>(read: () => T | null | undefined, timeoutMs = 20_000, shown?: () => string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out${shown ? `; the shell showed ${JSON.stringify(shown())}` : ""}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const SECRET_ENV = { HATTERA_E2E_SECRET: "s3cret-value", OPENAI_API_KEY: "sk-e2e", OMB_LICENSE_KEY: "license-e2e" };

describe("the Terminal tab's shell", () => {
  it("starts in the folder with the allowlisted environment and no secret", async () => {
    const shell = open({ ...process.env, ...SECRET_ENV });
    const command = windows
      // The marker is built from two halves so the echoed command line never matches.
      ? `$m = 'MA' + 'RK'; Write-Output ($m + '|' + (Get-Location).Path + '|' + $env:HATTERA_E2E_SECRET + '|' + $env:OPENAI_API_KEY + '|' + $env:TERM + '|END')\r`
      : `printf 'MARK|%s|%s|%s|%s|END\\n' "$PWD" "\${HATTERA_E2E_SECRET:-}" "\${OPENAI_API_KEY:-}" "$TERM"\r`;
    shell.session.input(command);
    const line = await until(() => /MARK\|([^|\r\n]*)\|([^|\r\n]*)\|([^|\r\n]*)\|([^|\r\n]*)\|END/.exec(shell.output().replace(/MARK\|%s/g, "")), 20_000, shell.output);
    const [, cwd, secret, key, term] = line;
    expect(windows ? cwd!.toLowerCase() : cwd).toBe(windows ? folder.toLowerCase() : folder);
    expect(secret).toBe("");
    expect(key).toBe("");
    expect(term).toBe("xterm-256color");
    expect(shell.output()).not.toContain("s3cret-value");
  }, 60_000);

  it("ends the shell and the jobs it started when the session closes", async () => {
    const shell = open(process.env);
    // $! stays unquoted: in double quotes an interactive bash or zsh reads the
    // ! as history expansion, and the line never runs.
    shell.session.input(windows
      ? `$p = Start-Process -PassThru -NoNewWindow powershell -ArgumentList '-NoProfile','-Command','Start-Sleep 300'; Write-Output ("PID|" + $p.Id + "|END")\r`
      : `sleep 300 & printf 'PID|%s|END\\n' $!\r`);
    const match = await until(() => /PID\|(\d+)\|END/.exec(shell.output()), 20_000, shell.output);
    const pid = Number(match[1]);
    expect(alive(pid)).toBe(true);
    shell.session.close("closed");
    expect(shell.ended()).toBe("closed");
    await until(() => (alive(pid) ? null : true), 15_000);
  }, 60_000);

  // Each background job has a process group of its own, and only the shell
  // passes the hang-up on to those. This shell does not, as one that is slow
  // and gets the SIGKILL first does not. The trap is not handed on to the job.
  it.skipIf(windows)("ends a background job when the shell does not pass the hang-up on", async () => {
    const shell = open(process.env);
    shell.session.input(`trap : HUP; sleep 300 & printf 'PID|%s|END\\n' $!\r`);
    const pid = Number((await until(() => /PID\|(\d+)\|END/.exec(shell.output()), 20_000, shell.output))[1]);
    try {
      expect(alive(pid)).toBe(true);
      shell.session.close("closed");
      await until(() => (alive(pid) ? null : true), 15_000);
    } finally {
      stop(pid);
    }
  }, 60_000);

  it.skipIf(windows)("kills a job that ignores the hang-up, and leaves one alone that left the session", async () => {
    const shell = open(process.env);
    const leave = `const c = require("node:child_process").spawn("sleep", ["300"], { detached: true, stdio: "ignore" }); console.log("LEFT|" + c.pid + "|END"); c.unref()`;
    shell.session.input(`'${process.execPath}' -e '${leave}'; (trap "" HUP; exec sleep 300) & printf 'PID|%s|END\\n' $!\r`);
    const left = Number((await until(() => /LEFT\|(\d+)\|END/.exec(shell.output()), 20_000, shell.output))[1]);
    const pid = Number((await until(() => /PID\|(\d+)\|END/.exec(shell.output()), 20_000, shell.output))[1]);
    try {
      shell.session.close("closed");
      await until(() => (alive(pid) ? null : true), 15_000);
      expect(alive(left)).toBe(true);
    } finally {
      stop(pid);
      stop(left);
    }
  }, 60_000);

  it("reports the shell's own exit", async () => {
    const shell = open(process.env);
    shell.session.input("exit 7\r");
    expect(await until(() => shell.ended())).toBe("exit");
  }, 60_000);
});

/** Ends what a failed case, or the job that left the session, would leave. */
function stop(pid: number): void {
  try { process.kill(pid, "SIGKILL"); } catch { /* it has ended */ }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
