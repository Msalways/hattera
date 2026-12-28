// What a program started on Windows, on a list of processes written here. Real
// ones there: the last test, on Windows only.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, expect, it } from "vitest";

import { type ListedProcess, oneAtATime, parseProcessList, ProcessTree } from "./process-tree.ts";

const at = (second: number) => `2026-01-05T10:00:${String(second).padStart(2, "0")}.0000000Z`;

function system(listed: ListedProcess[]) {
  const state = { all: listed as ListedProcess[] | undefined, killed: [] as number[], deaf: new Set<number>() };
  return {
    state,
    list: async () => state.all,
    kill: (pid: number) => {
      state.killed.push(pid);
      if (!state.deaf.has(pid)) state.all = state.all?.filter((one) => one.pid !== pid);
    },
  };
}
const WRAPPER = { pid: 10, parent: 1, started: at(1) };
const APP = { pid: 11, parent: 10, started: at(2) };
const BROWSER = { pid: 12, parent: 11, started: at(3) };
const OTHER = { pid: 90, parent: 1, started: at(1) };

describe("what a program started", () => {
  it("is ended with it, though the first process has gone before", async () => {
    const windows = system([OTHER, BROWSER, APP, WRAPPER]);
    let runs = true;
    const tree = new ProcessTree(10, () => runs, windows);
    await tree.look();
    runs = false;
    windows.state.all = [OTHER, BROWSER, APP];
    expect(await tree.end(1_000)).toBe(true);
    // Children first.
    expect(windows.state.killed).toEqual([12, 11]);
    expect(windows.state.all).toEqual([OTHER]);
  });

  it("is judged also when it ended before a list was read", async () => {
    const started = Date.parse(at(1));
    const ended = (listed: ListedProcess[], runs = false) => {
      const windows = system(listed);
      return new ProcessTree(10, () => runs, windows, started).end(1_000).then((gone) => [gone, windows.state.killed]);
    };
    const before = "2026-01-05T09:59:00.0000000Z";
    const SYSTEM = { pid: 1, parent: 0, started: before };
    // It left nothing: another's child is older than it.
    expect(await ended([SYSTEM, OTHER, { pid: 14, parent: 10, started: before }])).toEqual([true, []]);
    expect(await ended([SYSTEM, OTHER, { ...APP, started: at(1) }])).toEqual([false, []]);
    // Nobody saw what it had started, so one that lost its parent since may
    // come from that: here npx started a shell, and that one the app.
    expect(await ended([SYSTEM, OTHER, BROWSER])).toEqual([false, []]);
    // A list that does not have it while it runs says nothing.
    expect(await ended([SYSTEM, OTHER], true)).toEqual([false, []]);
  });

  it("is asked about again after it has ended, with what was known then", async () => {
    const windows = system([WRAPPER, APP]);
    let runs = true;
    const tree = new ProcessTree(10, () => runs, windows);
    await tree.look();
    runs = false;
    const listed = [OTHER, APP, { ...BROWSER, parent: 13 }];
    windows.state.all = undefined;
    expect(await tree.end(1_000)).toBe(false);
    const again = () => new ProcessTree(10, () => false, windows, 0, JSON.parse(JSON.stringify(tree.known())));
    // What was its own is ended. Of what others started, nothing counts.
    windows.state.all = listed;
    expect(await again().end(1_000)).toBe(true);
    expect(windows.state.killed).toEqual([11]);
  });

  it("is not settled while one that may be its own runs, or what that one started, and is once they have ended", async () => {
    const [SYSTEM, long] = [{ pid: 1, parent: 0, started: "2020-01-01T00:00:00.0000000Z" }, { ...OTHER, started: "2020-01-01T00:00:00.0000000Z" }];
    const windows = system([SYSTEM, long, APP]);
    const tree = ProcessTree.unseen(10, Date.parse(at(1)), Date.parse(at(5)), windows);
    expect(await tree.end(1_000)).toBe(false);
    windows.state.all = [SYSTEM, long, APP, { pid: 15, parent: 11, started: at(40) }];
    expect(await tree.end(1_000)).toBe(false);
    windows.state.all = [SYSTEM, long, { pid: 15, parent: 11, started: at(40) }];
    expect(await tree.end(1_000)).toBe(false);
    // Started and left behind between two lists.
    windows.state.all = [SYSTEM, long, { pid: 17, parent: 15, started: at(41) }];
    expect(await tree.end(1_000)).toBe(false);
    expect(windows.state.killed).toEqual([]);
    // What came after it had ended, from others, does not count.
    windows.state.all = [SYSTEM, long, { pid: 16, parent: 77, started: at(41) }];
    expect(await tree.end(1_000)).toBe(true);
  });

  it("is looked at again while it runs when the first look failed", async () => {
    const windows = system([WRAPPER, APP]);
    let asked = 0;
    const tree = new ProcessTree(10, () => true, { ...windows, list: async () => { asked += 1; return asked > 1 ? windows.list() : undefined; } });
    tree.lookLater(5);
    await expect.poll(() => tree.known().seen).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(asked).toBe(2);
  });

  it("is asked for once more when a list could not be read", async () => {
    const windows = system([OTHER, WRAPPER, APP]);
    let [asked, unread] = [0, 1];
    const tree = new ProcessTree(10, () => true, { ...windows, list: async () => { asked += 1; return unread-- > 0 ? undefined : windows.list(); } });
    expect(await tree.end(1)).toBe(true);
    expect(windows.state.killed).toEqual([11, 10]);
    [asked, unread] = [0, Infinity];
    expect(await tree.end(1_000)).toBe(false);
    expect(asked).toBe(2);
  });

  it("is not said to be gone when one stays, or when the list cannot be read", async () => {
    const stays = system([WRAPPER, APP]);
    stays.state.deaf.add(11);
    expect(await new ProcessTree(10, () => true, stays).end(30)).toBe(false);
    const unread = system([WRAPPER]);
    const tree = new ProcessTree(10, () => true, unread);
    await tree.look();
    unread.state.all = undefined;
    expect(await tree.end(1_000)).toBe(false);
  });

  it("leaves alone what only may be its own, and says that nobody knows", async () => {
    const windows = system([WRAPPER, APP]);
    let runs = true;
    const tree = new ProcessTree(10, () => runs, windows);
    await tree.look();
    // Started by one of its own after the last look, which has ended since.
    runs = false;
    windows.state.all = [OTHER, BROWSER];
    expect(await tree.end(1_000)).toBe(false);
    expect(windows.state.killed).toEqual([]);
  });

  it("is told by start time from a later process with the same id, and from what that one started", async () => {
    const windows = system([WRAPPER, APP]);
    let runs = true;
    const tree = new ProcessTree(10, () => runs, windows);
    await tree.look();
    runs = false;
    const later = [{ pid: 11, parent: 90, started: at(30) }, { pid: 13, parent: 11, started: at(31) }, { pid: 14, parent: 10, started: at(0) }];
    windows.state.all = later;
    expect(await tree.end(1_000)).toBe(true);
    expect(windows.state.all).toEqual(later);
  });

  it("is not known when one that may be its own has no start time", async () => {
    const windows = system([WRAPPER, APP]);
    let runs = true;
    const tree = new ProcessTree(10, () => runs, windows);
    await tree.look();
    runs = false;
    windows.state.all = [OTHER, { ...BROWSER, started: "" }];
    expect(await tree.end(1_000)).toBe(false);
    windows.state.all = [OTHER, { ...APP, started: "" }];
    expect(await tree.end(1_000)).toBe(false);
    expect(windows.state.killed).toEqual([]);
  });

  it("is looked at once after a while, and not when it has ended by then", async () => {
    const windows = system([WRAPPER, APP]);
    let [asked, runs] = [0, true];
    const counted = { ...windows, list: () => { asked += 1; return windows.list(); } };
    new ProcessTree(10, () => runs, counted).lookLater(20);
    expect(asked).toBe(0);
    await expect.poll(() => asked).toBe(1);
    new ProcessTree(10, () => runs, counted).lookLater(20);
    runs = false;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(asked).toBe(1);
  });

  it("is read from one list at a time, and never from one older than the question", async () => {
    const answers: ((value: number) => void)[] = [];
    const list = oneAtATime(() => new Promise<number>((resolve) => { answers.push(resolve); }));
    const first = list();
    const later = [list(), list(), list()];
    expect(answers).toHaveLength(1);
    answers[0]!(1);
    expect(await first).toBe(1);
    await expect.poll(() => answers.length).toBe(2);
    const last = list();
    answers[1]!(2);
    expect(await Promise.all(later)).toEqual([2, 2, 2]);
    await expect.poll(() => answers.length).toBe(3);
    answers[2]!(3);
    expect(await last).toBe(3);
    void list();
    expect(answers).toHaveLength(4);
  });

  const WHOLE = `0|0|\r\n4|0|${at(0)}\r\n10|4|${at(1)}\r\nwhole\r\n`;
  it("is read from the system's list", () => {
    expect(parseProcessList(WHOLE)).toEqual([{ pid: 0, parent: 0, started: "" }, { pid: 4, parent: 0, started: at(0) }, { pid: 10, parent: 4, started: at(1) }]);
  });

  it.each([
    ["was cut off after a line", WHOLE.replace("whole\r\n", "")],
    ["was cut off in a line", WHOLE.slice(0, -20)],
    ["has a line that says something else", WHOLE.replace("10|4|", "an error\r\n10|4|")],
    ["is empty", ""],
    ["has nothing in it", "whole\r\n"],
  ])("is not known from a list that %s", async (_, printed) => {
    expect(parseProcessList(printed)).toBeUndefined();
  });

  it("is not said to be gone when the list is cut off while it is ended", async () => {
    const print = (all: ListedProcess[]) => all.map((one) => `${one.pid}|${one.parent}|${one.started}\r\n`).join("");
    let printed = `${print([OTHER, WRAPPER, APP])}whole\r\n`;
    const killed: number[] = [];
    const tree = new ProcessTree(10, () => true, { list: async () => parseProcessList(printed), kill: (pid) => { killed.push(pid); } });
    await tree.look();
    printed = print([OTHER]);
    expect(await tree.end(1_000)).toBe(false);
    expect(killed).toEqual([]);
  });

  it.runIf(process.platform === "win32")("is ended on a real Windows", async () => {
    const wrapper = spawn(process.execPath, ["-e", "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' }); console.log(c.pid); setInterval(() => {}, 1000)"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    const pid = Number(String((await once(wrapper.stdout, "data"))[0]));
    const tree = new ProcessTree(wrapper.pid!, () => wrapper.exitCode === null && wrapper.signalCode === null);
    expect((await tree.look())?.running).toEqual(expect.arrayContaining([wrapper.pid, pid]));
    wrapper.kill();
    await once(wrapper, "exit");
    expect(await tree.end(10_000)).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
  }, 60_000);
});
