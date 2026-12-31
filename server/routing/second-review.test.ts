// What a review is given to read: the work's own change, and of that only what
// no review has judged yet, read from git (review-start.ts beginningOf,
// judgedBefore). Real git work copies over a real hattera.db, through the
// routes a run's tools use. No engine, server or keychain. Neutral names only
// (scripts/check-model-literals.mjs).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DOING_ASSURANCE, UNKNOWN_AUTH, type EngineCapability, type ModelIdentity } from "../../shared/routing.ts";
import type { BotRecord } from "../store.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { spineProject } from "../testing/spine-project.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { mainGit, worktreeGit } from "../testing/workspace-fixture.ts";
import { integrate } from "../workspaces/integrate.ts";
import { createDelegateInternal, DELEGATED_RESULT_PATH, type QueuedRunPayload } from "./delegate-internal.ts";
import { requestReview } from "./review-groups.ts";
import { ensureReview, type ReviewStartContext } from "./review-start.ts";
import { UNKNOWN_HEADROOM } from "./router.ts";
import { settleDelegatedRun } from "./spine.ts";

afterEach(() => stopRoutingSpine());

const LEAD = { botId: "lead", threadId: "t-lead" };
const known = (instanceId: string, id: string): ModelIdentity => ({ known: true, maker: instanceId, id, name: id, base: id, released: null, source: "engine-listing" });
/** The builder's model and the reviewer's, on two providers. */
const MODELS = { builder: ["acct-a", "alpha-1"], reviewer: ["acct-b", "beta-1"] } as const;
const POOL = Object.values(MODELS).map(([instanceId, model]): FixtureEntry => ({
  instanceId, model, variant: "", vendor: instanceId, vendorSource: "engine", tier: "standard", identity: known(instanceId, model), status: "in_pool", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null,
}));
const engine = (instanceId: string): EngineCapability => ({ instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
  effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {} } as unknown as EngineCapability);
const context: ReviewStartContext = {
  world: () => ({ pool: poolOf(POOL), engines: ["acct-a", "acct-b"].map(engine), quota: UNKNOWN_HEADROOM, now: Date.now(),
    models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }) }),
  roles: (spine) => spine.roles.list({ chiefBotIds: [] }), refusal: () => () => null, botExists: () => true,
};
const WRONG = { verdict: "changes", findings: [{ severity: "blocking", text: "it is wrong", evidence: "x:1", breaks: "none" }] };

async function open(rounds = 2) {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-second-")), appVersion: "9.9.9" });
  // Work at normal risk is always reviewed, and reworked `rounds` times at most.
  spine.hdb.db.prepare(`INSERT INTO role_definitions (role_id, version, writer_class, may_delegate, output_schema, assurance_json, created_at, created_by)
    SELECT role_id, version + 1, writer_class, may_delegate, output_schema, ?, created_at, created_by FROM role_definitions WHERE role_id = 'builder' ORDER BY version DESC LIMIT 1`)
    .run(JSON.stringify({ ...DOING_ASSURANCE, normal: { ...DOING_ASSURANCE.normal, review: "always", rounds } }));
  spine.roles.patchRoles([{ roleId: "verifier", bots: ["rev-bot"] }], { botExists: () => true });
  const project = await spineProject(spine);
  const handle = createDelegateInternal({ spine: () => ({ ...spine, checks: project.checks }) } as never);
  const settled = async (workspaceId: string) => {
    await new Promise((resolve) => setImmediate(resolve));
    await spine.gitKind.settled(workspaceId);
  };
  let threads = 0;
  /** `bot`'s run does `turn` in its work copy and hands in `result`. */
  async function works(runId: string, bot: string, threadId: string, result: Record<string, unknown>, turn: (path: string) => void = () => {}) {
    const workspaceId = spine.runs.get(runId)!.workspaceId!;
    const [instanceId, model] = bot === "rev-bot" ? MODELS.reviewer : MODELS.builder;
    if (bot !== "rev-bot") spine.leases.begin(runId);
    await settled(workspaceId);
    spine.delegations.starting(threadId);
    spine.runs.recordActual(runId, { actualModel: model, actualSource: "engine_reported" }, known(instanceId, model));
    turn(spine.gitKind.pathOf(workspaceId));
    expect(await handle("POST", DELEGATED_RESULT_PATH, async () => ({ status: "done", summary: "s", ...result }), { threadId, depth: 9, openedThreads: 0, delegatedRunId: runId } as never, { id: bot } as BotRecord)).toMatchObject({ status: 200 });
    settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" });
    await settled(workspaceId);
  }
  /** The same for a run the chain put in the queue. */
  async function takes(runId: string, bot: string, result: Record<string, unknown>, turn?: (path: string) => void) {
    const threadId = `t-${++threads}`;
    spine.runs.atomic(() => {
      spine.delegations.assign(runId, bot, threadId);
      spine.queue.remove("run", runId);
    });
    await works(runId, bot, threadId, result, turn);
  }
  /** Work that makes `files`, handed in. */
  async function builds(files: Record<string, string>, more: { group?: string; workspaceId?: string; redoes?: string; risk?: "high"; turn?: (path: string) => void } = {}) {
    const threadId = `t-${++threads}`;
    const workspaceId = more.workspaceId ?? (await project.slice(threadId, {}, { commit: false })).workspace.id;
    const { id } = spine.delegations.open({ botId: "a-bot", roleId: "builder", threadId, requested: { instanceId: MODELS.builder[0], model: MODELS.builder[1] }, audience: ["owner"], requester: LEAD, workspaceId,
      request: { title: threadId, brief: { goal: `Build ${threadId}`, doneCheck: "it works" } }, ...(more.group ? { reviewGroupId: spine.chains.ensureGroup(LEAD, more.group).id } : {}),
      ...(more.redoes ? { previousRunId: more.redoes } : {}), ...(more.risk ? { risk: { level: more.risk, source: "lead", reason: "it matters", raisedAt: null, area: null } } : {}) });
    await works(id, "a-bot", threadId, {}, (path) => {
      more.turn?.(path);
      project.commit(path, files, "the work");
    });
    return id;
  }
  /** The next review of a chain, queued: its id and what it is given. */
  async function review(chainId: string) {
    const started = await ensureReview(spine, context, chainId);
    if (started.kind !== "queued") throw new Error(JSON.stringify(started));
    return { id: started.runId, text: (spine.queue.get("run", started.runId)!.payload as QueuedRunPayload).request.chain!.text! };
  }
  const reworkOf = (chainId: string) => spine.chains.steps(chainId).filter((step) => step.step === "rework").at(-1)!.runId;
  const merge = (...ids: string[]) => integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind, projects: spine.projects, checks: project.checks }, { runs: ids }, spine.runs.askedBy(LEAD.botId, {}));
  return { spine, project, builds, takes, review, reworkOf, merge, headOf: (runId: string) => spine.runs.get(runId)!.result as { workspace: { headSha: string; baseSha: string } } };
}
const short = (sha: string) => sha.slice(0, 12);

describe("a later round's review", { timeout: 120_000 }, () => {
  it("is given what changed since the last review, each round since the one before it", async () => {
    const at = await open();
    const work = await at.builds({ "first.txt": "the first work\n" });
    const { headSha: first, baseSha: begin } = at.headOf(work).workspace;
    const one = await at.review(work);
    expect(one.text).toContain(`The change against ${short(begin)}: 1 file(s)`);
    expect(one.text).toContain("+the first work");
    await at.takes(one.id, "rev-bot", WRONG);

    const fix = at.reworkOf(work);
    await at.takes(fix, "a-bot", {}, (path) => at.project.commit(path, { "fixed.txt": "the first fix\n" }, "fix"));
    const two = await at.review(work);
    expect(two.text).toContain(`This is a recheck: the review before yours judged this work at ${short(first)}. Say for each finding below whether it is gone`);
    expect(two.text).toContain(`(git diff ${short(begin)} shows the whole work). A fault that was there at the last check, which did not name it, gets for_lead outside`);
    expect(two.text).toContain(`The change since ${short(first)}: 1 file(s) +1 -0.`);
    expect(two.text).toContain("+the first fix");
    expect(two.text).not.toContain("+the first work");
    expect(two.text).toContain("blocking: it is wrong");
    // The rule for what blocks is every round's own.
    expect(two.text).toContain("A finding is blocking when the work must not go on as it is");
    await at.takes(two.id, "rev-bot", WRONG);

    await at.takes(at.reworkOf(work), "a-bot", {}, (path) => at.project.commit(path, { "again.txt": "the second fix\n" }, "again"));
    const three = await at.review(work);
    expect(three.text).toContain(`The change since ${short(at.headOf(fix).workspace.headSha)}: 1 file(s) +1 -0.`);
    expect(three.text).toContain("+the second fix");
    expect(three.text).not.toContain("+the first fix");
  });

  it("is told when the rework answered without a change", async () => {
    const at = await open();
    const work = await at.builds({ "first.txt": "the first work\n" });
    const { headSha } = at.headOf(work).workspace;
    const one = await at.review(work);
    await at.takes(one.id, "rev-bot", WRONG);
    const finding = at.spine.chains.findings(work)[0]!.id;
    await at.takes(at.reworkOf(work), "a-bot", { findingResponses: [{ findingId: finding, response: "disputed", evidence: "test x passes" }] });
    const two = await at.review(work);
    expect(two.text).toContain(`Nothing changed since ${short(headSha)}.`);
    expect(two.text).toContain("rework: disputed (evidence: test x passes)");
    expect(two.text).not.toContain("```diff");
  });

  it("is given the whole work again when the commit judged before is not in its history", async () => {
    const at = await open();
    const work = await at.builds({ "first.txt": "the first work\n" });
    const { baseSha: begin } = at.headOf(work).workspace;
    const one = await at.review(work);
    await at.takes(one.id, "rev-bot", WRONG);
    await at.takes(at.reworkOf(work), "a-bot", {}, (path) => {
      worktreeGit(path, "reset", "-q", "--hard", begin);
      at.project.commit(path, { "other.txt": "made anew\n" }, "anew");
    });
    const two = await at.review(work);
    expect(two.text).toContain(`The change against ${short(begin)}: 1 file(s)`);
    expect(two.text).toContain("+made anew");
    expect(two.text).not.toContain("The review before yours judged");
  });

  it("is given the whole work again when the review before is not known to be another bot's", async () => {
    const at = await open();
    const work = await at.builds({ "first.txt": "the first work\n" });
    const one = await at.review(work);
    await at.takes(one.id, "rev-bot", WRONG);
    await at.takes(at.reworkOf(work), "a-bot", {}, (path) => at.project.commit(path, { "fixed.txt": "the first fix\n" }, "fix"));
    // As a row from before 0110 can say.
    at.spine.hdb.db.prepare("UPDATE review_runs SET other_bot = NULL WHERE run_id = ?").run(one.id);
    at.spine.hdb.db.prepare("UPDATE runs SET bot_id = NULL WHERE id = ?").run(one.id);
    const two = await at.review(work);
    expect(two.text).toContain("+the first work");
    expect(two.text).not.toContain("The review before yours judged");
  });

  it("is given the whole work again, and only it, when others' work was merged in since", async () => {
    const at = await open();
    const next = await at.builds({ "next.txt": "the next work\n" });
    await at.takes((await at.review(next)).id, "rev-bot", WRONG);
    const repo = at.project.repos.app!;
    writeFileSync(join(repo, "theirs.txt"), "others' work\n");
    mainGit(repo, "add", "-A");
    mainGit(repo, "commit", "-q", "-m", "others");
    await at.project.slice("made-from-it", {}, { commit: false });
    await at.takes(at.reworkOf(next), "a-bot", {}, (path) => {
      worktreeGit(path, "merge", "-q", "--no-ff", "-m", "main", "main");
      at.project.commit(path, { "fixed.txt": "the next fix\n" }, "fix");
    });
    const later = await at.review(next);
    expect(later.text).toContain("+the next work");
    expect(later.text).toContain("+the next fix");
    expect(later.text).not.toContain("+others' work");
    expect(later.text).not.toContain("The review before yours judged");
  });

  it("of a group is given what changed since the merged work was judged", async () => {
    const at = await open();
    const slices = [await at.builds({ "one.txt": "slice one\n" }, { group: "feature" }), await at.builds({ "two.txt": "slice two\n" }, { group: "feature" })];
    const merged = await at.merge(...slices) as { workspaceId: string };
    const asked = await requestReview({ runs: at.spine.runs, chains: at.spine.chains, workspaces: at.spine.workspaces, gitKind: at.spine.gitKind, projects: at.spine.projects }, LEAD, { group: "feature", workspaceId: merged.workspaceId });
    if (!asked.ok) throw new Error(asked.error);
    const one = await at.review(asked.chain.id);
    expect(one.text).toContain("+slice one");
    expect(one.text).toContain("+slice two");
    await at.takes(one.id, "rev-bot", WRONG);
    await at.takes(at.reworkOf(asked.chain.id), "a-bot", {}, (path) => at.project.commit(path, { "joined.txt": "the group's fix\n" }, "fix"));
    const two = await at.review(asked.chain.id);
    expect(two.text).toContain(`The change since ${short(asked.chain.headSha!)}: 1 file(s) +1 -0.`);
    expect(two.text).toContain("+the group's fix");
    expect(two.text).not.toContain("+slice one");
  });
});

describe("the first review of a job in a work copy that holds reviewed work", { timeout: 120_000 }, () => {
  it("is given a follow-up on merged work alone, and a redo of it from where the follow-up began", async () => {
    const at = await open();
    const app = await at.builds({ "app.txt": "the whole app\n" });
    await at.takes((await at.review(app)).id, "rev-bot", { verdict: "approve" });
    const merged = await at.merge(app) as { workspaceId: string };
    const before = await at.spine.gitKind.head(merged.workspaceId);
    const small = await at.builds({ "small.txt": "a small fix\n" }, { workspaceId: merged.workspaceId });
    const one = await at.review(small);
    expect(one.text).toContain(`The change against ${short(before)}: 1 file(s) +1 -0.`);
    expect(one.text).toContain("+a small fix");
    expect(one.text).not.toContain("+the whole app");
    await at.takes(one.id, "rev-bot", WRONG);
    const { headSha: judged } = at.headOf(small).workspace;

    await at.takes(at.reworkOf(small), "a-bot", {}, (path) => at.project.commit(path, { "again.txt": "a better fix\n" }, "again"));
    const two = await at.review(small);
    expect(two.text).toContain(`The change since ${short(judged)}: 1 file(s) +1 -0.`);
    expect(two.text).toContain(`(git diff ${short(before)} shows the whole work)`);
  });

  it.each([["that breaks the brief", "it works", "Known breaks of the brief"], ["of another kind", "none", "Other findings the check before left open"]])("of a redo is given its change alone, and the fault left open %s", async (_, breaks, head) => {
    const at = await open(1);
    const work = await at.builds({ "first.txt": "the first work\n" });
    const wrong = { severity: "blocking", text: "it is wrong", evidence: "x:1", breaks };
    await at.takes((await at.review(work)).id, "rev-bot", { verdict: "changes", findings: [wrong] });
    const rework = at.reworkOf(work);
    await at.takes(rework, "a-bot", {}, (path) => at.project.commit(path, { "try.txt": "a try\n" }, "try"));
    // The same fault again, under an id of its own: the first one stays open.
    await at.takes((await at.review(work)).id, "rev-bot", { verdict: "changes", findings: [{ ...wrong, repeats: at.spine.chains.findings(work)[0]!.id }] });
    expect(at.spine.chains.get(work)).toMatchObject({ state: "blocked" });
    const redo = await at.builds({ "redo.txt": "the redo\n" }, { workspaceId: at.spine.runs.get(work)!.workspaceId!, redoes: rework });
    const { text } = await at.review(redo);
    expect(text).toContain("+the redo");
    expect(text.includes(`The change since ${short(at.headOf(rework).workspace.headSha)}: 1 file(s) +1 -0.`)).toBe(true);
    expect(text).toContain(head);
    expect(text).toContain("it is wrong");
    expect(text).not.toContain("+the first work");
  });

  it("of a redo in a work copy of its own reads all of it: nothing says what was there before", async () => {
    const at = await open(0);
    const work = await at.builds({ "first.txt": "the first work\n" });
    await at.takes((await at.review(work)).id, "rev-bot", WRONG);
    const redo = await at.builds({ "redo.txt": "the redo\n" }, { redoes: work });
    const { id, text } = await at.review(redo);
    expect(text).toContain("+the redo");
    expect(text).toContain("Other findings the check before left open");
    expect(text).not.toContain("This is a recheck");
    await at.takes(id, "rev-bot", { verdict: "changes", findings: [{ ...WRONG.findings[0], forLead: "outside" }] });
    expect(at.spine.chains.findings(redo)[0]).toMatchObject({ forLead: null });
  });

  it("is given what a later job changed after the one before it passed, and all of it at a higher risk", async () => {
    const at = await open();
    const work = await at.builds({ "first.txt": "the first work\n" });
    const { workspaceId } = at.spine.runs.get(work)!;
    await at.takes((await at.review(work)).id, "rev-bot", { verdict: "approve" });
    const next = await at.builds({ "next.txt": "the next work\n" }, { workspaceId: workspaceId! });
    const one = await at.review(next);
    expect(one.text).toContain(`The change since ${short(at.headOf(work).workspace.headSha)}: 1 file(s) +1 -0.`);
    expect(one.text).not.toContain("+the first work");
    await at.takes(one.id, "rev-bot", { verdict: "approve" });
    const grave = await at.builds({ "grave.txt": "it matters\n" }, { workspaceId: workspaceId!, risk: "high" });
    const two = await at.review(grave);
    expect(two.text).toContain("+it matters");
    expect(two.text).toContain("+the first work");
    expect(two.text).not.toContain("The review before yours judged");
  });
});
