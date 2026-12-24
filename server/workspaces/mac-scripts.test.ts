// The look for a sandbox's processes (mac-scripts.ts), run as it is on a system
// made up here: which processes there are, what the system says of each, and
// when one ends. On a real one a program ends between two questions only now
// and then; here it does so every time. That a real one says "no" of a
// program that has ended is in sandbox.mac.test.ts.
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import { PROCESSES_IN_SANDBOX } from "./mac-scripts.ts";

const [INSIDE, OUTSIDE] = ["/runs/one/t", "/runs/one"];

interface Made {
  /** The folders it may write to. */
  writes: readonly string[];
  /** It ends after so many questions about it. */
  endsAfter?: number;
  name?: string;
}

/** Runs the script; what it printed, and the signals it sent. */
function look(made: Record<number, Made>, what?: string) {
  const questions = new Map<number, number>();
  const gone = new Set<number>();
  const signals: [number, number][] = [];
  const $ = {
    NSMutableData: { dataWithLength: (length: number) => { const bytes = new Uint8Array(length); return { bytes, mutableBytes: bytes }; } },
    proc_listallpids(room: Uint8Array) {
      const pids = Object.keys(made).map(Number).filter((pid) => !gone.has(pid)).reverse();
      pids.forEach((pid, index) => new DataView(room.buffer).setInt32(4 * index, pid, true));
      return pids.length;
    },
    proc_name(pid: number, room: Uint8Array) { const name = gone.has(pid) ? "" : made[pid]?.name ?? "program"; room.set(Buffer.from(name)); return name.length; },
    sandbox_check(pid: number, _operation: string, _type: number, path: string) {
      const asked = (questions.get(pid) ?? 0) + 1;
      questions.set(pid, asked);
      if (asked > (made[pid]?.endsAfter ?? Infinity)) gone.add(pid);
      return !gone.has(pid) && made[pid]!.writes.includes(path) ? 0 : 1;
    },
    kill(pid: number, signal: number) { signals.push([pid, signal]); if (signal === 9) gone.add(pid); return 0; },
  };
  const context = { $, ObjC: { bindFunction: () => undefined }, delay: () => undefined };
  const printed = runInNewContext(`${PROCESSES_IN_SANDBOX}\nrun(${JSON.stringify([INSIDE, OUTSIDE, ...(what ? [what] : [])])})`, context) as string;
  return { printed, signals, questions };
}

const OWNERS: Made = { writes: [INSIDE, OUTSIDE] };

describe("the look for a sandbox's processes", () => {
  it("finds those that may write in the run's folder and not around it, and no other", () => {
    const { printed } = look({ 1: { writes: [INSIDE] }, 40: OWNERS, 41: { writes: [INSIDE], name: "node" }, 42: { writes: [] }, 70000: { writes: [INSIDE], name: "sh" } });
    expect(printed.split("\n").sort()).toEqual(["41 node", "70000 sh"]);
  });

  it.each([1, 0])("a program of the owner's that ends after %i question(s) about it is not taken for one, and gets no signal", (endsAfter) => {
    // One stays, as on any system.
    const made = { 2: OWNERS, ...Object.fromEntries(Array.from({ length: 50 }, (_, index) => [100 + index, { ...OWNERS, endsAfter }])) };
    expect(look(made).printed).toBe("");
    const ending = look(made, "kill");
    expect([ending.printed, ending.signals]).toEqual(["", []]);
    // Every one was asked about, so the case was met each time.
    expect(ending.questions.size).toBe(51);
  });

  it("stops what it finds before it kills it, and leaves the owner's alone", () => {
    const { printed, signals } = look({ 40: OWNERS, 41: { writes: [INSIDE], name: "node" }, 43: { writes: [INSIDE], name: "sh" } }, "kill");
    expect(printed.split("\n").sort()).toEqual(["41 node", "43 sh"]);
    expect(signals.map(([, signal]) => signal)).toEqual([17, 17, 9, 9]);
    expect(new Set(signals.map(([pid]) => pid))).toEqual(new Set([41, 43]));
  });
});
