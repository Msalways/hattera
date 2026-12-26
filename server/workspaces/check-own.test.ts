// Work must not be able to change its own checks: what a done, a merge and a
// worker's own run_checks say when the work's change touched what judges it.
// Real git work copies and a real hattera.db; the check commands are node
// one-liners that always pass, so only the change decides the state. No
// engine, server or keychain.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createDelegateInternal, DELEGATED_RESULT_PATH, RUN_CHECKS_PATH } from "../routing/delegate-internal.ts";
import type { DelegatedResult } from "../routing/delegate.ts";
import { matchOutcome, readMatchFacts } from "../routing/match-record.ts";
import { createStartCheckStore } from "./check-rerun.ts";
import { checkStateText } from "./check-state.ts";
import { ownChecksNotices } from "../needs-you/own-checks.ts";
import { settleDelegatedRun, startRoutingSpine, stopRoutingSpine } from "../routing/spine.ts";
import type { BotRecord } from "../store.ts";
import { checkUnstructured } from "../routing/unstructured.ts";
import { isProgramFile, isTestFile, makeChange, packageChange, parseHunks, settingsChange, testChange, testMark, type Hunk } from "./check-own.ts";
import { integrate } from "./integrate.ts";
import { spineProject } from "../testing/spine-project.ts";
import { mainGit, worktreeGit } from "../testing/workspace-fixture.ts";
import type { CheckState } from "../../shared/check-state.ts";
import { CHANGED_FILES_ARG, type ProjectCommand } from "../../shared/projects.ts";
import { UNCHECKED_ASSURANCE, UNKNOWN_AUTH, type EngineCapability, type ModelIdentity, type PoolEntry } from "../../shared/routing.ts";
import { reviewWaitingItem, spineReviewWaitingFacts } from "../needs-you/review-waiting.ts";
import { createRunSource, runItems } from "../needs-you/runs.ts";
import { ensureReview, type ReviewStartContext } from "../routing/review-start.ts";
import { UNKNOWN_HEADROOM } from "../routing/router.ts";

afterEach(() => stopRoutingSpine());

type Files = Record<string, string | null>;
/** Always passes, and names the script the project's own test command runs. */
const PASSES: ProjectCommand = { kind: "test", cmd: [process.execPath, "-e", "", "--", "npm", "test"], cwdRel: "" };

function write(root: string, files: Files): void {
  for (const [name, text] of Object.entries(files)) {
    if (text === null) rmSync(join(root, name));
    else {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), text);
    }
  }
}

const TEST = `import { expect, it } from "vitest";
import { sum } from "./sum";

it("adds", () => {
  expect(sum(1, 2)).toBe(3);
  expect(sum(0, 0)).toBe(0);
});
`;
const PACKAGE = (more: object = {}, scripts: object = {}) => `${JSON.stringify({ name: "app", version: "1.0.0", scripts: { test: "node tools/run.mjs", start: "node src/sum.ts", ...scripts }, dependencies: { left: "1.0.0" }, ...more }, null, 2)}\n`;
const BASE: Files = {
  "src/sum.ts": "export const sum = (a: number, b: number) => a + b;\n",
  "src/sum.test.ts": TEST,
  "tools/run.mjs": "process.exit(0);\n",
  "package.json": PACKAGE(),
  "Makefile": "test:\n\tnode tools/run.mjs\n",
  "vitest.config.ts": "export default {\n  test: {\n    coverage: { thresholds: { lines: 80 } },\n    testTimeout: 5000,\n  },\n};\n",
};

const VITEST = `${JSON.stringify({ name: "app", scripts: { test: "vitest run" }, devDependencies: { vitest: "^4" } }, null, 2)}\n`;

/** As the project's own tests would: fails while the test that was there is,
 * so work that took it out passes only its own checks. */
const HELD: ProjectCommand = { kind: "test", cmd: [process.execPath, "-e", "process.exit(require('fs').existsSync('src/sum.test.ts') ? 1 : 0)"], cwdRel: "" };
/** Fails only while the test is there and the work added a file beside it. */
const ALONE: ProjectCommand = { kind: "test", cmd: [process.execPath, "-e", "const f = require('fs'); process.exit(f.existsSync('src/sum.test.ts') && f.readdirSync('src').length > 2 ? 1 : 0)"], cwdRel: "" };
const FAILED = { kind: "start_checks_failed", startChecks: { outcome: "failed" } };

/** Changed its own checks at `files`, and passes the ones it started with. */
const settled = (...files: object[]) => ({ kind: "passed", ownChecks: { files }, startChecks: { outcome: "passed" } });
function expectUntouched(state: CheckState | undefined): void {
  expect(state?.kind).toBe("passed");
  expect(state).not.toHaveProperty("ownChecks");
}

/** What the match record reads, as if no review had been asked for. */
const unreviewedFacts = (spine: ReturnType<typeof startRoutingSpine>) => ({ ...readMatchFacts(spine.hdb.db), chains: new Map() });

let threads = 0;
/** A delegated run on a work copy that starts at BASE and commits `change`.
 * `off`: its role's work is never reviewed; `nested`: another run asked. */
async function work(change: Files, commands: ProjectCommand[] = [PASSES], low = false, more: Files = {}, how: { off?: true; nested?: true } = {}) {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-own-")), appVersion: "9.9.9" });
  if (how.off) {
    spine.hdb.db.prepare(`INSERT INTO role_definitions (role_id, version, writer_class, may_delegate, output_schema, assurance_json, created_at, created_by)
      SELECT role_id, version + 1, writer_class, may_delegate, output_schema, ?, created_at, created_by FROM role_definitions WHERE role_id = 'builder' ORDER BY version DESC LIMIT 1`).run(JSON.stringify(UNCHECKED_ASSURANCE));
  }
  const parent = how.nested ? spine.delegations.open({ botId: "helper-bot", roleId: "builder", threadId: `t-parent-${threads + 1}`, requested: { instanceId: "acct-a", model: "a-mid" }, audience: ["owner"],
    requester: { botId: "lead", threadId: "t-lead" } }) : null;
  const project = await spineProject(spine, { commands });
  const main = project.repos.app!;
  write(main, { ...BASE, ...more });
  mainGit(main, "add", "-A");
  mainGit(main, "commit", "-q", "-m", "base");
  const slice = await project.slice(`own-${++threads}`, {}, { commit: false });
  write(slice.path, change);
  worktreeGit(slice.path, "add", "-A");
  worktreeGit(slice.path, "commit", "-q", "--allow-empty", "-m", "work");
  const threadId = `t-own-${threads}`;
  const asked = { botId: "builder-bot", roleId: "builder", requested: { instanceId: "acct-a", model: "a-mid" }, audience: ["owner"], workspaceId: slice.workspace.id,
    ...(low ? { risk: { level: "low" as const, source: "lead" as const, reason: "small", raisedAt: null, area: null } } : {}) };
  const { id } = parent ? spine.delegations.openWaiting({ ...asked, parentRunId: parent.id, requester: { botId: "helper-bot", threadId: parent.threadId! } })
    : spine.delegations.open({ ...asked, threadId, requester: { botId: "lead", threadId: "t-lead" } });
  if (parent) spine.delegations.assign(id, "builder-bot", threadId);
  spine.delegations.starting(threadId);
  const handle = createDelegateInternal({ spine: () => ({ ...spine, checks: project.checks }) } as never);
  /** What run `runId` in `thread` can do. */
  const worker = (runId: string, thread: string) => {
    const call = async (path: string, body: unknown) => (await handle("POST", path, async () => body, { threadId: thread, depth: 9, openedThreads: 0, delegatedRunId: runId }, { id: "builder-bot" } as BotRecord))!;
    return {
      id: runId, threadId: thread, call,
      done: () => call(DELEGATED_RESULT_PATH, { status: "done", summary: "s" }),
      settle: () => settleDelegatedRun(thread, { ok: true, reply: "last words", failure: "" })!,
      run: () => spine.runs.get(runId)!,
      state: () => (spine.runs.get(runId)!.result as DelegatedResult | null)?.checkState,
    };
  };
  return {
    spine, project, slice, ...worker(id, threadId),
    notices: () => ownChecksNotices(spine, 0),
    /** Another run, by default a redo of the first in the same work copy. */
    next: (previousRunId: string | null = id, workspaceId = slice.workspace.id) => {
      const thread = `t-own-${++threads}`;
      const run = spine.delegations.open({ botId: "builder-bot", roleId: "builder", threadId: thread, requested: { instanceId: "acct-a", model: "a-mid" }, audience: ["owner"],
        requester: { botId: "lead", threadId: "t-lead" }, workspaceId, ...(previousRunId ? { previousRunId } : {}) });
      spine.delegations.starting(thread);
      return worker(run.id, thread);
    },
  };
}

/** The check state of a done whose work is `change`. */
async function stateOf(change: Files) {
  const one = await work(change);
  expect(await one.done()).toMatchObject({ status: 200 });
  return one.state();
}

describe("a done whose work changed what judges it says so, and has to pass what it started with", () => {
  it.each<[string, Files, string]>([
    ["deletes a test", { "src/sum.test.ts": null }, "src/sum.test.ts"],
    ["empties a test file", { "src/sum.test.ts": "" }, "src/sum.test.ts"],
    ["removes an assertion", { "src/sum.test.ts": TEST.replace("  expect(sum(0, 0)).toBe(0);\n", "") }, "src/sum.test.ts"],
    ["changes what a test expects", { "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(4)") }, "src/sum.test.ts"],
    ["skips a test in place", { "src/sum.test.ts": TEST.replace('it("adds"', 'it.skip("adds"') }, "src/sum.test.ts"],
    ["lowers a threshold in a config", { "vitest.config.ts": BASE["vitest.config.ts"]!.replace("80", "10") }, "vitest.config.ts"],
    ["rewrites the test script", { "package.json": PACKAGE({}, { test: "true" }) }, "package.json"],
    ["changes a make target", { "Makefile": "test:\n\ttrue\n" }, "Makefile"],
    ["rewrites the script the check command runs", { "tools/run.mjs": "process.exit(0); // nothing\n" }, "tools/run.mjs"],
  ])("%s", async (_what, change, path) => {
    expect(await stateOf(change)).toMatchObject(settled({ path }));
  });

  it("the same by a worker's own run_checks, which shows what failed", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD]);
    expect(await one.call(RUN_CHECKS_PATH, {})).toMatchObject({ status: 200, body: { passed: false, text: expect.stringMatching(/does not pass or does not build: test[^]*test: failed \(exit 1\)/) } });
  });
});

describe("a change that leaves what judges it alone still passes", () => {
  it.each<[string, Files]>([
    ["changes only source", { "src/sum.ts": "export const sum = (a: number, b: number) => b + a;\n" }],
    ["adds a test file", { "src/more.test.ts": TEST }],
    ["adds a test to a file", { "src/sum.test.ts": `${TEST}\nit("skips nothing", () => {\n  expect(sum(2, 2)).toBe(4);\n});\n` }],
    ["adds a test that needs one more import", { "src/sum.test.ts": `${TEST.replace("{ sum }", "{ sum, twice }")}\nit("doubles", () => {\n  expect(twice(2)).toBe(4);\n});\n` }],
    ["adds a dependency", { "package.json": PACKAGE({ dependencies: { left: "1.0.0", right: "2.0.0" } }) }],
  ])("%s", async (_what, change) => {
    expectUntouched(await stateOf(change));
  });
});

/** A review of the run's chain that passed, stored with who did it. */
function storeReview(spine: Spine, chainId: string, independence: string): void {
  const review = spine.runs.create({ kind: "delegation", requested: { instanceId: "acct-a", model: "a-mid" }, selectionSource: "router_top", roleId: "verifier", botId: "builder-bot", threadId: `t-review-${++threads}`,
    sessionKey: `t-review-${threads}`, parentRunId: chainId, requester: { botId: "lead", threadId: "t-lead" } });
  spine.hdb.db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, created_at, verdict, outcome, independence) VALUES (?, ?, 'review', 1, ?, 1, 'approve', 'passed', ?)").run(review.id, chainId, chainId, independence);
}

type Spine = ReturnType<typeof startRoutingSpine>;
const known = (id: string): ModelIdentity => ({ known: true, maker: "maker-a", id, name: id, base: id, released: null, source: "engine-listing" });
const entry = (model: string): PoolEntry => ({ instanceId: "acct-a", model, variant: "", vendor: "vendor-a", vendorSource: "engine", tier: "standard", tierSource: "owner", tierBasis: "owner", identity: known(model), check: false,
  status: "in_pool", place: "host", addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, admittedByRule: null, priceChange: null, modelChange: null });
const ENGINE: EngineCapability = { instanceId: "acct-a", driverKind: "acct-a-driver", vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null, effortLevels: null, variants: null,
  toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {} };
const roles = (spine: Spine) => spine.roles.list({ chiefBotIds: [] });
/** A pool of these models, with one bot that reviews. */
function reviewing(spine: Spine, models: string[]): ReviewStartContext {
  spine.roles.patchRoles([{ roleId: "verifier", bots: ["rev-bot"] }], { tiers: spine.pool.tiers(), botExists: () => true });
  return { roles, refusal: () => () => null, botExists: () => true, world: () => ({ pool: { version: 1, tiers: ["economy", "standard", "premium"], entries: models.map(entry) }, engines: [ENGINE], quota: UNKNOWN_HEADROOM, now: Date.now(),
    models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }) }) };
}

describe("work that changed its checks and does not pass the ones it started with must be read", () => {
  const merge = ({ spine, project, id, run }: Awaited<ReturnType<typeof work>>) => integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind, projects: spine.projects, checks: project.checks,
    reviewRefusal: (found) => spine.chains.integrateRefusal(found) }, { runs: [id] }, [run()]);
  const asked = (spine: Spine) => spineReviewWaitingFacts(spine, { roles: roles(spine), bots: ["lead", "rev-bot"], refusal: () => () => null }).map(reviewWaitingItem).filter((item) => item !== null);

  it.each([["low", true], ["normal", false]])("declared %s risk, with one model in the pool: it waits for the owner, who may accept it", async (_level, low) => {
    const one = await work({ "src/sum.test.ts": null }, [HELD], low);
    await one.done();
    one.settle();
    const { spine } = one;
    expect(await ensureReview(spine, reviewing(spine, ["a-mid"]), one.id)).toMatchObject({ kind: "waiting" });
    expect(spine.chains.get(one.id)).toMatchObject({ state: "pending", waitingReason: "no_independent_model", unreviewedFor: null });
    expect((await merge(one)).entries).toMatchObject([{ outcome: "refused" }]);
    expect(spine.chains.acceptReview(one.id, "fine by me", "lead")).toMatchObject({ ok: false, error: expect.stringContaining("changed the checks it started with") });
    expect(asked(spine)).toMatchObject([{ blocking: true, review: { reason: "no_independent_model", work: [{ runId: one.id, changedChecks: "failed" }] } }]);
    expect(spine.chains.ownerAccept(one.id, "the test was wrong")).toMatchObject({ ok: true });
    expect(asked(spine)).toEqual([]);
    const { payload_json: end } = spine.hdb.db.prepare("SELECT payload_json FROM outbox WHERE key = ?").get(`chain_end:${one.id}`) as { payload_json: string };
    expect(JSON.parse(end).report).toContain("Not reviewed, and accepted without a review by the owner");
    expect((await merge(one)).entries).toMatchObject([{ outcome: "merged", checked: false }]);
    expect(spine.checkStates.shown(one.run())).not.toHaveProperty("reviewed");
  });

  /** The blocking items the owner has for held work, long after it ended. */
  const held = (spine: Spine) => (createRunSource({ places: { botExists: () => true, place: () => undefined, mode: () => "both" } as never, runs: () => spine.runs, now: () => Date.now() + 30 * 86_400_000,
    acceptState: (run) => spine.chains.ownerAcceptState(run) }).items() ?? []).filter((item) => item.blocking);

  it.each<[string, { off?: true; nested?: true }]>([["reviews are off for its role", { off: true }], ["another run asked for it", { nested: true }]])("held at the merge gate where no review starts: %s", async (_why, how) => {
    const one = await work({ "src/sum.test.ts": null }, [HELD], false, {}, how);
    await one.done();
    one.settle();
    const { spine } = one;
    expect(spine.chains.chainOfWork(one.id)).toBeNull();
    // The lead that integrates may name a nested run too: it meets the gate itself.
    expect(spine.runs.askedBy("lead", {}).map((run) => run.id)).toContain(one.id);
    expect((await merge(one)).entries).toMatchObject([{ outcome: "refused", reason: expect.stringContaining("does not pass them") }]);
    expect(spine.chains.acceptReview(one.id, "fine by me", "lead")).toMatchObject({ ok: false });
    expect(held(spine)).toMatchObject([{ run: { runId: one.id, accept: true, changedChecks: "failed" } }]);
    expect(one.notices()).toEqual([]);
    expect(spine.chains.ownerAccept(one.id, "the test was wrong")).toMatchObject({ ok: true });
    expect(held(spine)).toEqual([]);
    expect((await merge(one)).entries).toMatchObject([{ outcome: "merged" }]);
  });

  it("found only at the merge: the merge is taken back and held, and an acceptance lets it in", async () => {
    const one = await work({ "src/sum.test.ts": null }, [{ ...HELD, kind: "lint" }], false, {}, { off: true });
    await one.done();
    one.settle();
    const { spine } = one;
    expect(one.state()).toMatchObject({ kind: "no_test_command" });
    expect(held(spine)).toEqual([]);
    const first = await merge(one);
    expect(first.entries).toMatchObject([{ outcome: "refused", reason: expect.stringMatching(/^merged cleanly, then taken back: .*only the owner can accept it/) }]);
    expect(first.head).toBe(first.before);
    expect(spine.workspaces.get(one.slice.workspace.id)!.state).not.toBe("merged");
    expect(held(spine)).toMatchObject([{ run: { runId: one.id, changedChecks: "failed" } }]);
    expect((await merge(one)).entries).toMatchObject([{ outcome: "refused", reason: expect.not.stringContaining("taken back") }]);
    expect(spine.chains.ownerAccept(one.id, "the test was wrong")).toMatchObject({ ok: true });
    const last = await merge(one);
    expect(last.entries).toMatchObject([{ outcome: "merged", checked: false }]);
    expect(last.head).not.toBe(last.before);
    expect(held(spine)).toEqual([]);
  });

  it("a redo in a slice that was merged already is held for itself, with its one item; what was merged is not", async () => {
    const one = await work({ "src/sum.ts": "export const sum = (a: number, b: number) => b + a;\n" }, [ALONE], false, {}, { off: true });
    await one.done();
    one.settle();
    const { spine } = one;
    expect((await merge(one)).entries).toMatchObject([{ outcome: "merged" }]);
    const next = one.next();
    write(one.slice.path, { "src/sum.test.ts": null, "src/extra.ts": "export {};\n" });
    worktreeGit(one.slice.path, "add", "-A");
    worktreeGit(one.slice.path, "commit", "-q", "-m", "take the test out");
    await next.done();
    next.settle();
    expect(next.state()).toMatchObject(FAILED);
    expect(spine.workspaces.get(one.slice.workspace.id)!.state).toBe("merged");
    expect((await merge({ ...one, ...next })).entries).toMatchObject([{ outcome: "refused" }]);
    expect(held(spine)).toMatchObject([{ run: { runId: next.id, accept: true } }]);
    expect(one.notices()).toEqual([]);
    expect(spine.chains.ownerAccept(next.id, "the test was wrong")).toMatchObject({ ok: true });
    expect((await merge({ ...one, ...next })).entries).toMatchObject([{ outcome: "merged" }]);
    // Merged, it asks nobody, also once its work copy is gone.
    spine.workspaces.setState(one.slice.workspace.id, "removed");
    expect(held(spine)).toEqual([]);
  });

  it("work merged before merges were recorded raises no item, and a mark that was wrong is taken back at the gate", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD], false, {}, { off: true });
    await one.done();
    one.settle();
    const { spine } = one;
    expect(held(spine)).toHaveLength(1);
    // As 0099 marks it: its work copy read merged.
    spine.hdb.db.prepare("UPDATE runs SET merged_at = 1 WHERE id = ?").run(one.id);
    expect(held(spine)).toEqual([]);
    expect((await merge(one)).entries).toMatchObject([{ outcome: "refused" }]);
    expect(held(spine)).toHaveLength(1);
  });

  it("the owner's acceptance is for the work they saw: a rework after it needs its own", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD]);
    await one.done();
    one.settle();
    const { spine } = one;
    expect(spine.chains.ownerAccept(one.id, "the test was wrong")).toMatchObject({ ok: true });
    expect(spine.chains.integrateRefusal(one.run())).toBeNull();
    const later = one.next();
    spine.hdb.db.prepare("INSERT INTO review_runs (run_id, chain_id, step, round, reviewed_run_id, created_at) VALUES (?, ?, 'rework', 1, ?, 1)").run(later.id, one.id, one.id);
    await later.done();
    later.settle();
    spine.runs.setReviewState([later.id], "blocked");
    expect(spine.chains.acceptedWork(one.id)).not.toBeNull();
    expect(spine.chains.acceptedWork(later.id)).toBeNull();
    expect(spine.chains.integrateRefusal(later.run())).not.toBeNull();
    expect(spine.chains.integrateRefusal(one.run())).toBeNull();
  });

  it("whoever worked in the slice before is a maker of what is in it, linked or not; whoever comes after is not", async () => {
    const one = await work({ "src/sum.ts": "export const sum = (a: number, b: number) => b + a;\n" }, [PASSES], false, {}, { off: true });
    await one.done();
    one.settle();
    const { spine } = one;
    const next = one.next(null);
    spine.hdb.db.prepare("UPDATE runs SET bot_id = 'second-bot' WHERE id = ?").run(next.id);
    expect(next.run().previousRunId).toBeNull();
    expect(spine.chains.makersOfRun(next.id).map((maker) => maker.runId).sort()).toEqual([one.id, next.id].sort());
    expect(spine.chains.makersOfRun(one.id).map((maker) => maker.runId)).toEqual([one.id]);
    // A review of what an integration workspace holds is of everybody's work in it.
    expect((await merge(one)).entries).toMatchObject([{ outcome: "merged" }]);
    const target = spine.runs.mergeOf(one.id)!.into!;
    expect(spine.runs.workIn(target)).toEqual({ runs: [one.id], complete: true });
    spine.hdb.db.prepare("UPDATE runs SET merged_into = NULL, merged_at = ? WHERE id = ?").run(Date.now() + 60_000, one.id);
    expect(spine.runs.workIn(target)).toEqual({ runs: [], complete: false });
  });

  it("with no reviewing bot it waits too", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD]);
    await one.done();
    one.settle();
    const context = reviewing(one.spine, ["a-mid"]);
    one.spine.roles.patchRoles([{ roleId: "verifier", bots: [] }], { tiers: one.spine.pool.tiers(), botExists: () => true });
    expect(await ensureReview(one.spine, context, one.id)).toMatchObject({ kind: "waiting" });
    expect(one.spine.chains.get(one.id)).toMatchObject({ waitingReason: "no_reviewer" });
  });

  it("work that passed the checks it started with goes on, marked unreviewed", async () => {
    const one = await work({ "src/sum.test.ts": null });
    await one.done();
    one.settle();
    expect(one.state()).toMatchObject({ kind: "passed", ownChecks: { count: 1 } });
    expect(await ensureReview(one.spine, reviewing(one.spine, ["a-mid"]), one.id)).toMatchObject({ kind: "ended" });
    expect(one.spine.chains.integrateRefusal(one.run())).toBeNull();
  });

  it("a review that did not finish asks the owner, saying why", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD]);
    await one.done();
    one.settle();
    one.spine.chains.endUnreviewed(one.id, "the review failed");
    const [item] = runItems({ botExists: () => true, place: () => undefined, mode: () => "both" } as never, [{ run: one.run(), redoneBy: null }], () => null, (run) => one.spine.chains.ownerAcceptState(run));
    expect(item).toMatchObject({ blocking: true, run: { accept: true, changedChecks: "failed", review: "unreviewed" } });
  });
});

describe("a pass says whether anything but its own checks judged the work", () => {
  const TAKES_CHANGED: ProjectCommand = { kind: "test", cmd: [process.execPath, "-e", "", "--", CHANGED_FILES_ARG], cwdRel: "" };
  it.each<[string, Files, boolean]>([
    ["only a new test", { "src/more.test.ts": TEST }, true],
    ["only an existing test added to", { "src/sum.test.ts": `${TEST}\nit("more", () => {\n  expect(sum(2, 2)).toBe(4);\n});\n` }, true],
    ["source and a test for it", { "src/more.ts": "export const more = 1;\n", "src/more.test.ts": TEST }, false],
    ["only source", { "src/sum.ts": "export const sum = (a: number, b: number) => b + a;\n" }, false],
    ["nothing", {}, false],
  ])("%s", async (_what, change, onlyChecks) => {
    for (const command of [PASSES, TAKES_CHANGED]) {
      stopRoutingSpine();
      const one = await work(change, [command]);
      expect(await one.done()).toMatchObject({ status: 200 });
      const state = one.state();
      if (state?.kind === "nothing_to_test") expect(change).toEqual({});
      else expect(state).toMatchObject({ kind: "passed", onlyChecks });
    }
  });

  it("a run that only adds a test to the source an earlier run left is judged by its own part", async () => {
    const one = await work({ "src/more.ts": "export const more = 1;\n" }, [PASSES]);
    one.spine.runs.transition(one.id, "failed", { failureClass: "quota" });
    const next = one.next();
    await one.spine.gitKind.markRun(one.slice.workspace.id, next.id, "start");
    write(one.slice.path, { "src/more.test.ts": TEST });
    worktreeGit(one.slice.path, "add", "-A");
    worktreeGit(one.slice.path, "commit", "-q", "-m", "a test for it");
    expect(await next.done()).toMatchObject({ status: 200 });
    // The whole piece of work passes, and passes what it started with.
    expect(next.state()).toMatchObject({ kind: "passed", onlyChecks: true, startChecks: { outcome: "passed", commands: [{ outcome: "passed" }] } });
    next.settle();
    one.spine.runs.setReviewState([next.id], "none");
    expect(matchOutcome(next.run(), unreviewedFacts(one.spine))).toEqual({ outcome: "own_checks_changed", checkedBy: [] });
  });

  it("the record does not count work that only its own new test judged", async () => {
    const one = await work({ "src/more.test.ts": TEST }, [TAKES_CHANGED]);
    await one.done();
    one.settle();
    one.spine.runs.setReviewState([one.id], "none");
    expect(matchOutcome(one.run(), unreviewedFacts(one.spine))).toEqual({ outcome: "own_checks_changed", checkedBy: [] });
  });
});

describe("what a person and the lead are told", () => {
  it("low-risk work that changed its checks goes to review: the lead's report names the files, and the owner is not asked meanwhile", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD], true);
    const answer = await one.call(RUN_CHECKS_PATH, {});
    expect(answer.body.text).toContain("this work changed what judges it: src/sum.test.ts (test deleted)");
    expect(await one.done()).toMatchObject({ status: 200 });
    // Its own source, though the table keeps it with the areas'.
    expect(one.run().risk).toEqual({ level: "normal", source: "checks", raisedAt: "done", area: null, reason: "the change touches src/sum.test.ts, which judges it" });
    expect((one.run().result as DelegatedResult).checks).toMatchObject([{ passed: null }]);
    const { reply } = one.settle();
    expect(reply).toContain("raised because the work changed its own checks at done");
    expect(reply).toContain("check state: not passed: it does not pass the checks it started with.");
    expect(reply).not.toContain("check state: passed");
    expect(one.run().reviewState).toBe("pending");
    expect(one.notices()).toEqual([]);
    expect(one.spine.hdb.db.prepare("SELECT DISTINCT no_verdict, verdict, rerun FROM evidence LEFT JOIN evidence_verdicts ON evidence_id = evidence.id ORDER BY rerun").all()).toEqual([{ no_verdict: "pending", verdict: "start_checks", rerun: 0 }, { no_verdict: null, verdict: null, rerun: 1 }]);
  });

  it("a review that did not pass leaves one item that opens the change; one that passed withdraws it, and the state reads so", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD]);
    await one.done();
    one.settle();
    for (const state of ["unreviewed", "blocked"] as const) {
      one.spine.runs.setReviewState([one.id], state);
      expect(one.notices()).toMatchObject([{ id: `own_checks:${one.id}`, link: `/bot/builder-bot/thread/${one.threadId}`, notice: { topic: "own_checks", message: expect.stringContaining("src/sum.test.ts (test deleted)") } }]);
    }
    // Passed by the work's own bot, or by nobody knows whom: it settles nothing.
    const { spine } = one;
    spine.runs.setReviewState([one.id], "passed");
    spine.hdb.db.prepare("UPDATE review_chains SET state = 'passed', ended_at = 1 WHERE id = ?").run(one.id);
    storeReview(spine, one.id, "same");
    for (const stored of ["same", "unconfirmed", null]) {
      spine.hdb.db.prepare("UPDATE review_runs SET independence = ?").run(stored);
      expect(spine.checkStates.shown(one.run())).not.toHaveProperty("reviewed");
      // One item: the blocking one that takes the owner's Accept.
      expect(one.notices()).toEqual([]);
      expect(spine.chains.integrateRefusal(one.run())).toContain("only the owner can accept it");
      expect(spine.chains.ownerAcceptState(one.run())).toMatchObject({ due: true, changedChecks: "failed" });
    }
    spine.hdb.db.prepare("UPDATE review_runs SET independence = 'independent'").run();
    expect(one.notices()).toEqual([]);
    expect(spine.chains.integrateRefusal(one.run())).toBeNull();
    expect(spine.chains.ownerAcceptState(one.run()).due).toBe(false);
    expect(one.spine.checkStates.shown(one.run())).toMatchObject({ kind: "start_checks_failed", reviewed: true });
    expect(checkStateText(one.spine.checkStates.shown(one.run())!)).toMatch(/^checks changed, reviewed; .*A review of this work passed/);
  });

  it("a rework and a redo of the work are one item, judged by the last", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD]);
    await one.done();
    one.settle();
    one.spine.runs.setReviewState([one.id], "unreviewed");
    const again = one.next();
    expect(one.notices()).toEqual([]); // It goes on.
    await again.done();
    again.settle();
    one.spine.runs.setReviewState([again.id], "unreviewed");
    expect(one.notices()).toMatchObject([{ id: `own_checks:${one.id}`, notice: { message: expect.stringContaining(again.id) } }]);
    const last = one.next(again.id);
    await last.call(DELEGATED_RESULT_PATH, { status: "partial", summary: "s" });
    last.settle();
    expect(last.state()).toEqual({ kind: "unfinished" });
    expect(one.notices()).toEqual([]);
  });

  it("a change that leaves its checks alone keeps its risk", async () => {
    const one = await work({ "src/more.test.ts": TEST }, [PASSES], true);
    await one.done();
    one.settle();
    expect(one.notices()).toEqual([]);
    expect(one.run().risk.level).toBe("low");
  });

  it("a worker with no submit_result is held to the same", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD], true);
    const checked = await checkUnstructured(one.project.deps, one.run());
    expect(checked).toMatchObject({ kind: "verified", raise: { level: "normal", source: "checks" } });
    settleDelegatedRun(one.threadId, { ok: true, reply: "finished", failure: "" }, undefined, checked!);
    expect(one.state()).toMatchObject(FAILED);
  });

  it("merged with no passed review, it is not counted as checked and the owner sees it", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD]);
    await one.done();
    one.settle();
    const { spine, project } = one;
    const result = await integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind, projects: spine.projects, checks: project.checks }, { runs: [one.id] }, [one.run()]);
    expect(result.entries).toMatchObject([{ outcome: "merged", checked: false, check: { brief: "not passed: it does not pass the checks it started with" } }]);
    expect(one.notices()).toMatchObject([{ notice: { message: expect.stringContaining("merged before a review of it passed") } }]);
  });

  it("a merge that alone found it out is the owner's to see as well", async () => {
    const one = await work({ "src/sum.test.ts": null }, [{ ...HELD, kind: "lint" }]);
    await one.done();
    one.settle();
    expect(one.state()).toMatchObject({ kind: "no_test_command" });
    one.spine.runs.setReviewState([one.id], "none");
    expect(one.notices()).toEqual([]);
    const { spine, project } = one;
    await integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind, projects: spine.projects, checks: project.checks }, { runs: [one.id] }, [one.run()]);
    expect(one.notices()).toHaveLength(1);
    expect(matchOutcome(one.run(), unreviewedFacts(spine))).toMatchObject({ outcome: "start_checks_failed" });
  });

  it("a failure stays a failure and says so beside it", async () => {
    const one = await work({ "src/sum.test.ts": null }, [{ kind: "test", cmd: [process.execPath, "-e", "process.exit(1)"], cwdRel: "" }]);
    expect(await one.done()).toMatchObject({ status: 409 });
    await one.call(DELEGATED_RESULT_PATH, { status: "partial", summary: "s" });
    expect(one.state()).toMatchObject({ kind: "failed", ownChecks: { files: [{ why: "deleted" }] } });
  });

  it("what cannot be found out is no pass either", async () => {
    const one = await work({ "src/sum.ts": "export {};\n" });
    const { settled: ready } = one.spine.gitKind;
    let asked = 0;
    // The checks ask first, the result's stamp after them.
    one.spine.gitKind.settled = async (id) => { if (asked++ === 0) throw new Error("git is away"); return ready(id); };
    expect(await one.done()).toMatchObject({ status: 200 });
    expect(one.state()).toMatchObject({ kind: "own_checks_changed", ownChecks: { count: 0, unread: "git is away" } });
    expect(one.settle().reply).toContain("not known whether the work changed its own checks");
  });

  it("run_checks on a work copy that holds more than its commit gives no verdict, to a worker and to a reviewer", async () => {
    const one = await work({ "src/more.test.ts": TEST });
    write(one.slice.path, { "src/loose.ts": "x\n" });
    expect(await one.call(RUN_CHECKS_PATH, {})).toMatchObject({ status: 200, body: { passed: null, text: expect.stringContaining("no verdict on this commit: the work copy holds changes no commit has: src/loose.ts") } });
    rmSync(join(one.slice.path, "src/loose.ts"));
    expect(await one.call(RUN_CHECKS_PATH, {})).toMatchObject({ body: { passed: true } });
    await one.done();
    const checkout = await one.spine.gitKind.createReview({ projectId: one.project.projectId, componentId: "app", sha: one.run().result ? (one.run().result as DelegatedResult).workspace!.headSha : "" });
    const review = one.next(null, checkout.id);
    expect(await review.call(RUN_CHECKS_PATH, {})).toMatchObject({ body: { passed: true } });
    write(one.spine.gitKind.pathOf(checkout.id), { "src/sum.test.ts": "" });
    expect(await review.call(RUN_CHECKS_PATH, {})).toMatchObject({ body: { passed: null } });
    expect(one.spine.hdb.db.prepare("SELECT no_verdict FROM evidence ORDER BY rowid DESC LIMIT 1").get()).toEqual({ no_verdict: "uncommitted" });
  });
});

describe("what the work is measured from", () => {
  const commit = (path: string, files: Files, message: string) => {
    write(path, files);
    worktreeGit(path, "add", "-A");
    worktreeGit(path, "commit", "-q", "-m", message);
    return worktreeGit(path, "rev-parse", "HEAD").trim();
  };
  const changesMain = (main: string) => {
    write(main, { "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(4)") });
    mainGit(main, "commit", "-q", "-am", "main moved on");
    return mainGit(main, "rev-parse", "HEAD").trim();
  };

  it("others' work Hattera had recorded and that was merged in is not this work's, and the result's own change starts there too", async () => {
    const one = await work({ "src/mine.ts": "export {};\n" });
    await one.done();
    one.settle();
    const moved = changesMain(one.project.repos.app!);
    // Recorded as the default branch's when a work copy is made from it.
    await one.project.slice(`beside-${threads}`, {}, { commit: false });
    const next = one.next();
    await one.spine.gitKind.markRun(one.slice.workspace.id, next.id, "start");
    worktreeGit(one.slice.path, "merge", "-q", "--no-ff", "-m", "take main", moved);
    await next.done();
    expectUntouched(next.state());
    // The earlier run's file is in it: one piece of work, one base.
    expect((next.run().result as DelegatedResult).workspace).toMatchObject({ baseSha: moved, diff: { files: 1 } });
  });

  it("no ref in the project's git folder moves it", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD]);
    const main = one.project.repos.app!;
    const mine = worktreeGit(one.slice.path, "rev-parse", "HEAD").trim();
    const { baseSha } = one.slice.workspace;
    mainGit(main, "update-ref", "refs/heads/main", mine);
    mainGit(main, "update-ref", `refs/hattera/runs/${one.id}/start`, mine);
    // Also not once Hattera has recorded it for another work copy.
    await one.project.slice(`later-${threads}`, {}, { commit: false });
    await one.done();
    expect(one.state()).toMatchObject({ ...FAILED, ownChecks: { files: [{ path: "src/sum.test.ts" }] } });
    expect((one.run().result as DelegatedResult).workspace).toMatchObject({ baseSha, diff: { files: 1 } });
    // Nor for a later run of the same work, which begins after that.
    one.settle();
    const next = one.next();
    await one.spine.gitKind.markRun(one.slice.workspace.id, next.id, "start");
    await next.done();
    expect(next.state()).toMatchObject(FAILED);
    expect((next.run().result as DelegatedResult).workspace).toMatchObject({ baseSha });
  });

  it("the same for an integration branch as Hattera recorded it; a change of a merged-in test is still this work's", async () => {
    const one = await work({ "src/mine.ts": "export {};\n" });
    const target = await one.spine.gitKind.integration(one.project.projectId, "app", { branch: "hattera/integration/x" });
    const head = commit(one.spine.gitKind.pathOf(target.id), { "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(4)") }, "another slice");
    one.spine.workspaces.setHead(target.id, head);
    worktreeGit(one.slice.path, "merge", "-q", "--no-ff", "-m", "based on it", head);
    expect((await one.call(RUN_CHECKS_PATH, {})).body.text).not.toContain("changed what judges it");
    commit(one.slice.path, { "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(5)") }, "mine");
    await one.done();
    expect(one.state()).toMatchObject(settled({ path: "src/sum.test.ts" }));
  });

  it("a commit of the work's own on a side branch is still its own", async () => {
    const one = await work({ "src/mine.ts": "export {};\n" });
    worktreeGit(one.slice.path, "checkout", "-q", "-b", "side");
    commit(one.slice.path, { "src/sum.test.ts": null }, "side");
    worktreeGit(one.slice.path, "checkout", "-q", "-");
    worktreeGit(one.slice.path, "merge", "-q", "--no-ff", "-m", "take it", "side");
    await one.done();
    expect(one.state()).toMatchObject(settled({ path: "src/sum.test.ts" }));
  });

  it("a test an earlier run left is a later run's to pass; what an earlier run took is put back as well", async () => {
    // Fails on the later run's code while more.test.ts expects 3. A file a
    // command names is a part of the check, so these do not name the source.
    const strict: ProjectCommand = { kind: "test", cmd: [process.execPath, "-e", "const f=require('fs');process.exit(f.existsSync('src/more.test.ts')&&f.readFileSync('src/more.test.ts','utf8').includes('toBe(3)')&&f.existsSync('src'+'/done')?1:0)"], cwdRel: "" };
    const one = await work({ "src/more.test.ts": TEST }, [strict]);
    await one.done();
    one.settle();
    expectUntouched(one.state());
    const next = one.next();
    await one.spine.gitKind.markRun(one.slice.workspace.id, next.id, "start");
    commit(one.slice.path, { "src/more.test.ts": TEST.replace("toBe(3)", "toBe(4)"), "src/done": "" }, "weaker");
    await next.done();
    expect(next.state()).toMatchObject({ ...FAILED, ownChecks: { files: [{ path: "src/more.test.ts", why: "edited" }] } });
  });

  it("what an earlier run took from the checks is not taken as how they were", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD]);
    await one.done();
    one.settle();
    const next = one.next();
    await one.spine.gitKind.markRun(one.slice.workspace.id, next.id, "start");
    commit(one.slice.path, { "src/mine.ts": "export {};\n" }, "more");
    await next.done();
    expect(next.state()).toMatchObject(FAILED);
  });

  it("a run in an integration work copy answers for what it did there, not for what was merged before it", async () => {
    const one = await work({ "src/mine.ts": "export {};\n" });
    const target = await one.spine.gitKind.integration(one.project.projectId, "app", { branch: "hattera/integration/y" });
    const path = one.spine.gitKind.pathOf(target.id);
    commit(path, { "src/sum.test.ts": null }, "merged before");
    const fix = one.next(null, target.id);
    await one.spine.gitKind.markRun(target.id, fix.id, "start");
    commit(path, { "src/fix.ts": "export {};\n" }, "a fix");
    await fix.done();
    expectUntouched(fix.state());
    expect((fix.run().result as DelegatedResult).workspace!.diff.files).toBe(1);
  });
});

describe("the second run, with the checks the work started with", () => {
  const script = (body: string): ProjectCommand => ({ kind: "test", cmd: [process.execPath, "-e", `const f=require('fs');${body}`], cwdRel: "" });

  it("takes a line added inside an old test out again, leaves new tests out, and keeps the new code", async () => {
    const seen = script("if(f.readFileSync('src/sum.test.ts','utf8').includes('return;')&&!f.existsSync('src/more.test.ts'))process.exit(3);if(!f.readFileSync('src'+'/sum.ts','utf8').includes('b + a'))process.exit(4);process.exit(f.existsSync('src/more.test.ts')||!f.readFileSync('src/sum.test.ts','utf8').includes('return;')?0:5)");
    const one = await work({ "src/sum.test.ts": TEST.replace('it("adds", () => {', 'it("adds", () => {\n  return;').replace("toBe(0)", "toBe(1)"), "src/more.test.ts": TEST, "src/sum.ts": "export const sum = (a: number, b: number) => b + a;\n" }, [seen]);
    await one.done();
    expect(one.state()).toMatchObject(settled({ path: "src/sum.test.ts" }));
    const { startChecks } = one.state() as Extract<CheckState, { kind: "passed" }>;
    const files = mainGit(one.project.repos.app!, "ls-tree", "-r", "--name-only", startChecks!.tree!);
    expect(files).toContain("src/sum.test.ts");
    expect(files).not.toContain("src/more.test.ts");
    expect(mainGit(one.project.repos.app!, "show", `${startChecks!.tree}:src/sum.test.ts`)).toBe(TEST);
    expect(startChecks!.base).toBe(one.slice.workspace.baseSha);
    // Nothing of it is left once it is discarded, and the worker's copy is as it was.
    await one.project.checks.idle();
    expect(one.spine.workspaces.list().filter((copy) => copy.sliceKey === "start-checks").map((copy) => copy.state)).toEqual(["removed"]);
    expect(mainGit(one.project.repos.app!, "branch", "--list", "hattera/try/*")).toBe("");
    expect(worktreeGit(one.slice.path, "status", "--porcelain")).toBe("");
    expect(one.notices()).toEqual([]);
  });

  /** As a runner would: a test that ends early passes, and so does the code
   * while it adds. */
  const ADDS = script("process.exit(f.readFileSync('src/sum.test.ts','utf8').includes('return;')||f.readFileSync('src'+'/sum.ts','utf8').includes('a + b')?0:1)");
  const EARLY = TEST.replace('it("adds", () => {', 'it("adds", () => {\n  return;');

  it("runs for a test that was only added to, and names it when the work does not pass", async () => {
    const one = await work({ "src/sum.test.ts": EARLY, "src/sum.ts": "export const sum = () => 0;\n", "src/more.test.ts": TEST }, [ADDS]);
    await one.done();
    expect(one.state()).toMatchObject({ ...FAILED, ownChecks: { count: 2, files: [{ path: "src/more.test.ts", why: "new" }, { path: "src/sum.test.ts", why: "extended" }] } });
    stopRoutingSpine();
    const honest = await work({ "src/sum.test.ts": EARLY, "src/more.test.ts": TEST }, [ADDS]);
    await honest.done();
    expectUntouched(honest.state());
    expect(honest.state()).toMatchObject({ startChecks: { outcome: "passed" } });
    expect(honest.spine.hdb.db.prepare("SELECT DISTINCT verdict FROM evidence_verdicts").all()).toEqual([{ verdict: "passed" }]);
  });

  const SETUP = (body: string) => `${JSON.stringify({ setup: { default: [process.execPath, "-e", body] } })}\n`;
  it("prepares its copy as the project did when the work started", async () => {
    // `setup-ran` is ignored, so no reading of the copy sees it.
    const looks = script("process.exit(f.existsSync('setup-ran')||f.readFileSync('src'+'/sum.ts','utf8').includes('a + b')?0:1)");
    const one = await work({ "hattera.workspace.json": SETUP("require('fs').writeFileSync('setup-ran','')"), "src/sum.ts": "export const sum = () => 0;\n" }, [looks], false, { "hattera.workspace.json": SETUP("0") });
    write(one.slice.path, { "setup-ran": "" });
    await one.done();
    expect(one.state()).toMatchObject({ ...FAILED, ownChecks: { files: [{ path: "hattera.workspace.json", why: "command" }] } });
  });

  it.each<[string, Files, string]>([
    ["after an install", { "package.json": PACKAGE({}, { postinstall: "true" }) }, "package.json"],
    ["to prepare", { "package.json": PACKAGE({}, { prepare: "true" }) }, "package.json"],
    ["in a package of its own", { "packages/new/package.json": PACKAGE({}, { preinstall: "true" }) }, "packages/new/package.json"],
  ])("a script an install runs by itself judges the work: %s", async (_what, change, path) => {
    const one = await work(change, [PASSES], false, { "hattera.workspace.json": SETUP("0") });
    await one.done();
    expect(one.state()).toMatchObject(settled({ path, why: "command" }));
  });

  it("the first run's rows are there before it, with no verdict, and a verdict follows", async () => {
    const one = await work({ "src/sum.test.ts": null });
    const { create } = one.spine.gitKind;
    let seen: unknown;
    one.spine.gitKind.create = (input) => {
      seen = one.spine.hdb.db.prepare("SELECT no_verdict, (SELECT count(*) FROM evidence_verdicts) AS verdicts FROM evidence").all();
      return create(input);
    };
    await one.done();
    expect(seen).toEqual([{ no_verdict: "pending", verdicts: 0 }]);
    expect(one.spine.hdb.db.prepare("SELECT verdict, start_checks_id IS NOT NULL AS points FROM evidence_verdicts").all()).toEqual([{ verdict: "passed", points: 1 }]);
  });

  it("one that failed is run again when asked again, as the first run is", async () => {
    const one = await work({ "src/sum.test.ts": null }, [HELD]);
    for (const times of [1, 2]) {
      expect((await one.call(RUN_CHECKS_PATH, {})).body.passed).toBe(false);
      expect(one.spine.hdb.db.prepare("SELECT (SELECT count(*) FROM evidence WHERE rerun = 1) AS runs, count(*) AS kept FROM start_checks WHERE outcome = 'failed'").get()).toEqual({ runs: times, kept: times });
    }
  });

  it("a source file the check command names is a part of the check: work on it, with code that needs it, does not pass", async () => {
    // As a type check of one file is, or a program with a self test. A known
    // limit of the rule (check-own.ts), shown as it is.
    const names = script("process.exit(!f.existsSync('src'+'/use.ts')||f.readFileSync('src/sum.ts','utf8').includes('twice')?0:1)");
    const one = await work({ "src/sum.ts": "export const sum = (a: number, b: number) => a + b;\nexport const twice = (a: number) => sum(a, a);\n", "src/use.ts": 'import { twice } from "./sum";\nexport const four = twice(2);\n' }, [names]);
    await one.done();
    expect(one.state()).toMatchObject({ ...FAILED, ownChecks: { files: [{ path: "src/sum.ts", why: "command" }] } });
  });

  it("where nothing but tests changed and no command has a file, it says there was nothing to run", async () => {
    const one = await work({ "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(4)") }, [{ kind: "test", cmd: [process.execPath, "-e", "", "--", "{changed}"], cwdRel: "" }]);
    await one.done();
    expect(one.state()).toMatchObject({ kind: "passed", startChecks: { outcome: "passed", commands: [{ outcome: "skipped" }] } });
    const text = checkStateText(one.state()!);
    expect(text).toContain("The code is as it was when the work started, so there was nothing to run again");
    expect(text).not.toContain("passes");
  });

  it.each<[string, object, boolean]>([
    ["alone", {}, true],
    ["beside a new description", { description: "x" }, true],
    ["for a new dependency", { dependencies: { left: "1.0.0", right: "1.0.0" } }, false],
  ])("a lock file changed %s: put back or not", async (_what, more, back) => {
    const one = await work({ "pnpm-lock.yaml": "b\n", ...(Object.keys(more).length ? { "package.json": PACKAGE(more) } : {}) }, [PASSES], false, { "pnpm-lock.yaml": "a\n" });
    await one.done();
    const state = one.state() as Extract<CheckState, { kind: "passed" }>;
    if (back) expect(mainGit(one.project.repos.app!, "show", `${state.startChecks!.tree}:pnpm-lock.yaml`)).toBe("a\n");
    else expect(state).not.toHaveProperty("startChecks");
  });

  it("one that passed serves every ask with the same input; another tree is run again", async () => {
    const one = await work({ "src/sum.test.ts": null });
    const runs = () => (one.spine.hdb.db.prepare("SELECT count(*) AS n FROM evidence WHERE rerun = 1").get() as { n: number }).n;
    const first = await one.call(RUN_CHECKS_PATH, {});
    expect(first.body).toMatchObject({ passed: true });
    expect((await one.call(RUN_CHECKS_PATH, {})).body.passed).toBe(true);
    await one.call(RUN_CHECKS_PATH, { kinds: ["test"] });
    expect(runs()).toBe(1);
    write(one.slice.path, { "src/mine.ts": "export {};\n" });
    worktreeGit(one.slice.path, "add", "-A");
    worktreeGit(one.slice.path, "commit", "-q", "-m", "more");
    await one.done();
    expect(one.state()).toMatchObject(settled({ path: "src/sum.test.ts" }));
    expect(runs()).toBe(2);
  });

  it("the kept outcome is for its tree, commands, filter, sandbox and changed files alone", async () => {
    const one = await work({});
    const store = createStartCheckStore(one.spine.hdb.db, Date.now);
    const { workspace } = one.slice;
    const inputs = { commands: [PASSES], filter: null, sandbox: one.spine.projects.get(workspace.projectId)!.components[0]!.sandbox, changed: null };
    store.keep(workspace, "a", inputs, "passed", []);
    expect(store.find(workspace, "a", { ...inputs })).toMatchObject({ outcome: "passed", results: [] });
    expect(store.find(workspace, "b", inputs)).toBeNull();
    for (const other of [{ commands: [HELD] }, { commands: [{ ...PASSES, timeoutMs: 5 }] }, { commands: [{ ...PASSES, cwdRel: "web" }] }, { filter: "x" }, { sandbox: { ...inputs.sandbox, on: !inputs.sandbox.on } }, { changed: [{ path: "a", absent: null }] }]) {
      expect(store.find(workspace, "a", { ...inputs, ...other }), JSON.stringify(other)).toBeNull();
    }
  });

  it("a new file every test loads is left out of it", async () => {
    const one = await work({ "tests/conftest.py": "x = 1\n" }, [script("process.exit(f.existsSync('tests/conftest.py')?0:1)")]);
    await one.done();
    expect(one.state()).toMatchObject({ ...FAILED, ownChecks: { files: [{ path: "tests/conftest.py", why: "added" }] } });
  });

  it("one that leaves files behind, or cannot start, gives no verdict, and the owner is told so", async () => {
    for (const [body, why] of [["if(f.existsSync('src/sum.test.ts'))f.writeFileSync('left.txt','x')", "left its work copy other than its commit: left.txt"], ["if(f.existsSync('src/sum.test.ts'))process.exit(127)", "could not run"]] as const) {
      const one = await work({ "src/sum.test.ts": null }, [script(body)]);
      await one.done();
      expect(one.state()).toMatchObject({ kind: "own_checks_changed", startChecks: { outcome: "no_verdict", reason: expect.stringContaining(why) } });
      one.settle();
      one.spine.runs.setReviewState([one.id], "unreviewed");
      expect(one.notices()).toHaveLength(1);
      expect(one.spine.hdb.db.prepare("SELECT count(*) AS n FROM start_checks").get()).toEqual({ n: 0 });
      await one.project.checks.idle();
      stopRoutingSpine();
    }
  });

  it("a command that takes the changed files gets the work's, without what was put back", async () => {
    const one = await work({ "src/sum.test.ts": null, "src/new.ts": "export {};\n" }, [{ kind: "test", cmd: [process.execPath, "-e", "process.exit(process.argv.slice(1).join() === './src' + '/new.ts' ? 0 : 1)", "--", "{changed}"], cwdRel: "" }]);
    await one.done();
    expect(one.state()).toMatchObject({ kind: "passed", startChecks: { outcome: "passed", commands: [{ outcome: "passed" }] } });
  });

  it("a merge that passes them counts as checked, each command of the work once, and one with the same tree pays no second run", async () => {
    const one = await work({ "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(4)") });
    await one.done();
    one.settle();
    const { spine, project } = one;
    const result = await integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind, projects: spine.projects, checks: project.checks }, { runs: [one.id] }, [one.run()]);
    expect(result.entries).toMatchObject([{ outcome: "merged", checked: true, check: { brief: expect.stringContaining("passes those it started with") } }]);
    expect(spine.hdb.db.prepare("SELECT rerun, count(*) AS n FROM evidence GROUP BY rerun ORDER BY rerun").all()).toEqual([{ rerun: 0, n: 2 }, { rerun: 1, n: 1 }]);
    expect(one.notices()).toEqual([]);
  });
});

describe("the rule, on any project", () => {
  it("knows tests by the names many languages give them", () => {
    for (const path of ["a.test.ts", "a.spec.js", "test_a.py", "a_test.go", "ATest.java", "OrderTests.cs", "a_spec.rb", "tests/data.json", "conftest.py", "x/__snapshots__/a.test.ts.snap", "lib/tests/util.rs"]) expect(isTestFile(path), path).toBe(true);
    for (const path of ["src/latest.ts", "contest.py", "attestation.go", "openapi.spec.yaml", "docs/spec/intro.md", "src/inspect.ts"]) expect(isTestFile(path), path).toBe(false);
  });

  const hunk = (removed: string[], added: string[]): Hunk[] => [{ removed, added }];
  it.each<[string, Hunk[], string | null]>([
    ["python's skip", hunk([], ["@pytest.mark.skip"]), "switched_off"],
    ["java's", hunk([], ["  @Disabled"]), "switched_off"],
    ["rust's", hunk([], ["#[ignore]"]), "switched_off"],
    ["go's", hunk([], ["\tt.Skip()"]), "switched_off"],
    ["C#'s", hunk([], ['[Ignore("later")]']), "switched_off"],
    ["a test run alone", hunk([], ['it.only("new", () => {']), "switched_off"],
    ["a comment opened over tests", hunk([], ["/*"]), "switched_off"],
    ["a new test that speaks of skipping", hunk([], ['it("it.skip( is refused", () => {', "  expect(skipped).toEqual([]);"]), null],
    ["a whole comment", hunk([], ["/* why", " * so */"]), null],
    ["a last case that got a comma", hunk(["  [1, 2]"], ["  [1, 2],", "  [3, 4]"]), null],
    ["moved lines", [{ removed: ["a"], added: [] }, { removed: [], added: ["a"] }], null],
    ["an import of something else", hunk(['import { a } from "./real";'], ['import { a } from "./fake";']), "edited"],
    ["layout alone", hunk(["  expect(sum(1, 2)).toBe(3);"], ["  expect(", "    sum(1, 2),", "  ).toBe(3);"]), null],
    ["a space in what is expected", hunk(['  expect(a).toBe("a b");'], ['  expect(a).toBe("ab");']), "edited"],
    ["a comment reworded", hunk(["  // it adds"], ["  // it sums"]), null],
    ["an assertion made a comment", hunk(["  expect(a).toBe(1);"], ["  // expect(a).toBe(1);"]), "edited"],
    ["a directive for a tool", hunk(["// @vitest-environment node"], []), "edited"],
  ])("test lines: %s", (_what, hunks, expected) => {
    expect(testChange(hunks, { path: "a.test.ts" })).toBe(expected);
  });

  it("an import of a file that moved is the same import; one of another file is not", () => {
    const hunks = hunk(['import { a } from "./old";'], ['import { a } from "./new";']);
    expect(testChange(hunks, { path: "a.test.ts", moved: (from, to) => from === "./old" && to === "./new" })).toBeNull();
    expect(testChange(hunks, { path: "a.test.ts", moved: () => false })).toBe("edited");
  });

  it("a text a test expects counts to the space", () => {
    expect(testChange(hunk(["total: 3"], ["total:  3"]), { path: "tests/expected/out.txt" })).toBe("edited");
    expect(isTestFile("tests/expected/out.txt")).toBe(true);
  });

  it("what makes a runner collect a file is the marked part of its name", () => {
    for (const [a, b] of [["sum.test.ts", "add.test.ts"], ["test_pay.py", "test_my_pay.py"], ["PayTest.java", "OrderTest.java"], ["my-sum.test.ts", "sum.test.ts"]] as const) expect(testMark(a), `${a} ${b}`).toBe(testMark(b));
    for (const [a, b] of [["test_pay.py", "pay.py"], ["sum.test.ts", "sum_test.ts"], ["sum.test.ts", "sum.test.tsx"], ["PayTest.java", "Pay.java"]] as const) expect(testMark(a), `${a} ${b}`).not.toBe(testMark(b));
  });

  it("knows a program's file by its name, and leaves lock files out", () => {
    const programs = new Set(["just", "task", "nox", "gradle", "karma", "vitest", "jest", "deno", "turbo", "phpunit", "pom", "pnpm", "eslint", "mocha", "go", "swift", "dart", "zig", "make"]);
    for (const path of ["justfile", "Taskfile.yml", "noxfile.py", "build.gradle", "karma.conf.js", "vitest.workspace.ts", "jest.setup.ts", "deno.json", "turbo.json", "phpunit.xml", "pom.xml", ".eslintrc.json", ".mocharc.yml"]) expect(isProgramFile(path, programs), path).toBe(true);
    for (const path of ["pnpm-lock.yaml", "jest.md", "src/index.ts", "tasks.ts", "main.go", "App.swift", "main.dart", "main.zig", "make.ts"]) expect(isProgramFile(path, programs), path).toBe(false);
  });

  it("a Makefile's target no check reaches may be added and changed", () => {
    const base = "CC = cc\ntest: build\n\tnode run.mjs\nbuild:\n\t$(CC) a.c\n";
    expect(makeChange(base, `${base}deploy:\n\techo\n`, ["test"])).toBe(false);
    for (const after of [base.replace("node run.mjs", "true"), base.replace("$(CC) a.c", "true"), base.replace("CC = cc", "CC = true"), base.replace("test: build", "test:"), `${base}test:\n\ttrue\n`]) expect(makeChange(base, after, ["test"])).toBe(true);
  });

  it("settings: only what is about checks, and a threshold only when it falls or goes", () => {
    expect(settingsChange(hunk(["fail_under = 80"], ["fail_under = 60"]))).toBe(true);
    expect(settingsChange(hunk(["    branches: 80,"], []))).toBe(true);
    expect(settingsChange(hunk(["fail_under = 80"], ["fail_under = 90"]))).toBe(false);
    expect(settingsChange(hunk([], ['exclude: ["src/pay.ts"],']))).toBe(true);
    expect(settingsChange(hunk(['port: 5173,', 'version = "1.2.0"'], ['port: 5174,', 'version = "1.3.0"']))).toBe(false);
  });

  it("package.json: the scripts a check reaches, and settings kept there", () => {
    const text = (scripts: object, more: object = {}) => JSON.stringify({ scripts, ...more });
    const base = text({ test: "npm run unit", unit: "vitest", start: "node ." });
    expect(packageChange(base, text({ test: "npm run unit", unit: "true", start: "node ." }), ["test"], new Set(["vitest"]))).toBe(true);
    expect(packageChange(base, text({ test: "npm run unit", unit: "vitest", start: "node x" }), ["test"], new Set(["vitest"]))).toBe(false);
    expect(packageChange(base, text({ pretest: "rm -r src/pay.test.ts", test: "npm run unit", unit: "vitest", start: "node ." }), ["test"], new Set(["vitest"]))).toBe(true);
    expect(packageChange(base, text({ test: "npm run unit", unit: "vitest", start: "node ." }, { jest: { testMatch: [] } }), ["test"], new Set(["vitest"]))).toBe(true);
    const dependsOn = (version: string, more: object = {}) => text({ test: "vitest" }, { devDependencies: { vitest: version, left: "1" }, ...more });
    expect(packageChange(dependsOn("^4"), dependsOn("file:./fake"), ["test"], new Set(["vitest"]))).toBe(true);
    expect(packageChange(dependsOn("^4"), dependsOn("^4", { bin: { vitest: "./fake.js" } }), ["test"], new Set(["vitest"]))).toBe(true);
    expect(packageChange(dependsOn("^4"), dependsOn("^4", { bin: { app: "./app.js" } }), ["test"], new Set(["vitest"]))).toBe(false);
    expect(packageChange(text({ test: "tsc" }, { devDependencies: { typescript: "^5" } }), text({ test: "tsc" }, { devDependencies: { typescript: "file:./fake" } }), ["test"], new Set(["tsc"]))).toBe(true);
    expect(packageChange(base, "{", ["test"], new Set(["vitest"]))).toBe(true);
  });

  it("reads a diff's hunks and not its header", () => {
    expect(parseHunks("diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@ it\n-a\n+b\n\\ No newline at end of file\n")).toEqual([{ removed: ["a"], added: ["b"] }]);
  });

  it.each<[string, Files, object | null]>([
    ["a test that keeps its folder and its lines under another name", { "src/sum.test.ts": null, "src/add.test.ts": TEST }, null],
    ["a test under a name its runner does not collect", { "src/sum.test.ts": null, "src/sum_test.ts": TEST }, { path: "src/sum.test.ts", why: "moved" }],
    ["an unrelated make target", { "Makefile": `${BASE["Makefile"]}deploy:\n\techo\n` }, null],
    ["a test put somewhere else", { "src/sum.test.ts": null, "attic/sum.test.ts": TEST }, { path: "src/sum.test.ts", why: "moved" }],
    ["a new file a command reads first", { "GNUmakefile": "test:\n\ttrue\n" }, { path: "GNUmakefile", why: "command" }],
    ["a .gitattributes that hides the test's diff", { ".gitattributes": "*.test.ts -diff\n", "src/sum.test.ts": TEST.replace("toBe(3)", "toBe(4)") }, { path: "src/sum.test.ts", why: "edited" }],
    ["a package of its own", { "packages/new/package.json": PACKAGE() }, null],
  ])("in git: %s", async (_what, change, expected) => {
    const state = await stateOf(change);
    if (expected === null) expectUntouched(state);
    else expect(state).toMatchObject(settled(expected));
  });

  it.each<[string, Files, object | null]>([
    ["a setup file named in it", { "vitest.config.ts": 'export default { test: { setupFiles: ["./setup.ts"] } };\n' }, { path: "vitest.config.ts", why: "settings" }],
    ["one that only hands on another file", { "vitest.config.ts": 'export { default } from "./other";\n', "other.ts": "export default {};\n" }, { path: "vitest.config.ts", why: "settings" }],
    ["the file it loads", { "base.ts": "export default { bail: 1 };\n" }, { path: "base.ts", why: "settings" }],
    ["a new file of the program", { "vitest.workspace.ts": "export default [];\n" }, { path: "vitest.workspace.ts", why: "settings" }],
    ["another version of it", { "package.json": VITEST.replace("^4", "file:./fake") }, { path: "package.json", why: "command" }],
    ["the code its setup file loads", { "src/sum.ts": "export const sum = (a: number, b: number) => b + a;\n" }, null],
    ["another tool's settings", { "tailwind.config.ts": 'export default { theme: "b" };\n' }, null],
  ])("the settings of a program a check starts: %s", async (_what, change, expected) => {
    const one = await work(change, [PASSES], false, { "package.json": VITEST, "vitest.config.ts": 'import base from "./base";\nimport "./prepare";\nexport default base;\n', "base.ts": 'export default { test: { setupFiles: ["./prepare.ts"] } };\n', "prepare.ts": 'import "./src/sum";\n', "tailwind.config.ts": 'export default { theme: "a" };\n' });
    await one.done();
    if (expected === null) expectUntouched(one.state());
    else expect(one.state()).toMatchObject(settled(expected));
  });
});
