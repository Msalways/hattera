// Which programs run on Windows, asked in one question that every caller reads.
//
// It goes to WMI itself, by a type PowerShell always has, also where only
// signed scripts have the full language. Not by Get-CimInstance or another
// command from a module: loading the first module can take 20 to 35 seconds,
// which is longer than any caller waits.
import { execFile } from "node:child_process";

import { childEnv, DIRECT } from "./child-env.ts";

export interface WindowsProcess {
  pid: number;
  parent: number;
  /** In UTC, to be compared as text: of two, the later one is the greater.
   * Empty when the system does not say it. */
  started: string;
  /** Empty for a program of the system or of another person. */
  exe: string;
  /** The processor time it has used. */
  cpuMs: number;
}

/** The last line, so a list that was cut off is told from a whole one. */
const WHOLE = "whole";
const rows = (query: string, fields: readonly string[]) =>
  `foreach ($one in ${query}.Get()) { "${fields.map((field) => `$($one.${field})`).join("|")}" }; '${WHOLE}'`;
const PROCESSES = `$ErrorActionPreference = 'Stop'; ${rows("([wmisearcher]'SELECT ProcessId, ParentProcessId, CreationDate, KernelModeTime, UserModeTime, ExecutablePath FROM Win32_Process')", ["ProcessId", "ParentProcessId", "CreationDate", "KernelModeTime", "UserModeTime", "ExecutablePath"])}`;
/** 5: established. */
const CONNECTIONS = `$ErrorActionPreference = 'Stop'; $all = [wmisearcher]'SELECT OwningProcess FROM MSFT_NetTCPConnection WHERE State = 5'; $all.Scope = 'root\\StandardCimv2'; ${rows("$all", ["OwningProcess"])}`;
/** How long the system may take to answer. */
const ANSWER_MS = 10_000;

const ask = (script: string, ms: number) => new Promise<string>((resolve) => {
  execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, timeout: ms, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", env: childEnv({ pass: DIRECT }) }, (_error, stdout) => resolve(stdout));
});

/** The lines of a whole answer, or undefined. */
function wholeLines(text: string): string[] | undefined {
  const lines = text.trimEnd().split(/\r?\n/);
  return lines.pop() === WHOLE ? lines : undefined;
}

/** WMI's own form of a time, 20261228155916.154162+060, the last part being
 * the minutes that its clock is ahead of UTC. */
function inUtc(time: string): string {
  const [, year, month, day, hour, minute, second, micros, ahead] = /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)(\d\d)\.(\d{6})([+-]\d{3})$/.exec(time)!.map(Number);
  const whole = new Date(Date.UTC(year!, month! - 1, day!, hour!, minute! - ahead!, second!)).toISOString().slice(0, 19);
  // Seven digits, as earlier versions wrote it in the process table.
  return `${whole}.${String(micros).padStart(6, "0")}0Z`;
}

/** Undefined unless all of it can be read: what is missing in a list counts as
 * ended. */
export function parseWindowsProcesses(text: string): WindowsProcess[] | undefined {
  const found: WindowsProcess[] = [];
  for (const line of wholeLines(text) ?? []) {
    const [, pid, parent, started, kernel, user, exe] = /^(\d+)\|(\d+)\|(\d{14}\.\d{6}[+-]\d{3})?\|(\d*)\|(\d*)\|(.*)$/.exec(line) ?? [];
    if (pid === undefined) return undefined;
    // In steps of 100 nanoseconds.
    found.push({ pid: Number(pid), parent: Number(parent), started: started ? inUtc(started) : "", exe: exe!, cpuMs: (Number(kernel) + Number(user)) / 10_000 });
  }
  return found.length ? found : undefined;
}

/** Every process there is now, or undefined when that could not be read. */
export async function windowsProcessList(ms = ANSWER_MS): Promise<WindowsProcess[] | undefined> {
  return parseWindowsProcesses(await ask(PROCESSES, ms));
}

/** The process of each open TCP connection, or undefined when that could not
 * be read. */
export async function windowsConnectionOwners(ms = ANSWER_MS): Promise<number[] | undefined> {
  return wholeLines(await ask(CONNECTIONS, ms))?.map(Number);
}
