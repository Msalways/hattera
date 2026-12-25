// Does Enter in the terminal reach this process? Being attached to a terminal
// is not enough: a job started with `&`, or stopped with Ctrl+Z and continued
// with `bg`, still has it as stdin while the shell reads the keys. The
// operating system knows: a process gets the keys exactly when its process
// group is the terminal's foreground group.
import { execFile } from "node:child_process";
import type { EnterState } from "./serving-cli.ts";

/** What `ps` printed for this process, or a rejection. */
export type AskPs = (pid: number) => Promise<string>;

const askPs: AskPs = (pid) => new Promise((done, failed) => {
  // Two -o: with one, BSD ps reads ",tpgid=" as the first column's title.
  // It is given only a path to find ps by, nothing of this process's own.
  execFile("ps", ["-o", "pgid=", "-o", "tpgid=", "-p", String(pid)], { env: { PATH: "/usr/bin:/bin" }, timeout: 2_000 },
    (error, stdout) => { if (error) failed(error); else done(stdout); });
});

/** `on`: Enter reaches this process. `off`: it does not. `unknown`: the
 * system did not say (no ps, one without these columns, or no answer in time). */
export async function terminalForeground(ask: AskPs = askPs, platform: NodeJS.Platform = process.platform, pid = process.pid): Promise<EnterState> {
  // Windows has no job control: a process attached to a console gets its keys.
  if (platform === "win32") return "on";
  try {
    const answer = /^\s*(\d+)\s+(-?\d+)\s*$/.exec(await ask(pid));
    if (!answer) return "unknown";
    return Number(answer[1]) === Number(answer[2]) ? "on" : "off";
  } catch {
    return "unknown";
  }
}
