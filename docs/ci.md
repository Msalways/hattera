# CI job selection

Every PR still runs the workflow and its static checks: locale validation,
typecheck, lint, Electron checks, the UI build, CI-selection tests and the
verification-documentation checks. Selection never skips the entire workflow.

- Root Markdown files, Markdown under `docs/`, and `.github/FUNDING.yml` alone
  do not run the runtime jobs.
- Any other change runs the runtime suite.
- A push to main is scoped by its own commits (`before..after`): docs only,
  or a `package.json` change that only bumps `"version"` (the release bump),
  skips the runtime jobs. It does so only when the commit before the push has
  a green CI run of its own. Main's waiting run is replaced by each push, so
  without that check a replaced run's code would never be tested.
- Merge groups and manual runs always run all jobs. Empty or unreadable diffs,
  and a previous commit whose CI cannot be read, also fall back to all jobs.

PR selection uses a local merge-base diff with rename detection disabled, so
moving a source file into documentation still selects its original runtime
path. There is no changed-files API truncation or new action dependency.

The single `CI` gate keeps the existing required dependencies. It accepts a
skipped runtime job only when static validation passed and explicitly selected
the docs-only path. Failures, cancellations, missing selection and unexpected
skips fail the gate. Existing advisory jobs remain advisory.

## Stacked PRs

A PR whose base is another PR's branch (not main) runs only the Vitest files
related to its own change. Everything else runs the full suite: a PR into
main, the merge queue, pushes to main and manual runs. Typecheck, lint, the
guard scripts and every other job always run in full.

A stacked PR also runs no macOS job: CI's `macOS smokes` job is skipped (the
`CI` gate expects it skipped) and the end-to-end workflow's `native-component`
matrix drops `macos-latest`. The account runs five macOS jobs at a time; with
seventy-odd stacked PRs each asking for two, macOS jobs queued for hours until
GitHub dropped them ("The job was not acquired by Runner of type hosted even
after multiple attempts"), and every gate ended red with no macOS log. The PR
into main, the merge queue, main and manual runs keep every macOS job.

`scripts/ci-scope.mjs` takes the PR's merge-base diff and picks the full suite
anyway when any changed path:

- changes how tests run: any `package.json`, `pnpm-lock.yaml`,
  `pnpm-workspace.yaml`, `.npmrc`, `.nvmrc`, `.node-version`, a vite or vitest
  config, any `tsconfig*.json`, anything under a `testing/` folder (setup,
  fakes, fixtures, the shard sequencer and retry runner), `.github/`, or
  `scripts/ci-scope.mjs` itself;
- is not a module the import graph can follow: anything but a JS or TS
  module or `src/locales/*.json` (docs Markdown aside), such as an SVG, a Go
  fake, a JSON fixture or a Markdown prompt that a test reads from disk;
- no longer exists (deleted, or the old side of a rename);
- would make the list longer than Windows lets one variable or command be.

Otherwise each Vitest shard runs `vitest related <paths> --shard=n/8`
(`scripts/testing/vitest-related.mjs`), which runs every test file that is,
or imports, a changed path. `vitest related` and `--changed <base>` walk the
same graph (each test's vite transform, static and dynamic imports), but
`related` takes the exact list the full-suite rules above were checked
against, and it can add what the graph cannot see. Many e2e files start the
harness server as a child process (`node server/index.ts`), so when the
change touches `server/`, `shared/`, `enterprise/` or any file the server's
entry points reach through relative imports, the test files and test helpers
that name `server/index.ts` are added to the list. An empty selection passes
with a notice. The changed-only shards are named `..., changed only)` and go
through the same `CI` gate, which refuses a changed-only run on anything but
a pull request; `scripts/release-ci.mjs` never counts one as proof.

When a stacked PR's base becomes main (the PR below it merged), nothing new is
pushed, so `ci-retarget.yml` starts ci.yml on the PR's branch as a manual run:
the full suite, reported as the same `CI` check on the same head commit.

What changed-only can miss: a test that reaches changed code only through a
child process other than the harness server, a path built at run time, or a
file read from disk under a module extension. Those still run in full on the
PR into main (after a retarget too), in the merge queue and on main.

The separate shared-terminal smoke workflow is manual-only: its tests already
run in the Windows Vitest/Electron jobs.

## Vitest shards

The suite runs one file at a time, so a shard takes as long as its files added
up. Vitest's own `--shard` deals out equal numbers of files, and in October
2026 that put three of the four slowest e2e files in one shard: about 24
minutes of tests on Windows against 13 to 16 for the others, and every PR
waited for it. `scripts/testing/duration-sequencer.ts` deals the files out by
recorded time instead (eight shards per platform), slowest first, each to the shard with the least time so
far. The times are `scripts/testing/vitest-shard-weights.json`: each file's
median seconds on the Windows runners, for every file over five seconds and
every e2e file. A file not in it counts one second, or the median e2e time if
it is an e2e file. Every file still runs exactly once, and each shard job logs
a `duration-sequencer:` line with its share.

Refresh the times from a few recent green runs when shards drift apart:

```sh
node scripts/testing/update-shard-weights.mjs --run <run id> --run <run id> --run <run id>
```

Deleting or renaming a test file in the weights fails
`scripts/testing/duration-sequencer.test.ts` until its entry is removed or
refreshed. A refresh moves some files to other shards; a failure that appears
only after one is a real ordering dependency between test files.

## macOS runners

The account runs at most five macOS jobs at a time, and a PR used to queue
seven (then four Vitest shards, two smokes, the iOS job with its hour-long
simulator suite). With 25 open PRs the macOS jobs waited a median of six and a
half hours. Now:

- A PR runs the Vitest shards on Ubuntu and Windows; main pushes, merge groups
  and manual runs add the macOS shards. Only a couple of test blocks are
  macOS-only.
- Every PR's macOS checks are one job: the packaged-server smoke and the
  Electron smokes.
- A new push to a PR cancels that PR's older run of ci.yml, and of the docker,
  end-to-end acceptance, Windows browser vendor and docs workflows. Their
  groups are named by the PR number; every other run gets a group of its own
  (or main's one-running, one-waiting lane in ci.yml), so nothing on main is
  cancelled.
- `ci-stop-closed.yml` cancels a PR's CI run when the PR is merged or closed. PR runs share a group named by the PR number (`ci-pr-<n>`), never by `github.ref`: a merged PR's closed event reports the base branch as `github.ref`, which made every merge cancel main's CI (fixed Oct 3 2026).

## Main and releases

Main keeps one CI run going and one waiting. Each merge replaces the waiting
run, and the running one always finishes, so a burst of merges costs two full
runs instead of one per merge (fifteen queued behind each other in October
2026, with the release waiting behind them).

`release.yml` ships only a commit whose code passed CI
(`scripts/release-ci.mjs`, overlapping the platform builds). A run counts only
when its `CI` gate passed and every vitest job actually ran and passed, so a
scoped run (docs- or version-only, vitest skipped) is never proof. The script
accepts, in order:

1. a finished run on the release commit itself;
2. a finished push, merge-queue or manual run on any commit with the same git
   tree. This is the all-OS manual run `prepare-release.yml` starts on the
   `release/v<version>` branch, whenever main did not move before the merge;
3. when the release commit's only change from its parent is `package.json`'s
   `"version"` (all the bump touches), the parent's proof by 1 or 2. A parent
   run still going is waited for; a red parent, or one that skipped its
   tests, never counts.

If none of these exists and main's run for the commit was replaced, never ran
or skipped the tests, the script starts CI on the commit in its own lane: a
`release-ci/v<version>` branch that no merge can touch, deleted afterwards. A
red verdict stops the release; re-run the failed CI jobs
(`gh run rerun <id> --failed`), and the waiting release picks up the new
attempt. A red where every failed job never started a step (a macOS runner
"failed to be acquired") is not a verdict. On the release lane's own run the
script re-runs the failed jobs once itself
(`POST /actions/runs/<id>/rerun-failed-jobs`, which the job's
`actions: write` allows) and keeps waiting. Main's run is never re-run that
way: a re-run joins main's concurrency group, where it would cancel the
newest merge's waiting run and re-run main-only deploys from an older tree.
The script starts CI in the lane instead. A manual release can skip the
wait with `ship_without_ci`, for emergencies only.

## Flaky tests and Windows timeouts

Known flaky tests are listed in `scripts/testing/ci-retry-list.json`: file,
full test name (describe blocks and test joined with ` > `), owner, the
evidence, and the date it was listed. In CI only (`CI=true`), the repo's
vitest runner (`scripts/testing/ci-retry-runner.ts`) gives each listed test
two retries; nothing else is retried, and local runs never retry. Retries
are bounded per file: once a listed test fails all three attempts, that is a
real failure, and the file's later listed tests get no retry. Otherwise a
regression that breaks a whole fixture (six listed tests share
`server/delta-context.e2e.test.ts`) would triple their wall time and push the
Linux shard past its 30-minute cap, and a timed-out job loses the failing
tests' annotations and this summary. The cost: a real flake listed after a
broken test in the same file is not retried in that run. A listed
test that needed a retry is written to the vitest job's summary and raised as
a warning annotation (`scripts/testing/ci-retry-summary.mjs`), so a flake
that passed is still seen. Fix the test, then delete its entry;
`scripts/testing/ci-retry-list.test.ts` fails on an entry whose test no longer
exists.

Windows runners run the suite about 1.45x slower than Linux. Every test and
hook timeout doubles there (`server/testing/host-timeout.ts`): the defaults in
`vite.config.ts`, and a test's own timeout written as `hostTimeout(ms)`. Linux
and macOS keep the strict numbers, such as the 120 s budget for the
3,000-file checkpoints test.

The packaged-server smoke asks the OS for free ports (listen on port 0)
instead of picking them at random: a random pick inside a range Windows
reserves failed with `listen EACCES 127.0.0.1:497xx`.

## Tests and scripts that start a server

No test and no verification script starts a Hattera server, the CLI, the
companion, the desktop app (Electron) or a browser on a person's computer
unless that person opens the guard. About 250 test files start one, and
neither a file's name nor its folder says which.

The guard is closed by default. Two things open it:

- GitHub Actions, which sets both `CI=true` and `GITHUB_ACTIONS=true`. One of
  the two is not enough.
- A person, for one command: `HATTERA_ALLOW_TEST_SERVERS=1 pnpm verify:hattera`.
  Agents do not set it.

`pnpm hattera`, `pnpm dev:server` and `scripts/start-hattera-local.ts` are not
guarded: they start the real app for a person.

Inside vitest, `server/testing/server-start-guard.ts` sits under
`node:child_process` and looks at what is being started: the server's or the
CLI's own file, the companion, a `control-hattera.ts` launch, code or a script
that calls one of the launchers, a script that carries the assertion below,
Electron, or a browser. Scripts run by hand call `assertMayStartServer`
(`scripts/testing/may-start-servers.mjs`), directly or through a launcher such
as `launchVerificationServer`. They ask at the last moment before a start, so
a test of how bad input is refused still runs. A test that needs the real entry
of the CLI or the companion only to see it refuse runs it under
`server/testing/cannot-serve.mjs`, where it can listen on nothing.

On a person's computer a test that was refused is skipped, with the reason as
its note. `pnpm test` goes on through every step, leaves out the packaged
server smoke, and ends with one note about all of it. It is the last thing
printed, and the command succeeds when everything that did run passed:

```
 NOT EVERYTHING RAN: 41 tests in 6 files and 1 check did not run on this computer.
   38 tests in 5 files and 1 check: would start a Hattera server
   3 tests in 1 file: would start a browser
```

That says nothing about what the note lists: GitHub Actions runs it. Only a
test that could not run is skipped; a real failure stays a failure, and so does
an error in a suite's teardown. When a suite's setup catches the refusal and
goes on, its tests keep their own results and the note names the file. When
`CI` is set and the guard is closed, a refusal fails the test or the script, so
a CI job can never skip its server tests quietly.

When a person opens the guard, the run says so in its first lines. If you see
that and did not type the switch, it is set in your shell: `unset
HATTERA_ALLOW_TEST_SERVERS`, and take it out of the shell profile.

Electron smokes go through `scripts/run-electron-smoke.mjs`, which asks before
it opens Electron. Someone who types `electron scripts/smoke-...` has already
opened it; the script then leaves before Electron is ready, with no window.

The guard stops accidents. It does not stop someone who sets the variables on
purpose, and these ways round it are known:

- a child process that starts a server itself, when it is neither a launcher
  nor a script with the assertion (a shell script file, a helper a test wrote);
- a worker thread, which has a `child_process` of its own;
- `node-pty`, which starts programs without `child_process`;
- a container started with Docker or Podman from a test;
- a server or a browser copied to a name the guard does not know;
- `node --test` files (`electron/*.node-test.mjs`), which have no vitest setup:
  the one that starts Electron asks for itself;
- a vitest run with a config that does not load the setup;
- a server imported into the test's own process.

`pnpm check:server-starts` fails CI when a file sets the switch or pretends to
be GitHub Actions, when a script or a test helper starts one of these without
asking, when a test mocks `node:child_process` and starts a server too, when a
vitest config leaves the guard out, and when a test imports the server. It reads
text, so it does not see:

- a variable whose name is put together while running
  (`env["HATTERA_ALLOW_" + rest]`);
- whether a script asks before every one of its starts, only that it asks;
- a start in the product's own folders (`server/`, `electron/`, `companion/`
  outside their test folders), which start the real app;
- a start written in a way its patterns do not know, such as a path built from
  variables, and any start in a language other than JavaScript.

## Required check

The `main-ci-gate` ruleset requires the single `CI` check (it replaced the
three legacy `typecheck + test (<os>)` names in September 2026). Renaming the
`gate` job needs the ruleset updated first, or every PR waits forever.
