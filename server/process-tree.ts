// What a program started, on Windows. No process group holds it together there:
// a process names the one that started it, by an id that is given to another
// process once that one has ended. So the list of processes is read while the
// program runs, and what was seen to be its own is ended by id and start time.
// Something that names a process of ours that has ended may be ours or not: it
// is left alone, and the answer is that nobody knows.
import { execFile } from "node:child_process";

import { childEnv, DIRECT } from "./child-env.ts";

export interface ListedProcess {
  pid: number;
  parent: number;
  /** Compared as text: of two, the later one is the greater. */
  started: string;
}

export interface ProcessTreeSystem {
  /** Every process there is now, or undefined when that could not be read. */
  list(): Promise<ListedProcess[] | undefined>;
  /** Ends this one, and what it started. */
  kill(pid: number): Promise<void>;
}

const LIST = "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)|$($_.ParentProcessId)|$($_.CreationDate.ToUniversalTime().ToString('o'))\" }";
const LIST_MS = 5_000;

const run = (file: string, args: string[]) => new Promise<string>((resolve) => {
  execFile(file, args, { windowsHide: true, timeout: LIST_MS, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", env: childEnv({ pass: DIRECT }) }, (_error, stdout) => resolve(stdout));
});

export function parseProcessList(text: string): ListedProcess[] | undefined {
  const found = [...text.matchAll(/^(\d+)\|(\d+)\|(\d{4}-\S+Z)\r?$/gm)].map(([, pid, parent, started]) => ({ pid: Number(pid), parent: Number(parent), started: started! }));
  return found.length ? found : undefined;
}

const windows: ProcessTreeSystem = {
  list: async () => parseProcessList(await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", LIST])),
  kill: async (pid) => { await run("taskkill", ["/PID", String(pid), "/T", "/F"]); },
};

export class ProcessTree {
  private readonly root: number;
  private readonly rootRuns: () => boolean;
  private readonly system: ProcessTreeSystem;
  /** When each process that was seen to belong to it was started. */
  private readonly own = new Map<number, string>();

  /** `rootRuns`: whether the program itself has not ended, by who started it. */
  constructor(root: number, rootRuns: () => boolean, system: ProcessTreeSystem = windows) {
    this.root = root;
    this.rootRuns = rootRuns;
    this.system = system;
  }

  /** Notes what belongs to it now. Answers which of that runs, and whether
   * something else may belong to it; undefined when nobody can tell. */
  async look(): Promise<{ running: number[]; unsure: boolean } | undefined> {
    const all = await this.system.list();
    const now = new Map(all?.map((one) => [one.pid, one.started]));
    // Its id is its own for as long as it runs.
    if (!this.own.size && this.rootRuns() && now.has(this.root)) this.own.set(this.root, now.get(this.root)!);
    if (!all || !this.own.size) return undefined;
    const runs = (pid: number) => this.own.has(pid) && now.get(pid) === this.own.get(pid);
    const fromOurs = (one: ListedProcess) => !runs(one.pid) && this.own.has(one.parent) && one.started >= this.own.get(one.parent)!;
    for (let found = true; found;) {
      found = false;
      for (const one of all) if (fromOurs(one) && runs(one.parent)) {
        this.own.set(one.pid, one.started);
        found = true;
      }
    }
    // Its parent has ended. One that has that id now, and is older than it,
    // is its real parent.
    const unsure = all.some((one) => fromOurs(one) && !((now.get(one.parent) ?? "~") <= one.started));
    return { running: [...this.own.keys()].filter(runs), unsure };
  }

  /** Ends all of it. Whether all of it is known to be gone. */
  async end(ms: number): Promise<boolean> {
    for (const until = Date.now() + ms; ;) {
      const seen = await this.look();
      if (!seen) return false;
      if (!seen.running.length) return !seen.unsure;
      if (Date.now() > until) return false;
      await Promise.all(seen.running.map((pid) => this.system.kill(pid)));
    }
  }
}
