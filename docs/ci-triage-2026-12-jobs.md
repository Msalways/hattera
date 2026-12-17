# CI triage: the non-vitest jobs on main (December 2026)

Evidence: main at 2e5ce4ad (release 1.1.1). CI run 47248897057, "Hattera
end-to-end acceptance" run 47248897014 and "Docker image" run 47248897018,
all on e8655cd2. None of these jobs has passed in the last 100 runs of either
workflow. The vitest shards are triaged separately (server/companion/scripts/
evals lane and src/shared/locales lane); this page covers every other job.

## Shared causes first

Three causes explain most of the red jobs:

1. **Session-less loopback is no longer the owner on a self-hosted server.**
   The rebrand (3e7fe970) made a bare `node server/index.ts` default to
   `service` loopback trust (`self-hosted default`); only the local web CLI
   launcher, the desktop app and an explicit `OMB_LOOPBACK_TRUST=owner` keep
   `owner`. `scripts/control-hattera.ts` was updated to opt its fixtures in;
   four other harnesses were not, so their admin calls now get
   `403 forbidden: on this shared server a local request without a session may
   only use the service routes`, and admin-only fields (the edition notice)
   are stripped. Hits: open-source edition boot, behaviour evals (local VM
   world), macOS approval-mode smoke, Docker provider-install and enterprise
   checks.
2. **Electron and the server disagree on the desktop owner header.** The
   rebrand renamed Electron's header to `X-Hattera-Desktop-Owner`; the server
   still reads `x-openmausbot-desktop-owner`. Every packaged mutation is
   refused with 403. A product bug that also fails the Linux package smoke.
3. **Tests or scripts that went stale against intended product changes**
   (the thinking-timer UI test after the live-turn rework and the shared
   duration format; Windows runner tooling).

## Table

| Job (workflow) | Failing step | First real error | Cause class | Cause | Repro on this Mac | Fix |
|---|---|---|---|---|---|---|
| open-source edition builds without enterprise/ (CI) | The server boots and reports the open-source edition | `/api/edition` returned `{"edition":"oss","features":[]}`, so `grep 'no enterprise layer exists'` failed | stale workflow | Shared cause 1: the notice is admin-only and the step's bare boot is now `service` | Yes: same boot from a copy without `enterprise/` | Step opts its fixture into `OMB_LOOPBACK_TRUST=owner`; passes locally (`{"edition":"oss",...,"notice":"OMB_LICENSE_KEY is set but no enterprise layer exists at ..."}`) |
| behavior evals (offline tiers 1-3) (CI) | Eval vitest gate | `bot create failed: {"error":"forbidden: on this shared server ..."}` in `lazy-*` scenarios and `local-vm-world.test.ts` | stale test harness | Shared cause 1: `evals/runners/local-vm-world.ts` boots a bare server and creates bots | Partly: the 403 is gone locally; the full gate times out here because this machine runs at load 80 to 120 (the server takes about 27 s to boot against a 20 s wait) | Eval world opts into owner. Verify in CI |
| macOS smokes (packaged server + Electron) (CI) | Verify native approval mode transitions | `TypeError: Cannot read properties of undefined (reading 'id')` at `smoke-approval-modes.cjs:144` (`POST /api/bots` returned 403, so `.body.bot` is undefined) | stale smoke script | Shared cause 1 | Yes: with the fix, the approval smoke passes end to end here ("Approval smoke passed") when its 30 s boot wait is lengthened for this loaded machine (that change was not kept). `pnpm test:packaged-server` passes. The two later steps (app permissions, phone relay), which never ran in CI, timed out here under load and remain unverified | Smoke opts into owner. Verify in CI |
| package + smoke (Ubuntu 24.04 x64) (CI) | `pnpm smoke:linux-package` | `[smoke] renderer-failed Error: desktop mutation capability failed: 403 Forbidden` | product bug | Shared cause 2 | Contract only: the new `pnpm test:electron` check fails before the fix and passes after (669 pass) | Electron sends the server's header name again; a contract test in `pnpm test:electron` pins the two. Verify in CI |
| renderer smoke (control-hattera ui, Ubuntu 24.04) (CI) | Drive the real renderer | 1:1 case: `the thinking readout to appear did not happen within 15000ms (last: null)`; group case: `expected -1 to be greater than or equal to 0` | stale test | The live-turn rework (22a65f1d) deliberately replaced the 1:1 mascot, phrases and timer with one "Working…" anchor, so there is no 1:1 readout; RC-3 (1f8c3fdd) moved the timer to the shared duration format (`42 sec`, `1 min 5 sec`), which the test's `42s` parser returns -1 for | Attempted: the fixture server did not become ready within its wait at load 140 | Parser reads the shared format; the 1:1 case asserts the current anchor (present across a switch, no timer, stamp unchanged). Owner call: if the 1:1 timer should return, that is a product fix instead. Verify in CI |
| Windows CUA host smoke (CI) | `pnpm build:cua:win && pnpm smoke:cua-win` | `downloaded CUA Driver does not report version 0.28.2` after the sha256 check passed | runner environment | PowerShell `Expand-Archive` run from Node exits 0 on the current windows-latest image while extracting nothing; upstream OpenMausBot hit and fixed the same (0af84856) | No (Windows only) | Extract with `System32\tar.exe` and fail plainly when no `cua-driver.exe` appears. Verify in CI |
| native-component (ubuntu-latest) (E2E) | platform-install-contracts | `server/engine-install.test.ts` fails (same 2 tests fail on macOS here: `serverInstallFor` returns null; npm failure text no longer quotes npm's `404 Not Found`) | stale test or product change | Same test file fails in the vitest shards; owned by the server vitest lane | Yes (fails the same way) | Not changed here: left to the server lane to avoid two fixes of one file |
| native-component (macos-latest) (E2E) | application-contracts | `collaboration-execution.e2e.test.ts`: Bob to Alice job ends `failed`; `collaboration.e2e.test.ts`: the "Remote link fixture" reply never arrives | product or fixture bug (open) | Both stall when a peer's claudeAgent fixture should answer remote work; the same files fail in the vitest shards (there for missing Go) | No: needs Go, which this machine lacks | Not fixed. Needs a Go toolchain and the server lane's view of the collaboration fixture |
| native-component (windows-latest) (E2E) | preparing isolated browser tooling | `Browser preparation did not produce a Chrome executable.` after `agent-browser: Chrome is ready` | stale script vs runner | agent-browser picks its browsers folder with Rust `dirs::home_dir`, which on Windows ignores `USERPROFILE`, so Chrome for Testing lands under the real profile, not the tools directory | No (Windows only) | On Windows also look under the profile folder (unit tested). Verify in CI; the later stages are the same as macOS and may hit the open collaboration failures |
| build image + boot smoke (Docker image) | Install every offered provider through the running server API | `GET /api/instances: 403 {"error":"forbidden: on this shared server ..."}` | stale workflow | Shared cause 1 (also the next step: the enterprise check reads the admin-only edition notice) | Attempted: the local Docker daemon went away mid-build (vite stage), so the image was not reproduced here | Both fixture containers opt into owner. Verify in CI. Open after that: the "tenant stack" step mints a pairing code with `docker compose exec omb node dist-server/pair-cli.js`, a separate process without the serving CLI's owner token; under `service` trust `mintPairing` refuses with `SERVICE_TRUST_HELP` by design ("self-hosting keeps its sign-in requirement"). That step needed an owner decision (pair through email or GitHub sign-in, or a deployment setting), not a silent opt-in. Decided: a one-time setup code. While no owner device is paired, the server writes one to its log (server/setup-code.ts); the step reads it from `docker compose logs`, pairs with it, and checks that `pair-cli` inside the container is still refused |

The "open-source edition" job is not in the `CI` gate's needs but failed on main too.

Jobs that passed on that run and are not covered: typecheck + lint, packaged
server smoke (ubuntu, windows), cloudflared installer (Linux ARM64),
control-plane, deploy composio broker. `CI` is the aggregate gate and goes
green when its needs do.

## Not reproducible on this Mac

Windows CUA, Windows native-component and the Linux package smoke need their
runners. The collaboration E2E needs Go. Timing-sensitive local runs (evals,
Electron smokes) were slowed by sibling work on the same machine (load average
80 to 120 on 8 cores); where a full pass was out of reach, the run was taken
past the step that failed in CI and the result says so.
