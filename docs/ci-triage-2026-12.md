# CI triage, December 2026: server-side vitest

Main's CI run 47248897057 (2e5ce4ad, release 1.1.1) failed in every vitest
shard. This is the server part: failures under `server/`, `companion/`,
`scripts/` and `evals/`. The UI part (`src/`, `shared/`, locales) and the
non-vitest jobs are triaged in their own lanes.

OS columns: M macOS, U Ubuntu, W Windows, from the CI log. The log has no
Ubuntu shard 3, so a file missing a U may still fail there. "verify in CI"
marks a fix that could not be run on this machine (macOS only). Every
fixed file passes alone on macOS; Windows and Linux results are still to be
seen in CI.

## Cause classes

Counts are failing tests, each counted once at its highest count on any OS
(178 in all; a parametrized test counts once per case).

| Class | Tests | What it means |
|---|---|---|
| Stale test | 169 | The product changed on purpose, with a commit or comment saying so, and the test did not follow |
| Product bug | 5 | The test is right; the product was fixed |
| Runner or machine dependency | 2 (+1 local only) | The test needs something a runner lacks |
| Flaky or unexplained | 1 | Seen once, cause not found from the log |
| Needs a product decision | 1 | Left failing |

## Stale tests

### S1. Self-hosted loopback trust became `service` (3e7fe970)

`resolveLoopbackTrust` (server/request-auth.ts, doc comment) now gives a bare
loopback request owner trust only for the local CLI launcher or an explicit
`OMB_LOOPBACK_TRUST=owner`. Fixtures that drive their disposable server as
its owner set neither, so admin calls got 403 "on this shared server a local
request without a session may only use the service routes". Fix: opt in
explicitly, as 64 fixtures already did; fixtures that test service trust or
a Cloud home on purpose keep it.

| File > test | OS | Status |
|---|---|---|
| server/post-to-room.test.ts (26 tests) | M U W | fixed, passes on macOS |
| server/remote-sessions.test.ts (14) | M U W | fixed, passes on macOS |
| server/people-invite.test.ts (5) | M U W | fixed, passes on macOS |
| server/thread-aware-bots.e2e.test.ts (11) | M W | fixed, passes on macOS |
| server/usage-attribution.e2e.test.ts (7) | M U | fixed, passes on macOS |
| server/group-local-vm.e2e.test.ts (44) | M U W | fixed, passes on macOS |
| evals/evals.test.ts: lazy-claim-rejection, lazy-claim-screenless, lazy-computer-claim (via evals/runners/local-vm-world.ts) | M U W | fixed, passes on macOS |
| evals/runners/local-vm-world.test.ts > installSkill | M W | fixed, passes on macOS |
| server/cloud-move.e2e.test.ts (file) | M U W | fixed, passes on macOS |
| server/cloud-personal.e2e.test.ts (file) | M U W | fixed, passes on macOS |
| server/full-access-workflows.e2e.test.ts (restart path) | M U W | fixed, passes on macOS |
| server/shared-computers.gate.test.ts (file) | M W | fixed, passes on macOS |
| server/card-answerers.e2e.test.ts (2) | M U | fixed, passes on macOS |
| server/admin-activity.e2e.test.ts (3) | M U | fixed, passes on macOS |
| server/claude-account-api.test.ts (5) | M U W | fixed, passes on macOS |
| companion/test/proxy.test.ts (7) | M U W | fixed, passes on macOS |
| server/workspace-backup-workflow.test.ts (restart in scripts/verify-workspace-backup.ts) | M W | fixed, passes on macOS |

### S2. Widening a working bot needs proof of the person (fbe5fbb9, 690c4024)

An Origin header no longer proves the person. While any bot works, widening
a bot needs a paired session or the desktop owner capability, else 409.
Tests that used an Origin header, or widened one bot while another worked,
now act as the desktop app or a paired session.

| File > test | OS | Status |
|---|---|---|
| server/external-runtime-busy.e2e.test.ts (2) | M W | fixed, passes on macOS |
| server/room-coordination.e2e.test.ts (3 section-move tests) | M U W | fixed, passes on macOS |
| server/index.test.ts > refuses approval-level changes while a bot is working | M W | fixed, passes on macOS |
| server/index.test.ts > loads the browser tools up front only when the browser is the conversation's place in room turns | M W | fixed, passes on macOS |
| server/decision-log-wiring.test.ts > a webhook turn's card is logged as unattended | M | fixed, passes on macOS |
| server/independent-threads-api.test.ts > keeps A and B independent... | M W | fixed, passes on macOS |
| server/mcp-selection.e2e.test.ts > validates MCP grants... | M W | fixed, passes on macOS |
| server/tool-scope.e2e.test.ts > refuses selection changes... | M U W | fixed, passes on macOS |

### S3. server/index.ts only boots; the harness is server/runtime.ts (9e857aad)

| File > test | OS | Status |
|---|---|---|
| server/turn-continuation.test.ts (file, "section moved") | M U W | fixed, passes on macOS |
| server/turn-watchdog.test.ts (2) | M W | fixed, passes on macOS |
| server/managed-desktop-cleanup.test.ts (file) | M U W | fixed, passes on macOS |
| server/managed-policy.test.ts (2) | M U W | fixed, passes on macOS |
| server/long-running-chief.e2e.test.ts (9, server/testing/stall-clock-hooks.mjs patched index.ts) | M U W | fixed, passes on macOS |

### S4. Rebrand names (3e7fe970)

| File > test | OS | Status |
|---|---|---|
| server/bot-folder.test.ts > lives under DATA_DIR/bots/<id> (fresh home is ~/.hattera) | M U W | fixed, passes on macOS |
| server/legacy-migration.test.ts (~/.opengrokbot moves to ~/.hattera) | M U W | fixed, passes on macOS |
| companion/test/control.test.ts > publishes and withdraws only a complete HTTPS origin | M W | fixed, passes on macOS |
| server/index.test.ts > previews the system prompt... (persona is 74 bytes) | M W | fixed, passes on macOS |

### S5. Chief bot creation (4a538ab6 signed-out engines, 0a228c04 saved model choices)

| File > test | OS | Status |
|---|---|---|
| server/comms.test.ts > lets a section Chief create a safe operator and delegate work to it | M W | fixed, passes on macOS |
| server/bot-visibility.e2e.test.ts > gives a bot a restricted Chief creates the Chief's own audience | M U | fixed, passes on macOS |
| server/cline-engine.e2e.test.ts > offers configured Cline to Chief team setup... | M W | fixed, passes on macOS |

### S6. Other intended changes

| File > test | OS | Evidence | Status |
|---|---|---|---|
| server/engine-install.test.ts > installs into a verified app-owned prefix... | M | f75c9738: the install line is read for this OS only; the test offered a linux line | fixed, passes on macOS |
| server/engine-install.test.ts > reports a failed install... | M U | f75c9738: npm's 404 is said in plain words | fixed, passes on macOS |
| server/claude-account-api.test.ts > enforces JSON, validation... (found once the S1 fix let it run) | M U W | 3e7fe970 dropped the Claude-only guard on renaming an account; only the credential directory stays Claude-only | fixed, passes on macOS |
| server/drivers/capability-fields.test.ts > registers no driver that runs a turn somewhere other than its own engine | M U W | the registry decodes a driver's config before create(); the test passed the raw envelope, which the Grok driver now reads at create time (3e7fe970) | fixed, passes on macOS |

## Product bugs

| File > test | OS | Cause | Status |
|---|---|---|---|
| server/config.test.ts > changedInstanceIds > replaces only the engines whose launch config a save changed | M U W | the workspace OpenAI-compatible key and URL were injected into the Amazon Bedrock instance (87ea53f8), so saving it restarted Bedrock | fixed in server/config.ts, passes on macOS |
| scripts/docker-image.test.ts (3 tests) | M W | the licence COPY steps (ad3c7b59, a1cfa279) sat in the shared runtime stage beneath Caddy, Grok and the engines, so a licence edit re-pulled them | fixed in the Dockerfile, passes on macOS |
| scripts/testing/index-route-ratchet.test.ts | M U W | three route guards were added to server/runtime.ts against server/routes/README.md: stop-thread and cancel-request (fe9c3848), bot capabilities (137af9f0) | moved to server/routes/chief-thread-control.ts (new internal route table) and server/routes/bot-capabilities.ts, passes on macOS |

## Runner or machine dependencies

| File > test | OS | Cause | Status |
|---|---|---|---|
| server/collaboration.e2e.test.ts, server/collaboration-execution.e2e.test.ts | M | the fixture builds a Go helper; the macOS runner image has no Go on PATH | the vitest job sets up Go on macOS, as private-network.yml does; verify in CI |
| scripts/build-model-catalog.test.mjs > is checked out with LF on every platform | local only | runs `git check-attr`; this machine's clones keep the git directory outside the tree, so plain `git` sees no repository. Passes in CI | not changed |

## Flaky or unexplained

| File > test | OS | Note |
|---|---|---|
| server/comms.test.ts > tells an asker why its teammate's turn failed, in the provider's words | W | `fetch failed` (ECONNRESET) with no server output in the log; passes on macOS. Possibly a knock-on of the earlier failing test in the same file. Verify in CI |

## Needs a product decision (left failing)

| File > test | OS | Decision |
|---|---|---|
| server/phone-secret.test.ts > opens an envelope produced by Apple's CryptoKit HPKE implementation | M U W | 3e7fe970 renamed the HPKE info string from "OpenMausBot phone credential v1" to "Hattera phone credential v1". The test vector was sealed by CryptoKit with the old string, so a phone app that still uses it can no longer deliver credentials. Either keep the old string as the wire identifier (as the `openmausbot:phone-secret-key` message type was kept), or ship the phone app with the new string and regenerate the vector with CryptoKit |

## Not in this lane

`electron/diagnostics.test.mjs` and `electron/skin-overlay.test.mjs` also
fail in the vitest shards (M U W); they are neither server nor UI files.
