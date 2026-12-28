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
  /** Compared as text: of two, the later one is the greater. Empty when the
   * system does not say it. */
  started: string;
}

export interface ProcessTreeSystem {
  /** Every process there is now, or undefined when that could not be read. */
  list(): Promise<ListedProcess[] | undefined>;
  /** Ends this one, and nothing else. */
  kill(pid: number): void;
}

/** The last line, so a list that was cut off is told from a whole one. */
const WHOLE = "whole";
const LIST = "$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId)|$($_.ParentProcessId)|$(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') })\" }; "
  + `'${WHOLE}'`;
/** As long as the process table waits for the same answer (routing/processes.ts):
 * a list that is given up is work for nothing, and a computer that was too
 * slow for it is so the next time as well. */
const LIST_MS = 10_000;
/** How often in a row the list may fail, and what lies between. */
const TRIES = 2;
const TRY_AGAIN_MS = 500;
/** What a look can take: the list that is being read, and the next one. */
export const LOOK_MS = 2 * LIST_MS;
const FIRST_LOOK_MS = 2_000;

const run = (file: string, args: string[]) => new Promise<string>((resolve) => {
  execFile(file, args, { windowsHide: true, timeout: LIST_MS, maxBuffer: 16 * 1024 * 1024, encoding: "utf8", env: childEnv({ pass: DIRECT }) }, (_error, stdout) => resolve(stdout));
});

/** Undefined unless all of it can be read: what is missing in a list counts as
 * ended. */
export function parseProcessList(text: string): ListedProcess[] | undefined {
  const lines = text.trimEnd().split(/\r?\n/);
  if (lines.pop() !== WHOLE) return undefined;
  const found: ListedProcess[] = [];
  for (const line of lines) {
    const [, pid, parent, started] = /^(\d+)\|(\d+)\|(\d{4}-\S+Z)?$/.exec(line) ?? [];
    if (pid === undefined) return undefined;
    found.push({ pid: Number(pid), parent: Number(parent), started: started ?? "" });
  }
  return found.length ? found : undefined;
}

/** One list at a time, however many programs start or end at once. One that is
 * being read may be older than the question, so who asks meanwhile gets the
 * next, together with all others who do. */
export function oneAtATime<T>(read: () => Promise<T>): () => Promise<T> {
  let now: Promise<T> | undefined;
  let next: Promise<T> | undefined;
  const start = () => {
    next = undefined;
    const mine = read().finally(() => { if (now === mine) now = undefined; });
    return (now = mine);
  };
  return () => next ?? (now ? (next = now.then(start, start)) : start());
}

const windows: ProcessTreeSystem = {
  // A PowerShell, which costs as much as a small program.
  list: oneAtATime(async () => parseProcessList(await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", LIST]))),
  // Not taskkill with its tree: that goes by the parent's id alone, and so
  // would end what is left alone here.
  kill: (pid) => { try { process.kill(pid, "SIGKILL"); } catch { /* it has ended, or the next look finds it */ } },
};

export class ProcessTree {
  private readonly root: number;
  private readonly rootRuns: () => boolean;
  private readonly system: ProcessTreeSystem;
  /** When each process that was seen to belong to it was started. */
  private readonly own = new Map<number, string>();
  private rootSeen = false;

  /** `rootRuns`: whether the program itself has not ended, by who started it,
   * which was just now. */
  constructor(root: number, rootRuns: () => boolean, system: ProcessTreeSystem = windows, now = Date.now()) {
    this.root = root;
    this.rootRuns = rootRuns;
    this.system = system;
    // Until a list says when, this is before anything it can have started, so
    // one that ended before it was seen is judged too. The system's clock for
    // processes may be a little behind.
    this.own.set(root, new Date(now - 1_000).toISOString().slice(0, -1));
  }

  /** Looks once after a while, by when a wrapper such as npx has started the
   * app itself, and only if the program still runs then. */
  lookLater(ms = FIRST_LOOK_MS): void {
    setTimeout(() => { if (this.rootRuns()) void this.look(); }, ms).unref();
  }

  /** Notes what belongs to it now. Answers which of that runs, and whether
   * something else may belong to it; undefined when nobody can tell. */
  async look(): Promise<{ running: number[]; unsure: boolean } | undefined> {
    const all = await this.system.list();
    const now = new Map(all?.map((one) => [one.pid, one.started]));
    // Its id is its own for as long as it runs.
    if (!this.rootSeen && this.rootRuns() && now.has(this.root)) {
      this.own.set(this.root, now.get(this.root)!);
      this.rootSeen = true;
    }
    // Never seen, it is known only when it has ended and nothing has its id.
    if (!all || (!this.rootSeen && (this.rootRuns() || now.has(this.root)))) return undefined;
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
    // is its real parent. Without a start time nothing can be told.
    const unsure = all.some((one) => (one.started ? fromOurs(one) && !((now.get(one.parent) ?? "~") <= one.started) : this.own.has(one.pid) || this.own.has(one.parent)));
    return { running: [...this.own.keys()].filter(runs), unsure };
  }

  /** Ends all of it. Whether all of it is known to be gone, at the latest `ms`
   * after it was told to: a list that comes late takes nothing from that. */
  async end(ms: number): Promise<boolean> {
    let failed = 0;
    for (let until = Infinity; ;) {
      const seen = await this.look();
      if (!seen) {
        failed += 1;
        if (failed === TRIES) return false;
        await new Promise((resolve) => setTimeout(resolve, TRY_AGAIN_MS));
        continue;
      }
      failed = 0;
      if (!seen.running.length) return !seen.unsure;
      if (Date.now() > until) return false;
      // What it started was noted after it, and goes first.
      for (const pid of seen.running.reverse()) this.system.kill(pid);
      until = Math.min(until, Date.now() + ms);
    }
  }
}
