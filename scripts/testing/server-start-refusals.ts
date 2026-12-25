// What a refused start (server/testing/server-start-guard.ts) looks like in a
// run's results. docs/ci.md, "Tests and scripts that start a server".
//
// On a person's computer a test that needed a server is reported as SKIPPED,
// with the reason as its note, and the run ends with a count by reason. Not
// failed: some 250 files start one, so a local run would be a wall of red in
// which a real failure is lost, and people would open the guard to get rid of
// it. Not silently skipped either: the last thing the run prints says how
// many tests did not run and that a green run did not cover them.
//
// Only a test that could not run is skipped: one that was itself refused a
// start, or whose suite's setup was. A real failure stays a failure. When setup
// catches the refusal and goes on, its tests did run, so each keeps its own
// result, and the closing note names the file. A suite's other errors stay.
//
// With CI set to anything, a refusal stays a failure. A CI job whose
// GITHUB_ACTIONS went missing must go red, never quietly skip its e2e tests.
import type { RunnerTask, RunnerTestCase, RunnerTestSuite } from "vitest";
import type { Reporter, TestModule, Vitest } from "vitest/node";

import { guardState, openNotice, recordNotRun, REFUSED_CODE } from "./may-start-servers.mjs";
import { notRunNote, type NotRunEntry } from "./not-run-note.mjs";

declare module "vitest" {
  interface TaskMeta {
    /** Tests that did not run because `what` was refused. `unlisted`: the
     * file could not even be loaded, so its tests are not known. `wentOn`:
     * setup caught the refusal, and the tests ran without it. */
    notRun?: { what: string; tests: number; unlisted?: boolean; wentOn?: boolean };
  }
}

/** What vitest's own ctx.skip(note) leaves on a result; its types leave it out. */
type Skipped = NonNullable<RunnerTask["result"]> & { note?: string; pending?: boolean };

const inCi = () => Boolean(process.env.CI);
const note = (what: string) => `did not run: it starts ${what}`;
/** The refusal itself, or an error that names it as its cause. */
function isRefusal(error: unknown): boolean {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: unknown };
  return code === REFUSED_CODE || (cause !== undefined && isRefusal(cause));
}

/** Stands for the test file while it is loaded, before its suites exist. */
const loading = {};
const runnable = new WeakMap<object, RunnerTestCase[]>();

const refusedDuring = (task: object): string | undefined => guardState().refusals.find((refusal) => refusal.during.includes(task))?.what;
const parent = (task: RunnerTask): RunnerTestSuite | undefined => task.suite ?? (task.file === task ? undefined : task.file);

const testsIn = (suite: RunnerTestSuite): RunnerTestCase[] => suite.tasks.flatMap((task) => task.type === "test" ? [task] : testsIn(task));
const countedBelow = (suite: RunnerTestSuite): number =>
  suite.tasks.reduce((sum, task) => task.type === "suite" ? sum + (task.meta.notRun?.tests ?? 0) + countedBelow(task) : sum, 0);
/** The runner's hooks, in the order it calls them. */
export const refusals = {
  beforeLoad() {
    guardState().scope = loading;
  },

  beforeSuite(suite: RunnerTestSuite) {
    guardState().scope = suite;
    const tests = testsIn(suite).filter((test) => test.mode === "run" || test.mode === "queued");
    runnable.set(suite, tests);
    // A file that failed to load: vitest runs nothing in it.
    const failed = suite.result?.state === "fail";
    const what = failed && !suite.result!.errors?.some((error) => !isRefusal(error)) ? refusedDuring(loading) : undefined;
    if (!what) {
      const caught = suite.file === suite && refusedDuring(loading);
      if (caught && !failed) suite.meta.notRun = { what: caught, tests: 0, wentOn: true };
      return;
    }
    suite.meta.notRun = { what, tests: tests.length, ...(tests.length ? {} : { unlisted: true }) };
    if (inCi()) return;
    suite.mode = "skip";
    suite.result = { state: "skip" };
  },

  /** A refusal in beforeAll fails the suite, and vitest skips its tests. */
  afterSuite(suite: RunnerTestSuite) {
    const state = guardState();
    state.scope = parent(suite) ?? suite;
    for (const test of testsIn(suite)) state.running.delete(test);
    const what = refusedDuring(suite);
    const setupRefused = Boolean(what) && Boolean(suite.result?.errors?.some(isRefusal));
    // Tests that never ran: this suite's setup was refused, or a test asked,
    // was refused and then skipped itself.
    const unrun = (runnable.get(suite) ?? []).filter((test) => test.result?.state === "skip" && !test.meta.notRun
      && ((test.result as Skipped).pending ? refusedDuring(test) : setupRefused));
    const counted = countedBelow(suite);
    const reason = what ?? unrun.map(refusedDuring).find(Boolean);
    if (reason && unrun.length > counted) suite.meta.notRun = { what: reason, tests: unrun.length - counted };
    else if (what && !setupRefused) suite.meta.notRun = { what, tests: 0, wentOn: true };
    if (!setupRefused || inCi()) return;
    // The refusal is accounted for. Any other error, a keychain read found in
    // teardown for one, is the suite's own and still fails it.
    const errors = suite.result!.errors!.filter((error) => !isRefusal(error));
    if (errors.length || suite.tasks.some((task) => task.result?.state === "fail")) {
      suite.result = { ...suite.result!, errors };
      return;
    }
    suite.result = { ...suite.result, state: "skip", errors: undefined, note: note(what!) } as Skipped;
  },

  beforeTest(test: RunnerTestCase) {
    const { running } = guardState();
    // A test that skipped itself ends without afterTest.
    for (const task of running) if ((task as RunnerTestCase).mode === "skip") running.delete(task);
    if (test.mode === "run" || test.mode === "queued") running.add(test);
  },

  /** A test that was refused a start did not check what it is there to check,
   * so it did not run, even when it caught the refusal and went on to pass.
   * With several tests running at once the refusal may be another's: then only
   * the one that failed with it counts. */
  afterTest(test: RunnerTestCase) {
    const state = guardState();
    state.running.delete(test);
    const own = state.refusals.find((refusal) => refusal.during.includes(test));
    const failed = test.result?.state === "fail";
    if (!own || !test.result || (own.during.length > 1 && !(failed && test.result.errors?.some(isRefusal)))) return;
    const { what } = own;
    test.meta.notRun = { what, tests: 1 };
    if (!inCi()) {
      // What the test went on to fail with is said, not lost.
      const after = failed && test.result.errors?.find((error) => !isRefusal(error));
      test.mode = "skip";
      test.result = { state: "skip", note: note(what) + (after ? `, then failed with: ${after.message.split("\n")[0]}` : ""), pending: true, duration: test.result.duration } as Skipped;
    } else if (!failed) {
      test.result.state = "fail";
      test.result.errors = [{ name: "ServerStartRefused", message: `This test was refused ${what} and passed without it.` }];
    }
  },
};

export function refusalsIn(modules: ReadonlyArray<Pick<TestModule, "relativeModuleId" | "meta" | "children">>): NotRunEntry[] {
  return modules.flatMap((module) =>
    [module.meta(), ...[...module.children.allSuites()].map((suite) => suite.meta()), ...[...module.children.allTests()].map((test) => test.meta())]
      .flatMap(({ notRun }) => notRun ? [{ ...notRun, file: module.relativeModuleId }] : []));
}

/** Vite plugin for the vitest configs. It adds its reporter beside whatever
 * --reporter names, so the count cannot be lost to a flag, and it goes to
 * stderr, so a machine-readable report on stdout stays readable. Inside
 * `pnpm test` the count waits for the note at the very end (run-tests.mjs). */
export function serverStartRefusals() {
  return {
    name: "hattera:server-start-refusals",
    configureVitest({ vitest }: { vitest: Vitest }) {
      const reporter: Reporter = {
        onTestRunStart() {
          const notice = openNotice();
          if (notice) process.stderr.write(`\n ${notice}\n\n`);
        },
        onTestRunEnd(modules) {
          const entries = refusalsIn(modules);
          if (entries.length && !recordNotRun(entries)) process.stderr.write(`${notRunNote(entries)}\n`);
        },
      };
      vitest.config.reporters.push(reporter as never);
    },
  };
}

/** For the configs' onUnhandledError: a refused start that no code awaited is
 * already counted; on a person's computer it does not fail the run. */
export function ignoreRefusals(error: unknown): boolean | void {
  if (!inCi() && isRefusal(error)) return false;
}
