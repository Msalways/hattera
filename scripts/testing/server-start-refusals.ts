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
// With CI set to anything, a refusal stays a failure. A CI job whose
// GITHUB_ACTIONS went missing must go red, never quietly skip its e2e tests.
import type { RunnerTask, RunnerTestCase, RunnerTestSuite } from "vitest";
import type { Reporter, TestModule, Vitest } from "vitest/node";

import { guardState, REFUSED_CODE } from "./may-start-servers.mjs";

declare module "vitest" {
  interface TaskMeta {
    /** Tests that did not run because `what` was refused. `unlisted`: the
     * file could not even be loaded, so its tests are not known. */
    notRun?: { what: string; tests: number; unlisted?: boolean };
  }
}

/** What vitest's own ctx.skip(note) leaves on a result; its types leave it out. */
type Skipped = NonNullable<RunnerTask["result"]> & { note?: string; pending?: boolean };

const inCi = () => Boolean(process.env.CI);
const note = (what: string) => `did not run: it starts ${what}`;
const isRefusal = (error: unknown) => (error as { code?: unknown } | undefined)?.code === REFUSED_CODE;

/** Stands for the test file while it is loaded, before its suites exist. */
const loading = {};
const runnable = new WeakMap<object, RunnerTestCase[]>();

const refusedDuring = (task: object): string | undefined => guardState().refusals.find((refusal) => refusal.during.includes(task))?.what;
const parent = (task: RunnerTask): RunnerTestSuite | undefined => task.suite ?? (task.file === task ? undefined : task.file);

/** Refused in the hooks of a suite around this task, or while its file loaded. */
function refusedAround(task: RunnerTask): string | undefined {
  for (let suite = parent(task); suite; suite = parent(suite)) {
    const what = refusedDuring(suite);
    if (what) return what;
  }
  return refusedDuring(loading);
}

const testsIn = (suite: RunnerTestSuite): RunnerTestCase[] => suite.tasks.flatMap((task) => task.type === "test" ? [task] : testsIn(task));
const countedBelow = (suite: RunnerTestSuite): number =>
  suite.tasks.reduce((sum, task) => task.type === "suite" ? sum + (task.meta.notRun?.tests ?? 0) + countedBelow(task) : sum, 0);
/** The keychain guard's failure is never put down to a refused start. */
const keychainTouched = (suite: RunnerTestSuite) => suite.result?.errors?.some((error) => /keychain/i.test(error.message));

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
    const what = suite.result?.state === "fail" ? refusedDuring(loading) : undefined;
    if (!what) return;
    suite.meta.notRun = { what, tests: tests.length, ...(tests.length ? {} : { unlisted: true }) };
    if (inCi()) return;
    suite.mode = "skip";
    suite.result = { state: "skip" };
  },

  /** A refusal in beforeAll fails the suite and skips its tests; one that
   * beforeAll swallowed usually makes afterAll fail on what never started. */
  afterSuite(suite: RunnerTestSuite) {
    const state = guardState();
    state.scope = parent(suite) ?? suite;
    for (const test of testsIn(suite)) state.running.delete(test);
    const around = refusedDuring(suite) ?? refusedAround(suite);
    const unrun = (runnable.get(suite) ?? []).filter((test) => test.result?.state === "skip" && !test.meta.notRun
      && ((test.result as Skipped).pending ? refusedDuring(test) : around));
    const counted = countedBelow(suite);
    const what = around ?? unrun.map(refusedDuring).find(Boolean);
    if (what && unrun.length > counted) suite.meta.notRun = { what, tests: unrun.length - counted };
    if (!around || inCi() || suite.result?.state !== "fail" || keychainTouched(suite) || suite.tasks.some((task) => task.result?.state === "fail")) return;
    const passed = testsIn(suite).some((test) => test.result?.state === "pass");
    suite.result = { ...suite.result, state: passed ? "pass" : "skip", errors: undefined, note: note(around) } as Skipped;
  },

  beforeTest(test: RunnerTestCase) {
    const { running } = guardState();
    // A test that skipped itself ends without afterTest.
    for (const task of running) if ((task as RunnerTestCase).mode === "skip") running.delete(task);
    if (test.mode === "run" || test.mode === "queued") running.add(test);
  },

  /** A test that was refused a start did not check what it is there to check,
   * so it did not run, even when it caught the refusal and went on to pass. */
  afterTest(test: RunnerTestCase) {
    guardState().running.delete(test);
    const what = refusedDuring(test) ?? (test.result?.state === "fail" ? refusedAround(test) : undefined);
    if (!what || !test.result) return;
    test.meta.notRun = { what, tests: 1 };
    if (!inCi()) {
      test.mode = "skip";
      test.result = { state: "skip", note: note(what), pending: true, duration: test.result.duration } as Skipped;
    } else if (test.result.state === "pass") {
      test.result.state = "fail";
      test.result.errors = [{ name: "ServerStartRefused", message: `This test was refused ${what} and passed without it.` }];
    }
  },
};

export interface NotRun { what: string; tests: number; files: Set<string>; unlisted: number }

export function countRefusals(modules: ReadonlyArray<Pick<TestModule, "relativeModuleId" | "meta" | "children">>): NotRun[] {
  const byReason = new Map<string, NotRun>();
  for (const module of modules) {
    const all = [module.meta(), ...[...module.children.allSuites()].map((suite) => suite.meta()), ...[...module.children.allTests()].map((test) => test.meta())];
    for (const { notRun } of all) {
      if (!notRun) continue;
      const entry = byReason.get(notRun.what) ?? { what: notRun.what, tests: 0, files: new Set<string>(), unlisted: 0 };
      entry.tests += notRun.tests;
      entry.files.add(module.relativeModuleId);
      if (notRun.unlisted) entry.unlisted++;
      byReason.set(notRun.what, entry);
    }
  }
  return [...byReason.values()].sort((a, b) => b.tests - a.tests);
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export function refusalSummary(refused: NotRun[]): string {
  if (!refused.length) return "";
  const tests = refused.reduce((sum, entry) => sum + entry.tests, 0);
  const files = new Set(refused.flatMap((entry) => [...entry.files]));
  const unlisted = refused.reduce((sum, entry) => sum + entry.unlisted, 0);
  return [
    "",
    ` NOT EVERYTHING RAN: ${plural(tests, "test")} in ${plural(files.size, "file")} did not run on this computer.`,
    ...refused.map((entry) => `   ${plural(entry.tests, "test")} in ${plural(entry.files.size, "file")}: they start ${entry.what}`),
    ...(unlisted ? [`   ${plural(unlisted, "file")} of these could not be loaded without it, so the tests inside are not counted.`] : []),
    ...[...files].sort().slice(0, 20).map((file) => `     ${file}`),
    ...(files.size > 20 ? [`     and ${files.size - 20} more`] : []),
    ' A green result above does not cover them. They run on CI (docs/ci.md, "Tests and scripts that start a server").',
    "",
  ].join("\n");
}

/** Vite plugin for the vitest configs. It adds its reporter beside whatever
 * --reporter names, so the count cannot be lost to a flag, and it goes to
 * stderr, so a machine-readable report on stdout stays readable. */
export function serverStartRefusals() {
  return {
    name: "hattera:server-start-refusals",
    configureVitest({ vitest }: { vitest: Vitest }) {
      const reporter: Reporter = {
        onTestRunEnd(modules) {
          const summary = refusalSummary(countRefusals(modules));
          if (summary) process.stderr.write(`${summary}\n`);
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
