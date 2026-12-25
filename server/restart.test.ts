// Exit code 75, "start me again" (server/restart.ts): a server whose copied
// workspace committed exits with it, and every launcher in this repo starts
// it again: the `hattera serve` loop (systemd, launchd, fleet and a
// terminal all run that) and the container launcher. The Cloud launcher and
// the desktop's supervisor are covered where they live.
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { expect, it, vi } from "vitest";
import type { CliOptions } from "./cli.ts";
import { serveUntilStopped } from "./cli.ts";
import { ERROR_RESTART_PAUSES_MS, LONG_RUN_MS } from "../shared/restart-rule.mjs";
import { AFTER_ERROR_RESTART, ERROR_RESTART_EXIT_CODE, GAVE_UP_EXIT_CODE, MAX_RESTARTS, RESTART_EXIT_CODE, restartPolicy, restartReason, STABLE_RUN_MS } from "./restart.ts";
import { superviseServer } from "./server-launcher.ts";

it("one policy counts for every launcher: again only on 75, not while stopping, at most five in a row, and a run that stayed up starts the count again", () => {
  expect(RESTART_EXIT_CODE).toBe(75);
  let clock = 0;
  const policy = restartPolicy(() => clock);
  for (const code of [0, 1, 130, null]) expect(restartPolicy(() => clock).again(code)).toBe(false);
  expect(restartPolicy(() => clock).again(RESTART_EXIT_CODE, true)).toBe(false);
  for (let run = 0; run < 5; run++) expect(policy.again(RESTART_EXIT_CODE), `restart ${run + 1}`).toBe(true);
  // A loop: the sixth in a row is refused, and stays refused until a run stays up.
  expect(policy.again(RESTART_EXIT_CODE)).toBe(false);
  clock += STABLE_RUN_MS - 1;
  expect(policy.again(RESTART_EXIT_CODE)).toBe(false);
  // Each "again" times the next run from that answer: one that stays up a minute is not a loop.
  clock += 1;
  expect(policy.again(RESTART_EXIT_CODE)).toBe(true);
  clock += STABLE_RUN_MS - 1;
  for (let run = 0; run < 4; run++) expect(policy.again(RESTART_EXIT_CODE)).toBe(true);
  expect(policy.again(RESTART_EXIT_CODE)).toBe(false);
});

const options = { command: "serve", port: 8799, dataDir: "/tmp/omb", tailscale: false, tunnel: false, client: false, pair: true, json: false } as CliOptions;

it("`serve` starts the server again in the same process on 75, without a second pairing code or browser tab", async () => {
  const codes = [RESTART_EXIT_CODE, RESTART_EXIT_CODE, 0];
  const runs: CliOptions[] = [];
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    expect(await serveUntilStopped(options, async (next) => { runs.push(next); return codes.shift()!; })).toBe(0);
  } finally { log.mockRestore(); }
  expect(runs).toHaveLength(3);
  expect(runs[0]).toBe(options);
  for (const rerun of runs.slice(1)) expect(rerun).toMatchObject({ pair: false, open: false, port: 8799, dataDir: "/tmp/omb" });
});

it("`serve` stops after five restarts in a row, and passes any other exit straight through", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    let runs = 0;
    expect(await serveUntilStopped(options, async () => { runs++; return RESTART_EXIT_CODE; }, () => 0)).toBe(GAVE_UP_EXIT_CODE);
    expect(runs).toBe(6);
    runs = 0;
    expect(await serveUntilStopped(options, async () => { runs++; return 1; })).toBe(1);
    expect(runs).toBe(1);
    // Each run stayed up a while: no loop, so it keeps coming back.
    let clock = 0;
    runs = 0;
    expect(await serveUntilStopped(options, async () => { clock += STABLE_RUN_MS; return ++runs < 9 ? RESTART_EXIT_CODE : 0; }, () => clock)).toBe(0);
    expect(runs).toBe(9);
  } finally { log.mockRestore(); }
});

it("both reasons share one count, and are told apart", () => {
  expect([RESTART_EXIT_CODE, ERROR_RESTART_EXIT_CODE, 0, 1, null].map(restartReason)).toEqual(["copy", "error", null, null, null]);
  const policy = restartPolicy(() => 0);
  const codes = [ERROR_RESTART_EXIT_CODE, RESTART_EXIT_CODE, ERROR_RESTART_EXIT_CODE, ERROR_RESTART_EXIT_CODE, RESTART_EXIT_CODE];
  for (const code of codes) expect(policy.again(code)).toBe(true);
  expect(policy.again(ERROR_RESTART_EXIT_CODE)).toBe(false);
  expect(policy.again(RESTART_EXIT_CODE)).toBe(false);
  expect(restartPolicy(() => 0).again(ERROR_RESTART_EXIT_CODE, true)).toBe(false);
});

/** Everything printed while `work` runs. */
async function printed(work: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const keep = (line: unknown) => { lines.push(String(line).trim()); };
  const log = vi.spyOn(console, "log").mockImplementation(keep);
  const error = vi.spyOn(console, "error").mockImplementation(keep);
  try { await work(); } finally { log.mockRestore(); error.mockRestore(); }
  return lines;
}

const noWait = async () => true;

it("`serve` starts the server again after an internal error, says so truthfully, and says when it gives up", async () => {
  const codes = [ERROR_RESTART_EXIT_CODE, RESTART_EXIT_CODE, 0];
  const waits: number[] = [];
  const lines = await printed(async () => expect(await serveUntilStopped(options, async () => codes.shift()!, () => 0, async (ms) => { waits.push(ms); return true; })).toBe(0));
  expect(lines).toEqual([
    `Hattera is restarting after an internal error in 1 s. ${AFTER_ERROR_RESTART}`,
    "Hattera is starting again to finish installing a copy from the desktop app…",
  ]);
  // A copy to install does not wait.
  expect(waits).toEqual([1_000, 0]);
  let runs = 0;
  const looped = await printed(async () => expect(await serveUntilStopped(options, async () => { runs++; return ERROR_RESTART_EXIT_CODE; }, () => 0, noWait)).toBe(GAVE_UP_EXIT_CODE));
  expect(runs).toBe(1 + MAX_RESTARTS);
  expect(looped.join("\n")).not.toContain("installing a copy");
  // What this launcher did, and nothing about what may start it again.
  expect(looped.at(-1)).toBe("Hattera gave up after 5 restarts in a row, the last run ended by an internal error. The error is in the output above.");
});

it("`serve` told to stop during the wait before a restart ends there, and leaves no listener", async () => {
  const before = process.listeners("SIGTERM");
  let runs = 0;
  await printed(async () => {
    const serving = serveUntilStopped(options, async () => { runs++; return ERROR_RESTART_EXIT_CODE; }, () => 0);
    let stop: ((signal: "SIGTERM") => void) | undefined;
    await vi.waitFor(() => { stop = process.listeners("SIGTERM").find((listener) => !before.includes(listener)); expect(stop).toBeDefined(); });
    // The handler alone: never a signal to the test runner.
    stop!("SIGTERM");
    expect(await serving).toBe(0);
  });
  expect(runs).toBe(1);
  expect(process.listeners("SIGTERM")).toEqual(before);
});

it("a launcher inside a launcher gives up once: the starts are the limit, not its square", async () => {
  expect([GAVE_UP_EXIT_CODE, 0].map(restartReason)).toEqual([null, null]);
  for (const code of [RESTART_EXIT_CODE, ERROR_RESTART_EXIT_CODE]) {
    // As the Docker image nests them (deploy/render/start.mjs). Each inner
    // life is long enough to clear the outer count.
    let starts = 0, serves = 0, clock = 0;
    await printed(async () => expect(await superviseServer(() => {
      serves++;
      const serve = fakeChild(serves);
      void serveUntilStopped(options, async () => { starts++; clock += STABLE_RUN_MS / 2; return code; }, () => clock, noWait).then((exit) => serve.emit("exit", exit, null));
      return serve as unknown as ChildProcess;
    }, { signals: new EventEmitter() as unknown as NodeJS.Process, now: () => clock })).toBe(GAVE_UP_EXIT_CODE));
    expect({ starts, serves }).toEqual({ starts: 1 + MAX_RESTARTS, serves: 1 });
  }
});

it("a server that fails just after each stable minute is slowed to one restart a minute, until a long run", () => {
  let clock = 0;
  const policy = restartPolicy(() => clock);
  const waited = (ranMs: number) => {
    clock += ranMs;
    expect(policy.again(ERROR_RESTART_EXIT_CODE)).toBe(true);
    clock += policy.pauseMs();
    return policy.pauseMs();
  };
  const failing = Array.from({ length: 8 }, () => waited(61_000));
  expect(failing).toEqual([...ERROR_RESTART_PAUSES_MS, 60_000, 60_000, 60_000]);
  // The pause is no part of the run after it.
  expect(waited(LONG_RUN_MS - 1)).toBe(60_000);
  expect(waited(LONG_RUN_MS)).toBe(ERROR_RESTART_PAUSES_MS[0]);
});

/** A child process that exits when told to. */
function fakeChild(pid: number) {
  const child = Object.assign(new EventEmitter(), { pid, killed: [] as string[], exitCode: null as number | null,
    kill(signal: string) { child.killed.push(signal); return true; } });
  return child;
}

it("the container launcher starts the server again on 75, passes SIGTERM on, and exits with the server's code", async () => {
  const signals = new EventEmitter();
  const children: ReturnType<typeof fakeChild>[] = [];
  const done = superviseServer(() => { const child = fakeChild(children.length + 1); children.push(child); return child as unknown as ChildProcess; },
    { signals: signals as unknown as NodeJS.Process, now: () => 0 });
  expect(children).toHaveLength(1);
  children[0].emit("exit", RESTART_EXIT_CODE, null);
  expect(children).toHaveLength(2);
  // `docker stop`: the launcher passes it on, and the server's own exit decides.
  signals.emit("SIGTERM");
  expect(children[1].killed).toEqual(["SIGTERM"]);
  children[1].emit("exit", 0, null);
  expect(await done).toBe(0);
  expect(children).toHaveLength(2);
  expect(signals.listenerCount("SIGTERM")).toBe(0);
});

it("the container launcher stops on any other exit, and on a 75 that arrives while it is stopping", async () => {
  const signals = new EventEmitter();
  let child = fakeChild(1);
  const failed = superviseServer(() => child as unknown as ChildProcess, { signals: signals as unknown as NodeJS.Process });
  child.emit("exit", 1, null);
  expect(await failed).toBe(1);
  child = fakeChild(2);
  let started = 0;
  const stopping = superviseServer(() => { started++; return child as unknown as ChildProcess; }, { signals: signals as unknown as NodeJS.Process });
  signals.emit("SIGINT");
  expect(child.killed).toEqual(["SIGINT"]);
  child.emit("exit", RESTART_EXIT_CODE, null);
  expect(await stopping).toBe(0);
  expect(started).toBe(1);
  // A server killed by a signal ends the launcher too.
  child = fakeChild(3);
  const killed = superviseServer(() => child as unknown as ChildProcess, { signals: signals as unknown as NodeJS.Process });
  child.emit("exit", null, "SIGKILL");
  expect(await killed).toBe(1);
  // Five restarts in a row, then it gives up, with a code nobody restarts on.
  let runs = 0;
  const looping = superviseServer(() => { runs++; const next = fakeChild(runs); queueMicrotask(() => next.emit("exit", RESTART_EXIT_CODE, null)); return next as unknown as ChildProcess; },
    { signals: signals as unknown as NodeJS.Process, now: () => 0 });
  expect(await looping).toBe(GAVE_UP_EXIT_CODE);
  expect(runs).toBe(6);
});

it("the container launcher waits, says why it restarts and why it stops, and a stop during the wait ends it", async () => {
  vi.useFakeTimers();
  try {
    const signals = new EventEmitter();
    let runs = 0;
    const lines = await printed(async () => {
      const looping = superviseServer(() => {
        runs++;
        const next = fakeChild(runs);
        queueMicrotask(() => next.emit("exit", ERROR_RESTART_EXIT_CODE, null));
        return next as unknown as ChildProcess;
      }, { signals: signals as unknown as NodeJS.Process, now: () => 0 });
      await vi.advanceTimersByTimeAsync(ERROR_RESTART_PAUSES_MS[0]! - 1);
      expect(runs).toBe(1);
      await vi.advanceTimersByTimeAsync(ERROR_RESTART_PAUSES_MS.reduce((sum, ms) => sum + ms, 1));
      expect(await looping).toBe(GAVE_UP_EXIT_CODE);
    });
    expect(runs).toBe(1 + MAX_RESTARTS);
    expect(lines).toHaveLength(MAX_RESTARTS + 1);
    expect(lines[1]).toBe(`Hattera is restarting after an internal error in 5 s. ${AFTER_ERROR_RESTART}`);
    expect(lines.at(-1)).toContain("gave up after 5 restarts in a row");

    await printed(async () => {
      const child = fakeChild(1);
      let started = 0;
      const stopped = superviseServer(() => { started++; return child as unknown as ChildProcess; }, { signals: signals as unknown as NodeJS.Process, now: () => 0 });
      child.emit("exit", ERROR_RESTART_EXIT_CODE, null);
      signals.emit("SIGTERM");
      expect(await stopped).toBe(0);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(started).toBe(1);
    });
  } finally {
    vi.useRealTimers();
  }
});
