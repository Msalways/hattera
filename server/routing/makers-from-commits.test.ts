// Who made the work under review, and who is credited for it: whoever made
// its commits, no more and no fewer. Several bots on models of two providers
// work in real git work copies over a real hattera.db, through the routes a
// run uses. No engine, server or keychain. Neutral names only
// (scripts/check-model-literals.mjs).
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DOING_ASSURANCE, UNKNOWN_AUTH, type EngineCapability, type ModelIdentity } from "../../shared/routing.ts";
import { reviewWaitingItem, spineReviewWaitingFacts } from "../needs-you/review-waiting.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import type { BotRecord } from "../store.ts";
import { spineProject } from "../testing/spine-project.ts";
import { mainGit, worktreeGit } from "../testing/workspace-fixture.ts";
import { DEFAULT_LEASE_TTL_MS } from "../workspaces/workspaces.ts";
import { integrate } from "../workspaces/integrate.ts";
import { createDelegateInternal, DELEGATED_RESULT_PATH } from "./delegate-internal.ts";
import type { DelegatedResult } from "./delegate.ts";
import { readMatchFacts } from "./match-record.ts";
import { requestReview } from "./review-groups.ts";
import { ensureReview, type ReviewStartContext } from "./review-start.ts";
import { UNKNOWN_HEADROOM } from "./router.ts";
import { delegatedTurnRead, settleDelegatedRun, type RoutingSpine } from "./spine.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";

afterEach(() => stopRoutingSpine());

const LEAD = { botId: "lead", threadId: "t-lead" };
const known = (instanceId: string, id: string): ModelIdentity => ({ known: true, maker: instanceId, id, name: id, base: id, released: null, source: "engine-listing" });
/** Each bot on a model of its own; the first and the second on two providers. */
const BOTS = { "a-bot": ["acct-a", "alpha-1"], "b-bot": ["acct-b", "beta-1"], "old-bot": ["acct-b", "beta-0"], "rev-bot": ["acct-a", "alpha-9"] } as const;
type Bot = keyof typeof BOTS;
const POOL = Object.values(BOTS).map(([instanceId, model]): FixtureEntry => ({
  instanceId, model, variant: "", vendor: instanceId, vendorSource: "engine", tier: "standard", identity: known(instanceId, model), status: "in_pool", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null,
}));
const engine = (instanceId: string): EngineCapability => ({ instanceId, driverKind: `${instanceId}-driver`, vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
  effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {} });
const context: ReviewStartContext = {
  world: () => ({ pool: poolOf(POOL), engines: ["acct-a", "acct-b"].map(engine), quota: UNKNOWN_HEADROOM, now: Date.now(),
    models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }) }),
  roles: (spine) => spine.roles.list({ chiefBotIds: [] }), refusal: () => () => null, botExists: () => true,
};

let threads = 0;
/** A spine and a project in it, whose work at normal risk is always reviewed,
 * by `reviewers`. */
async function open(reviewers: Bot[], prepare?: (spine: RoutingSpine) => void) {
  let ahead = 0;
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-makers-")), appVersion: "9.9.9", now: () => Date.now() + ahead });
  prepare?.(spine);
  spine.hdb.db.prepare(`INSERT INTO role_definitions (role_id, version, writer_class, may_delegate, output_schema, assurance_json, created_at, created_by)
    SELECT role_id, version + 1, writer_class, may_delegate, output_schema, ?, created_at, created_by FROM role_definitions WHERE role_id = 'builder' ORDER BY version DESC LIMIT 1`)
    .run(JSON.stringify({ ...DOING_ASSURANCE, normal: { ...DOING_ASSURANCE.normal, review: "always" } }));
  spine.roles.patchRoles([{ roleId: "verifier", bots: reviewers }], { botExists: () => true });
  const project = await spineProject(spine);
  const repo = project.repos.app!;
  const handle = createDelegateInternal({ spine: () => ({ ...spine, checks: project.checks }) } as never);
  const settled = async (workspaceId: string) => {
    await new Promise((resolve) => setImmediate(resolve));
    await spine.gitKind.settled(workspaceId);
  };
  const model = (runId: string, bot: Bot) => spine.runs.recordActual(runId, { actualModel: BOTS[bot][1], actualSource: "engine_reported" }, known(BOTS[bot][0], BOTS[bot][1]));
  /** A run of `bot`'s that holds its work copy, read before it writes. */
  async function begin(bot: Bot, where: { workspaceId?: string; group?: string } = {}) {
    const key = `s${++threads}`;
    const workspaceId = where.workspaceId ?? (await project.slice(key, {}, { commit: false })).workspace.id;
    const threadId = `t-${key}`;
    const { id } = spine.delegations.open({ botId: bot, roleId: "builder", threadId, requested: { instanceId: BOTS[bot][0], model: BOTS[bot][1] }, audience: ["owner"], requester: LEAD, workspaceId,
      request: { title: key, brief: { goal: `Build ${key}`, doneCheck: `${key} works` } }, ...(where.group ? { reviewGroupId: spine.chains.ensureGroup(LEAD, where.group).id } : {}) });
    spine.leases.begin(id);
    await settled(workspaceId);
    spine.delegations.starting(threadId);
    model(id, bot);
    const path = spine.gitKind.pathOf(workspaceId);
    return {
      id, bot, workspaceId, path, threadId,
      write: (name: string, text = `${name}\n`) => writeFileSync(join(path, name), text),
      commit(name: string, text?: string) { return project.commit(path, { [name]: text ?? `${name} of ${key}\n` }, name); },
      git: (...args: string[]) => worktreeGit(path, ...args).trim(),
      async done() {
        const reply = await handle("POST", DELEGATED_RESULT_PATH, async () => ({ status: "done", summary: "built" }), { threadId, depth: 9, openedThreads: 0, delegatedRunId: id } as never, { id: bot } as BotRecord);
        expect(reply).toMatchObject({ status: 200 });
        settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" });
        await settled(workspaceId);
        // What its stamp said before the turn was over is what is recorded after.
        const { commits } = spine.workspaces;
        const recorded = commits.workOf(id)!.commits.flatMap((sha) => { const found = commits.recordedFor(sha); return found.length ? found : ["unknown" as const]; });
        expect([...(spine.runs.get(id)!.result as DelegatedResult).workspace!.makers!].sort()).toEqual([...new Set(recorded)].sort());
        return id;
      },
    };
  }
  /** A run that makes one file and is done. */
  async function slice(bot: Bot, where: Parameters<typeof begin>[1] = {}) {
    const run = await begin(bot, where);
    const head = run.commit(`${run.threadId}.txt`);
    await run.done();
    return { ...run, head };
  }
  const review = async (chainId: string) => {
    const started = await ensureReview(spine, context, chainId);
    return started.kind === "queued" ? spine.runs.get(started.runId)! : started;
  };
  /** The queued review runs on `bot` and gives `result`. */
  const reviewed = (runId: string, bot: Bot, result: NonNullable<DelegatedResult["review"]>) => {
    const threadId = `t-review-${++threads}`;
    spine.runs.atomic(() => {
      spine.delegations.assign(runId, bot, threadId);
      spine.queue.remove("run", runId);
    });
    spine.delegations.starting(threadId);
    model(runId, bot);
    expect(spine.delegations.submit(threadId, bot, { status: "done", summary: "read", artifacts: [], openQuestions: [], proposedSplit: [], review: result })).toMatchObject({ ok: true });
    settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" });
  };
  const merge = (...ids: string[]) => integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind, projects: spine.projects, checks: project.checks }, { runs: ids }, spine.runs.askedBy(LEAD.botId, {}));
  const groupReview = async (group: string, workspaceId: string) => {
    const asked = await requestReview({ runs: spine.runs, chains: spine.chains, workspaces: spine.workspaces, gitKind: spine.gitKind, projects: spine.projects }, LEAD, { group, workspaceId });
    if (!asked.ok) throw new Error(asked.error);
    return asked.chain.id;
  };
  /** The bots that made the work; null for a maker nobody knows. */
  const makers = (chainId: string) => spine.chains.makers(chainId).map((maker) => maker.botId).sort();
  const credit = (runId: string) => readMatchFacts(spine.hdb.db).copies.get(runId);
  return { spine, project, repo, begin, slice, review, reviewed, merge, groupReview, makers, credit, settled, later: (ms: number) => { ahead += ms; } };
}
const OWN = { nothingNew: false, othersWork: false };
const OTHERS = { nothingNew: false, othersWork: true };
const approve = { verdict: "approve" as const, findings: [] };

describe("a slice", () => {
  it("of one bot is that bot's: another on another model reviews it, and it is credited", async () => {
    const at = await open(["a-bot", "rev-bot"]);
    const run = await at.slice("a-bot");
    const review = await at.review(run.id);
    expect(review).toMatchObject({ status: "queued" });
    expect(at.makers(run.id)).toEqual(["a-bot"]);
    at.reviewed((review as { id: string }).id, "rev-bot", approve);
    expect(at.spine.chains.steps(run.id)[0]).toMatchObject({ independence: "independent", verdict: "approve" });
    expect(at.spine.runs.reviewedByAnother(at.spine.runs.get(run.id)!)).toBe(true);
    expect(at.credit(run.id)).toEqual(OWN);
  });

  it("another bot's unmerged work merged in by hand is that bot's too: it reviews none of it, and the credit is not the merger's alone", async () => {
    const at = await open(["b-bot"]);
    const theirs = await at.slice("b-bot");
    const run = await at.begin("a-bot");
    run.commit("own.txt");
    run.git("merge", "-q", "--no-ff", "-m", "bring it in", theirs.head);
    await run.done();
    expect(await at.review(run.id)).toMatchObject({ kind: "ended" });
    expect(at.makers(run.id)).toEqual(["a-bot", "b-bot"]);
    expect(at.spine.chains.get(run.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "no_reviewer" });
    expect(at.credit(run.id)).toEqual(OTHERS);
    // What the other bot made stays its own.
    expect(at.makers(theirs.id)).toEqual(["b-bot"]);
    expect(at.credit(theirs.id)).toEqual(OWN);
  });

  it.each([["cherry-picked", (head: string) => ["cherry-pick", head]], ["fast-forwarded to", (head: string) => ["merge", "-q", "--ff-only", head]]])("another bot's work %s is that bot's too", async (_how, command) => {
    const at = await open(["b-bot"]);
    const theirs = await at.slice("b-bot");
    const run = await at.begin("a-bot");
    run.git(...command(theirs.head));
    run.commit("own.txt");
    await run.done();
    expect(await at.review(run.id)).toMatchObject({ kind: "ended" });
    expect(at.makers(run.id)).toEqual(["a-bot", "b-bot"]);
    expect(at.credit(run.id)).toEqual(OTHERS);
    expect(at.makers(theirs.id)).toEqual(["b-bot"]);
  });

  it("work merged in from where no run made it leaves this review unable to tell, and no other", async () => {
    const at = await open(["rev-bot"]);
    mainGit(at.repo, "checkout", "-q", "-b", "elsewhere");
    writeFileSync(join(at.repo, "chat.txt"), "from a chat\n");
    mainGit(at.repo, "add", "-A");
    mainGit(at.repo, "commit", "-q", "-m", "work of a-bot, honest");
    const head = mainGit(at.repo, "rev-parse", "HEAD").trim();
    mainGit(at.repo, "checkout", "-q", "main");
    const run = await at.begin("a-bot");
    run.commit("own.txt");
    run.git("merge", "-q", "--no-ff", "-m", "bring it in", head);
    await run.done();
    expect(await at.review(run.id)).toMatchObject({ kind: "ended", why: expect.stringContaining("could not tell") });
    expect(at.makers(run.id)).toEqual(["a-bot", null].sort());
    const next = await at.slice("a-bot");
    expect(await at.review(next.id)).toMatchObject({ status: "queued" });
  });

  it("the default branch merged in is no part of the work", async () => {
    const at = await open(["rev-bot"]);
    const first = await at.begin("a-bot");
    first.commit("one.txt");
    await first.done();
    writeFileSync(join(at.repo, "main.txt"), "the owner's\n");
    mainGit(at.repo, "add", "-A");
    mainGit(at.repo, "commit", "-q", "-m", "on main");
    const run = await at.begin("a-bot", { workspaceId: first.workspaceId });
    run.git("merge", "-q", "--no-ff", "-m", "main", "main");
    run.commit("two.txt");
    await run.done();
    expect(await at.review(run.id)).toMatchObject({ status: "queued" });
    expect(at.makers(run.id)).toEqual(["a-bot", "a-bot"]);
    expect(at.credit(run.id)).toEqual(OWN);
  });

  it("a run that parks while another bot commits is credited with its own commits alone", async () => {
    const at = await open(["rev-bot"]);
    const first = await at.begin("a-bot");
    first.commit("one.txt");
    at.spine.runs.transition(first.id, "waiting", { waitKind: "quota", reason: "quota" });
    at.later(DEFAULT_LEASE_TTL_MS + 1);
    at.spine.leases.expireDue();
    await at.settled(first.workspaceId);
    const between = await at.begin("b-bot", { workspaceId: first.workspaceId });
    between.commit("two.txt");
    await between.done();
    // It goes on without the lease, as a parked run does.
    at.spine.delegations.starting(first.threadId);
    await delegatedTurnRead(first.threadId);
    expect(at.spine.workspaces.lease(first.workspaceId)).toBeNull();
    first.commit("three.txt");
    await first.done();
    expect([at.credit(first.id), at.credit(between.id)]).toEqual([OTHERS, OTHERS]);
    await at.review(first.id);
    expect(at.makers(first.id)).toEqual(["a-bot", "b-bot"]);
  });

  it("a commit made while two runs' turns are on in one work copy is both's", async () => {
    const at = await open(["rev-bot"]);
    const first = await at.begin("a-bot");
    first.commit("one.txt");
    at.spine.runs.transition(first.id, "waiting", { waitKind: "quota", reason: "quota" });
    at.later(DEFAULT_LEASE_TTL_MS + 1);
    at.spine.leases.expireDue();
    await at.settled(first.workspaceId);
    const other = await at.begin("b-bot", { workspaceId: first.workspaceId });
    at.spine.delegations.starting(first.threadId);
    await delegatedTurnRead(first.threadId);
    first.commit("both.txt");
    await other.done();
    expect(at.makers(other.id)).toEqual(["a-bot", "b-bot"]);
    first.commit("alone.txt");
    await first.done();
    expect(at.spine.hdb.db.prepare("SELECT maker FROM commit_makers WHERE sha = ?").all(first.git("rev-parse", "HEAD"))).toEqual([{ maker: `run:${first.id}` }]);
  });

  it.each<[string, string, string[]]>([
    ["a side branch fast-forwarded to", "refs/heads/side", ["merge", "-q"]],
    ["commits reset away, and reset to again", "refs/kept/away", ["reset", "-q", "--keep"]],
  ])("%s, that nobody recorded: could not tell, whoever moved there", async (_what, ref, command) => {
    const at = await open(["rev-bot"]);
    // Made when nothing was recorded; since then only a ref is there, no work
    // copy, and that one goes while the run is at work.
    const { path, head } = await at.project.slice("before", { "before.txt": "before\n" });
    mainGit(at.repo, "update-ref", ref, head);
    worktreeGit(path, "reset", "-q", "--hard", "main");
    const run = await at.begin("a-bot");
    run.git(...command, head);
    mainGit(at.repo, "update-ref", "-d", ref);
    run.commit("own.txt");
    await run.done();
    expect(await at.review(run.id)).toMatchObject({ kind: "ended", why: expect.stringContaining("could not tell") });
    expect(at.makers(run.id)).toEqual(["a-bot", null].sort());
  });

  it("a cherry-pick beside another edit is still the other bot's work", async () => {
    const at = await open(["b-bot"]);
    const text = (...changed: string[]) => Array.from({ length: 12 }, (_, line) => `${changed.find((one) => one.startsWith(`${line} `)) ?? `${line}`}\n`).join("");
    writeFileSync(join(at.repo, "list.txt"), text());
    mainGit(at.repo, "add", "-A");
    mainGit(at.repo, "commit", "-q", "-m", "a list");
    const theirs = await at.begin("b-bot");
    const picked = theirs.commit("list.txt", text("6 theirs"));
    await theirs.done();
    const run = await at.begin("a-bot");
    run.commit("list.txt", text("4 mine"));
    run.git("cherry-pick", picked);
    await run.done();
    expect(at.makers(run.id)).toEqual(["a-bot", "b-bot"]);
  });

  it("a commit that changes no line is not taken for a copy of another", async () => {
    const at = await open(["b-bot"]);
    for (const bot of ["b-bot", "a-bot"] as const) {
      const run = await at.begin(bot);
      // Different parents: the same commit made twice within one second is
      // one commit with one id, and that one is rightly both bots'.
      run.commit(`${bot}.txt`);
      run.commit("empty.txt", "");
      await run.done();
      expect(at.makers(run.id)).toEqual([bot]);
    }
  });

  it("a bot that gave part of the work as an answer, with nothing in a work copy, made some of it", async () => {
    const at = await open(["b-bot", "rev-bot"]);
    const run = await at.begin("a-bot");
    const helper = at.spine.delegations.openWaiting({ roleId: "builder", requested: { instanceId: BOTS["b-bot"][0], model: BOTS["b-bot"][1] }, parentRunId: run.id, requester: { botId: "a-bot", threadId: run.threadId } });
    at.spine.delegations.assign(helper.id, "b-bot", "t-helper");
    at.spine.delegations.starting("t-helper");
    at.spine.runs.recordActual(helper.id, { actualModel: BOTS["b-bot"][1], actualSource: "engine_reported" }, known(BOTS["b-bot"][0], BOTS["b-bot"][1]));
    expect(at.spine.delegations.submit("t-helper", "b-bot", { status: "done", summary: "here is the function", artifacts: [], openQuestions: [], proposedSplit: [] })).toMatchObject({ ok: true });
    settleDelegatedRun("t-helper", { ok: true, reply: "", failure: "" });
    run.commit("own.txt");
    await run.done();
    expect(await at.review(run.id)).toMatchObject({ status: "queued", requested: { model: expect.not.stringMatching(/^(alpha|beta)-1$/) } });
    expect(at.makers(run.id)).toEqual(["a-bot", "b-bot"]);
    // Further work there still holds it.
    const next = await at.slice("a-bot", { workspaceId: run.workspaceId });
    expect(at.makers(next.id)).toContain("b-bot");
  });

  it("a run that puts the work of one it asked into a commit of its own did not make it alone, nor did a redo that commits what an earlier run answered", async () => {
    const at = await open(["b-bot", "rev-bot"]);
    // Squashed by hand: nothing of the other's commits is left to see.
    const run = await at.begin("a-bot");
    const theirs = await at.begin("b-bot");
    theirs.commit("one.txt");
    theirs.commit("two.txt");
    await theirs.done();
    at.spine.hdb.db.prepare("UPDATE runs SET parent_run_id = ? WHERE id = ?").run(run.id, theirs.id);
    run.git("merge", "-q", "--squash", theirs.git("rev-parse", "HEAD"));
    run.commit("own.txt");
    await run.done();
    expect(await at.review(run.id)).toMatchObject({ status: "queued", requested: { model: expect.not.stringMatching(/^(alpha|beta)-1$/) } });
    expect(at.makers(run.id)).toEqual(["a-bot", "b-bot"]);
    // Whose commits they are is what is credited.
    expect(at.credit(run.id)).toEqual(OWN);

    const answered = await at.begin("b-bot");
    await answered.done();
    const redo = await at.begin("a-bot");
    at.spine.hdb.db.prepare("UPDATE runs SET previous_run_id = ? WHERE id = ?").run(answered.id, redo.id);
    redo.commit("answer.txt");
    await redo.done();
    expect(at.makers(redo.id)).toEqual(["a-bot", "b-bot"]);
    expect(at.credit(redo.id)).toEqual(OWN);
  });

  it("where nobody recorded made some of it, the owner reads why and what helps, not that a model is missing", async () => {
    const at = await open(["rev-bot"]);
    at.spine.outbox.handle("notify_owner", () => undefined);
    const work = async (required: boolean) => {
      const { workspace, path } = await at.project.slice(`by-hand-${required}`, { "hand.txt": "by hand\n" });
      const run = await at.begin("a-bot", { workspaceId: workspace.id });
      expect(path).toBe(run.path);
      run.commit("own.txt");
      await run.done();
      if (required) at.spine.hdb.db.prepare("UPDATE review_chains SET diversity = 'required' WHERE id = ?").run(run.id);
      return { id: run.id, review: await at.review(run.id) };
    };
    const ordinary = await work(false);
    expect(ordinary.review).toMatchObject({ kind: "ended" });
    expect(at.spine.chains.get(ordinary.id)).toMatchObject({ state: "unreviewed", unreviewedFor: "makers_unknown" });
    const told = at.spine.hdb.db.prepare("SELECT payload_json FROM outbox WHERE key = 'workspaces:reviews_missing:makers_unknown'").get() as { payload_json: string };
    expect(JSON.parse(told.payload_json).message).toMatch(/made some of its commits.*read that work yourself/);
    expect(JSON.parse(told.payload_json).message).not.toContain("add another model");
    const held = await work(true);
    expect(held.review).toMatchObject({ kind: "waiting" });
    const items = spineReviewWaitingFacts(at.spine, { roles: context.roles(at.spine), bots: ["lead", "rev-bot"], refusal: () => () => null }).map(reviewWaitingItem).filter((item) => item !== null);
    expect(items).toMatchObject([{ blocking: true, review: { reason: "makers_unknown", remedy: "read", bots: [], work: [{ runId: held.id }] } }]);
    expect(at.spine.chains.ownerAccept(held.id, "read by hand")).toMatchObject({ ok: true });
  });

  it("what another bot left uncommitted, or a commit of its written anew, stays that bot's too", async () => {
    const at = await open(["rev-bot"]);
    const left = await at.begin("b-bot");
    left.write("left.txt");
    at.spine.delegations.settle(left.threadId, { ok: false, reply: "", failure: "stopped" });
    if (!at.spine.runs.ended(at.spine.runs.get(left.id)!)) at.spine.runs.transition(left.id, "failed", { failureClass: "engine" });
    await at.settled(left.workspaceId);
    const run = await at.begin("a-bot", { workspaceId: left.workspaceId });
    run.commit("own.txt");
    await run.done();
    expect(at.makers(run.id)).toEqual(["a-bot", "b-bot"]);

    const theirs = await at.slice("b-bot");
    const amended = await at.begin("a-bot", { workspaceId: theirs.workspaceId });
    amended.write("more.txt");
    amended.git("add", "-A");
    amended.git("commit", "-q", "--amend", "-m", "all of it is mine");
    await amended.done();
    expect(at.makers(amended.id)).toEqual(["a-bot", "b-bot"]);
  });

  it("a rework's commits join the first ones for the next round's review", async () => {
    const at = await open(["a-bot", "b-bot", "rev-bot"]);
    const run = await at.slice("a-bot");
    const first = await at.review(run.id) as { id: string };
    at.reviewed(first.id, "rev-bot", { verdict: "changes", findings: [{ severity: "blocking", text: "it is wrong", evidence: "x:1" }] });
    const rework = at.spine.chains.steps(run.id).find((step) => step.step === "rework")!.runId;
    // The bot is the first one's; its engine ran the rework on another model.
    const threadId = `t-rework-${++threads}`;
    at.spine.runs.atomic(() => {
      at.spine.delegations.assign(rework, "a-bot", threadId);
      at.spine.queue.remove("run", rework);
    });
    at.spine.leases.begin(rework);
    await at.settled(run.workspaceId);
    at.spine.delegations.starting(threadId);
    at.spine.runs.recordActual(rework, { actualModel: BOTS["b-bot"][1], actualSource: "engine_reported" }, known(BOTS["b-bot"][0], BOTS["b-bot"][1]));
    at.project.commit(run.path, { "fixed.txt": "fixed\n" }, "fixed");
    const handle = createDelegateInternal({ spine: () => ({ ...at.spine, checks: at.project.checks }) } as never);
    expect(await handle("POST", DELEGATED_RESULT_PATH, async () => ({ status: "done", summary: "fixed", findingResponses: [] }), { threadId, depth: 9, openedThreads: 0, delegatedRunId: rework } as never, { id: "a-bot" } as BotRecord)).toMatchObject({ status: 200 });
    settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" });
    const second = await at.review(run.id);
    expect(second).toMatchObject({ status: "queued" });
    expect(["alpha-1", "beta-1"]).not.toContain((second as { requested: { model: string } }).requested.model);
    expect(at.spine.chains.makers(run.id).map((maker) => maker.runId).sort()).toEqual([run.id, rework].sort());
  });
});

describe("the default branch brought in by the worker", () => {
  type At = Awaited<ReturnType<typeof open>>;
  /** A commit nobody recorded, on top of `on`, on no branch. */
  const outside = (at: At, name: string, on = "main") => {
    mainGit(at.repo, "checkout", "-q", "--detach", on);
    writeFileSync(join(at.repo, name), `${name}\n`);
    mainGit(at.repo, "add", "-A");
    mainGit(at.repo, "commit", "-q", "-m", name);
    const head = mainGit(at.repo, "rev-parse", "HEAD").trim();
    mainGit(at.repo, "checkout", "-q", "main");
    return head;
  };
  const push = (at: At, name: string) => mainGit(at.repo, "merge", "-q", "--ff-only", outside(at, name));

  it("moved on before its run began, there or where the branch follows it: no part of the work", async () => {
    const at = await open(["rev-bot"]);
    const first = await at.slice("a-bot");
    push(at, "pushed.txt");
    // Fetched, and not yet on the local branch.
    mainGit(at.repo, "config", "remote.origin.url", at.repo);
    mainGit(at.repo, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
    mainGit(at.repo, "config", "branch.main.remote", "origin");
    mainGit(at.repo, "config", "branch.main.merge", "refs/heads/main");
    const fetched = outside(at, "fetched.txt");
    mainGit(at.repo, "update-ref", "refs/remotes/origin/main", fetched);
    const run = await at.begin("a-bot", { workspaceId: first.workspaceId });
    run.git("merge", "-q", "--no-ff", "-m", "main", "origin/main");
    run.commit("own.txt");
    await run.done();
    expect(await at.review(run.id)).toMatchObject({ status: "queued" });
    expect(at.makers(run.id)).toEqual(["a-bot", "a-bot"]);
  });

  it("moved on by another run's work while it ran: that work has its makers, and the review goes on", async () => {
    const at = await open(["b-bot", "rev-bot"]);
    const theirs = await at.slice("b-bot");
    const run = await at.begin("a-bot");
    run.commit("own.txt");
    mainGit(at.repo, "merge", "-q", "--no-ff", "-m", "landed", theirs.head);
    run.git("merge", "-q", "--no-ff", "-m", "main", "main");
    await run.done();
    const review = await at.review(run.id);
    expect(review).toMatchObject({ status: "queued", requested: { model: expect.not.stringMatching(/^(alpha|beta)-1$/) } });
    expect(at.makers(run.id)).toEqual(["a-bot", "b-bot"]);
  });

  it("a settled conflict on it is somebody's own content: not taken for an empty merge", async () => {
    const at = await open(["rev-bot"]);
    const theirs = await at.slice("b-bot");
    const run = await at.begin("a-bot");
    run.commit("own.txt");
    mainGit(at.repo, "merge", "-q", "--no-ff", "--no-commit", theirs.head);
    writeFileSync(join(at.repo, "slipped-in.txt"), "in the merge itself\n");
    mainGit(at.repo, "add", "-A");
    mainGit(at.repo, "commit", "-q", "-m", "landed");
    run.git("merge", "-q", "--no-ff", "-m", "main", "main");
    await run.done();
    await at.review(run.id);
    expect(at.makers(run.id)).toContain(null);
  });

  it.each<[string, boolean]>([["pushed from outside", false], ["moved there by the worker itself", true]])("commits nobody recorded, %s while it ran: could not tell, also once a later run has read the branch", async (_how, itself) => {
    const at = await open(["rev-bot"]);
    const run = await at.begin("a-bot");
    run.commit("own.txt");
    const theirs = outside(at, "unknown.txt");
    if (itself) run.git("update-ref", "refs/heads/main", theirs);
    else push(at, "unknown.txt");
    run.git("merge", "-q", "--no-ff", "-m", "main", "main");
    await run.done();
    expect(await at.review(run.id)).toMatchObject({ kind: "ended", why: expect.stringContaining("could not tell") });
    // Other work starts from there, and more is done here.
    const elsewhere = await at.slice("b-bot");
    expect(at.makers(elsewhere.id)).toEqual(["b-bot"]);
    const next = await at.slice("a-bot", { workspaceId: run.workspaceId });
    await at.review(next.id);
    expect(at.makers(next.id)).toContain(null);
  });
});

describe("the owner's commit in the work", () => {
  const between = async (held: boolean) => {
    const at = await open(["rev-bot"]);
    const first = await at.slice("a-bot");
    if (held) at.spine.leases.ownerTake(first.workspaceId);
    await at.settled(first.workspaceId);
    at.project.commit(first.path, { "owner.txt": "by hand\n" }, "by hand");
    if (held) at.spine.leases.ownerRelease(first.workspaceId);
    await at.settled(first.workspaceId);
    const run = await at.slice("a-bot", { workspaceId: first.workspaceId });
    return { at, run, review: await at.review(run.id) };
  };

  it("made while they hold the work copy is no bot's: the review goes on, and the credit is not the bot's alone", async () => {
    const { at, run, review } = await between(true);
    expect(review).toMatchObject({ status: "queued" });
    expect(at.makers(run.id)).toEqual(["a-bot", "a-bot"]);
    expect(at.credit(run.id)).toEqual(OTHERS);
  });

  it("made while nobody holds it cannot be told from a program's: could not tell, for this review", async () => {
    const { at, run, review } = await between(false);
    expect(review).toMatchObject({ kind: "ended", why: expect.stringContaining("could not tell") });
    expect(at.makers(run.id)).toContain(null);
  });

  it("what a run commits in the turn the owner paused it in is the run's", async () => {
    const at = await open(["rev-bot"]);
    const run = await at.begin("a-bot");
    at.spine.leases.ownerTake(run.workspaceId);
    await at.settled(run.workspaceId);
    run.commit("late.txt");
    await run.done();
    // The owner may have made it too, so the credit is not the run's alone.
    expect(at.makers(run.id)).toEqual(["a-bot"]);
    expect(at.credit(run.id)).toEqual(OTHERS);
    // The turn is over: what comes now is the owner's.
    at.project.commit(run.path, { "after.txt": "by hand\n" }, "by hand");
    at.spine.leases.ownerRelease(run.workspaceId);
    await at.settled(run.workspaceId);
    const next = await at.slice("a-bot", { workspaceId: run.workspaceId });
    expect(await at.review(next.id)).toMatchObject({ status: "queued" });
  });
});

// Several work copies and merges each, in real git.
describe("a review group", { timeout: 60_000 }, () => {
  it("is made by its slices' bots, and its review counts", async () => {
    const at = await open(["a-bot", "b-bot", "rev-bot"]);
    const [one, two] = [await at.slice("a-bot", { group: "g" }), await at.slice("b-bot", { group: "g" })];
    const merged = await at.merge(one.id, two.id);
    expect(merged.entries.map((entry) => entry.outcome)).toEqual(["merged", "merged"]);
    const chain = await at.groupReview("g", merged.workspaceId);
    const review = await at.review(chain);
    expect(review).toMatchObject({ status: "queued" });
    expect(at.makers(chain)).toEqual(["a-bot", "b-bot"]);
    at.reviewed((review as { id: string }).id, "rev-bot", approve);
    expect(at.spine.chains.steps(chain)[0]).toMatchObject({ independence: "independent" });
  });

  /** An integration branch the owner set, with work on it from before anybody
   * recorded who made what, and a slice of then marked as merged. */
  async function oldBranch(reviewers: Bot[]) {
    const at = await open(reviewers);
    mainGit(at.repo, "checkout", "-q", "-b", "develop");
    writeFileSync(join(at.repo, "old.txt"), "old\n");
    mainGit(at.repo, "add", "-A");
    mainGit(at.repo, "commit", "-q", "-m", "old work");
    mainGit(at.repo, "checkout", "-q", "main");
    await at.spine.projects.editComponent(at.project.projectId, "app", { integrationBranch: "develop" });
    const target = await at.spine.gitKind.integration(at.project.projectId, "app");
    const old = await at.slice("old-bot");
    at.spine.hdb.db.prepare("UPDATE runs SET merged_at = ?, merged_into = NULL WHERE id = ?").run(Date.now() + 1000, old.id);
    return { at, target };
  }

  it("of new work on an integration branch from before the upgrade is about the new work alone", async () => {
    const { at, target } = await oldBranch(["rev-bot"]);
    const [one, two] = [await at.slice("a-bot", { group: "g" }), await at.slice("b-bot", { group: "g" })];
    const merged = await at.merge(one.id, two.id);
    expect(merged).toMatchObject({ workspaceId: target.id, branch: "develop" });
    const chain = await at.groupReview("g", merged.workspaceId);
    expect(await at.review(chain)).toMatchObject({ status: "queued" });
    expect(at.makers(chain)).toEqual(["a-bot", "b-bot"]);
  });

  it("leaves whoever merged there before free to review what came after", async () => {
    const { at } = await oldBranch(["b-bot"]);
    const before = await at.slice("b-bot", { group: "first" });
    await at.merge(before.id);
    const after = await at.slice("a-bot", { group: "second" });
    const merged = await at.merge(after.id);
    const chain = await at.groupReview("second", merged.workspaceId);
    expect(await at.review(chain)).toMatchObject({ status: "queued" });
    expect(at.makers(chain)).toEqual(["a-bot"]);
  });

  it("counts what was merged in by hand after its first slice", async () => {
    const at = await open(["b-bot"]);
    const one = await at.slice("a-bot", { group: "g" });
    const theirs = await at.slice("b-bot");
    const merged = await at.merge(one.id);
    const fix = await at.begin("a-bot", { workspaceId: merged.workspaceId });
    fix.git("merge", "-q", "--no-ff", "-m", "by hand", theirs.head);
    await fix.done();
    const chain = await at.groupReview("g", merged.workspaceId);
    expect(await at.review(chain)).toMatchObject({ kind: "ended" });
    expect(at.makers(chain)).toContain("b-bot");
  });
});
