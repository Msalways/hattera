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

export const windowsProcesses: ProcessTreeSystem = {
  // A PowerShell, which costs as much as a small program.
  list: oneAtATime(async () => parseProcessList(await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", LIST]))),
  // Not taskkill with its tree: that goes by the parent's id alone, and so
  // would end what is left alone here.
  kill: (pid) => { try { process.kill(pid, "SIGKILL"); } catch { /* it has ended, or the next look finds it */ } },
};

/** What is known of a program's processes, to ask again after it has ended
 * (routing/processes.ts). */
export interface SeenTree {
  /** By id and start time, as ListedProcess has it: those that were its own,
   * and those that may be. */
  own: [number, string][];
  maybe: [number, string][];
  /** Whether a list was read while it ran. */
  seen: boolean;
  /** When it had ended. */
  ended: string;
}

/** A time as text that comes before any the system writes for the same one. */
const asListed = (ms: number) => new Date(ms).toISOString().slice(0, -1);
/** The system's clock for processes may be a little behind. */
const CLOCK_MS = 1_000;

export class ProcessTree {
  private readonly root: number;
  private readonly rootRuns: () => boolean;
  private readonly system: ProcessTreeSystem;
  /** When each process that was seen to belong to it was started. */
  private readonly own: Map<number, string>;
  /** The same of what may belong to it, or to another program: such a one is
   * left alone, and as long as it runs nobody knows. */
  private readonly maybe: Map<number, string>;
  private rootSeen: boolean;
  private readonly since: string;
  private ended: string | undefined;

  /** `rootRuns`: whether the program itself has not ended, by who started it,
   * which was at `started`. `before`: what is known of one that has ended. */
  constructor(root: number, rootRuns: () => boolean, system: ProcessTreeSystem = windowsProcesses, started = Date.now(), before?: SeenTree) {
    this.root = root;
    this.rootRuns = rootRuns;
    this.system = system;
    this.since = asListed(started - CLOCK_MS);
    // Until a list says when, this is before anything it can have started.
    this.own = new Map(before?.own ?? [[root, this.since]]);
    this.maybe = new Map(before?.maybe);
    this.rootSeen = before?.seen ?? false;
    this.ended = before?.ended;
  }

  /** One that ended at `ended`, of which nothing else is known. */
  static unseen(root: number, started: number, ended: number, system?: ProcessTreeSystem): ProcessTree {
    return new ProcessTree(root, () => false, system, started, { own: [[root, asListed(started - CLOCK_MS)]], maybe: [], seen: false, ended: asListed(ended + CLOCK_MS) });
  }

  known(): SeenTree {
    return { own: [...this.own], maybe: [...this.maybe], seen: this.rootSeen, ended: this.ended ?? asListed(Date.now() + CLOCK_MS) };
  }

  /** Looks once after a while, by when a wrapper such as npx has started the
   * app itself, and only if the program still runs then. A look that failed
   * is made again, each time after a longer while. */
  lookLater(ms = FIRST_LOOK_MS): void {
    setTimeout(() => {
      if (this.rootRuns()) void this.look().then((seen) => { if (!seen) this.lookLater(ms * 10); });
    }, ms).unref();
  }

  /** Notes what belongs to it now. Answers which of that runs, and whether
   * something else may belong to it; undefined when nobody can tell. */
  async look(): Promise<{ running: number[]; unsure: boolean } | undefined> {
    const ran = this.rootRuns();
    if (!ran) this.ended ??= asListed(Date.now() + CLOCK_MS);
    const all = await this.system.list();
    if (!all) return undefined;
    const now = new Map(all.map((one) => [one.pid, one.started]));
    // Its id is its own for as long as it runs.
    if (!this.rootSeen && this.rootRuns() && now.has(this.root)) {
      this.own.set(this.root, now.get(this.root)!);
      this.rootSeen = true;
    }
    // It may be in this list or not, and the next one says more.
    if (!this.rootSeen && ran) return undefined;
    const runs = (of: Map<number, string>, pid: number) => of.has(pid) && now.get(pid) === of.get(pid);
    const from = (of: Map<number, string>, one: ListedProcess) => of.has(one.parent) && one.started >= of.get(one.parent)!;
    for (let found = true; found;) {
      found = false;
      for (const one of all) {
        if (!one.started || runs(this.own, one.pid) || runs(this.maybe, one.pid)) continue;
        // One that has its parent's id now, and is older than it, is that parent.
        const parentRuns = (now.get(one.parent) ?? "~") <= one.started;
        // Of a program that was never seen, nobody knows either which others
        // it had started: any that lost its parent may come from them.
        const orphan = () => from(this.own, one) || from(this.maybe, one) || (!this.rootSeen && one.started >= this.since && one.started <= (this.ended ?? "~"));
        const of = parentRuns ? [this.own, this.maybe].find((known) => runs(known, one.parent)) : orphan() ? this.maybe : undefined;
        if (!of) continue;
        of.set(one.pid, one.started);
        found = true;
      }
    }
    // Without a start time nothing can be told.
    const unsure = all.some(({ pid, parent, started }) => (started ? runs(this.maybe, pid) : [this.own, this.maybe].some((known) => known.has(pid) || known.has(parent))));
    return { running: [...this.own.keys()].filter((pid) => runs(this.own, pid)), unsure };
  }

  /** Ends all of it. Whether all of it is known to be gone, at the latest `ms`
   * after it was told to: a list that comes late takes nothing from that. */
  async end(ms: number, tries = TRIES): Promise<boolean> {
    let failed = 0;
    for (let until = Infinity; ;) {
      const seen = await this.look();
      if (!seen) {
        failed += 1;
        if (failed >= tries) return false;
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
