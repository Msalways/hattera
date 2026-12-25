// Does Enter in the terminal reach this process? Being attached to a terminal
// is not enough: a job started with `&`, or stopped with Ctrl+Z and continued
// with `bg`, still has it as stdin while the shell reads the keys. The
// operating system knows: a process gets the keys exactly when its process
// group is the terminal's foreground group.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { EnterState } from "./serving-cli.ts";

/** The process group and the terminal's foreground group, as two numbers, or a rejection. */
export type AskGroups = (pid: number) => Promise<string>;

const askPs: AskGroups = (pid) => new Promise((done, failed) => {
  // Two -o: with one, BSD ps reads ",tpgid=" as the first column's title.
  // It is given only a path to find ps by, nothing of this process's own.
  // Killed outright after two seconds: a ps that ignored a polite signal would
  // keep this waiting, and serve prints nothing until the first answer.
  execFile("ps", ["-o", "pgid=", "-o", "tpgid=", "-p", String(pid)], { env: { PATH: "/usr/bin:/bin" }, timeout: 2_000, killSignal: "SIGKILL" },
    (error, stdout) => { if (error) failed(error); else done(stdout); });
});

/** Linux keeps both in /proc, so an image with no ps, or a BusyBox one, can
 * still answer. The name before them may hold spaces and brackets. */
export function groupsFromStat(stat: string): string {
  const fields = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/);
  return `${fields[2]} ${fields[5]}`;
}

const askSystem: AskGroups = async (pid) =>
  process.platform === "linux" ? groupsFromStat(await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "")) : askPs(pid);

/** `on`: Enter reaches this process. `off`: it does not. `unknown`: the
 * system did not say (no ps, one without these columns, no answer in time, or
 * a process group it cannot see from in here). */
export async function terminalForeground(ask: AskGroups = askSystem, platform: NodeJS.Platform = process.platform, pid = process.pid): Promise<EnterState> {
  // Windows has no job control: a process attached to a console gets its keys.
  if (platform === "win32") return "on";
  try {
    const answer = /^\s*(-?\d+)\s+(-?\d+)\s*$/.exec(await ask(pid));
    if (!answer) return "unknown";
    const [group, inFront] = [Number(answer[1]), Number(answer[2])];
    // 0 is a group outside this PID namespace, not one that matches another 0.
    if (group <= 0) return "unknown";
    // No controlling terminal: 0 on macOS, -1 on Linux.
    if (inFront <= 0) return "off";
    return group === inFront ? "on" : "off";
  } catch {
    return "unknown";
  }
}
