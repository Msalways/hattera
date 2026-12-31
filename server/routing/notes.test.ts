// What becomes of a review's notes (notes.ts): the lead reads that nothing has
// to be done, one later job that works on that code is given them, and its
// reviewer knows. Jobs go through the delegate route and the capacity queue,
// in real git work copies over a real hattera.db. No engine, server or
// keychain. Neutral names only (scripts/check-model-literals.mjs).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { DOING_ASSURANCE, UNKNOWN_AUTH, type EngineCapability, type ModelIdentity } from "../../shared/routing.ts";
import type { BotRecord } from "../store.ts";
import { poolOf, type FixtureEntry } from "../testing/pool-fixture.ts";
import { spineProject } from "../testing/spine-project.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { integrate } from "../workspaces/integrate.ts";
import { createDelegateInternal, DELEGATED_RESULT_PATH, type QueuedRunPayload } from "./delegate-internal.ts";
import { filesOfNote, namesFile, notesOfTries } from "./notes.ts";
import { ensureReview, type ReviewStartContext } from "./review-start.ts";
import { chainLines } from "./review-chain.ts";
import { UNKNOWN_HEADROOM } from "./router.ts";
import { settleDelegatedRun } from "./spine.ts";

afterEach(() => stopRoutingSpine());

const LEAD = { botId: "lead", threadId: "t-lead" };
const known = (instanceId: string, id: string): ModelIdentity => ({ known: true, maker: instanceId, id, name: id, base: id, released: null, source: "engine-listing" });
const MODELS = { builder: ["acct-a", "alpha-1"], reviewer: ["acct-b", "beta-1"] } as const;
const POOL = Object.values(MODELS).map(([instanceId, model]): FixtureEntry => ({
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
const note = (text: string, evidence: string) => ({ severity: "minor", text, evidence, breaks: "none" });
const GIVEN = "Notes of an earlier review of this code.";

async function open() {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-notes-")), appVersion: "9.9.9" });
  spine.hdb.db.prepare(`INSERT INTO role_definitions (role_id, version, writer_class, may_delegate, output_schema, assurance_json, created_at, created_by)
    SELECT role_id, version + 1, writer_class, may_delegate, output_schema, ?, created_at, created_by FROM role_definitions WHERE role_id = 'builder' ORDER BY version DESC LIMIT 1`)
    .run(JSON.stringify({ ...DOING_ASSURANCE, normal: { ...DOING_ASSURANCE.normal, review: "always" } }));
  spine.roles.patchRoles([{ roleId: "builder", bots: ["a-bot"] }, { roleId: "verifier", bots: ["rev-bot"] }], { botExists: () => true });
  const project = await spineProject(spine);
  let threads = 0;
  let slots = 9;
  /** The first message each run's worker was sent. */
  const sent = new Map<string, string>();
  const starts = (options: { onThreadCreated(task: { threadId: string }): void; message(task: { threadId: string }): string }) => {
    const task = { threadId: `t-${++threads}` };
    options.onThreadCreated(task);
    sent.set(task.threadId, options.message(task));
    return task.threadId;
  };
  const internal = createDelegateInternal({
    spine: () => ({ ...spine, checks: project.checks }), world: async () => context.world(spine), roles: () => context.roles(spine), owner: () => ({}), threadSenders: () => [], leadSelection: () => undefined, runApprovalMode: () => undefined,
    roomThreads: { records: () => null, roomOfThread: () => null }, leadBots: () => ["lead"], maxDepth: 2, maxThreadsOpened: 50, bot: (id: string) => ({ id, name: id }), handoffRefusal: () => null, freeSlots: () => slots,
    engineFacts: () => ({ effortLevels: null, variants: [] }), live: () => true, canSubmit: () => true, origin: () => null, approvalRequired: () => false, queueChanged: () => undefined,
    openHandoff: (_caller: unknown, _from: unknown, _thread: string, _owner: unknown, target: BotRecord, options: Parameters<typeof starts>[0]) => ({ status: 201, body: { delegationId: `d-${threads}`, threadId: starts(options), botName: target.name } }),
    openQueuedHandoff: (_lead: unknown, _thread: string, _owner: unknown, _target: unknown, options: Parameters<typeof starts>[0]) => {
      starts(options);
      return { ok: true, handoffId: `h-${threads}` };
    },
  } as never);
  const settled = async (workspaceId: string) => {
    await new Promise((resolve) => setImmediate(resolve));
    await spine.gitKind.settled(workspaceId);
  };
  /** The lead hands out a job: its run. */
  async function delegate(workspace: Record<string, unknown>, files?: string[]) {
    const reply = (await internal("POST", "/api/internal/delegate", async () => ({ title: "T", brief: { goal: "Do the next thing", doneCheck: "it works", ...(files ? { files } : {}) }, role: "builder", toBotId: "a-bot",
      selection: { instanceId: MODELS.builder[0], model: MODELS.builder[1] }, reason: "its own model", workspace }), { threadId: LEAD.threadId, depth: 0, openedThreads: 0 } as never, { id: LEAD.botId, name: "Lead" } as BotRecord))!;
    if (reply.status !== 201) throw new Error(JSON.stringify(reply.body));
    return spine.runs.get(String(reply.body.runId))!.id;
  }
  const messageOf = (runId: string) => sent.get(spine.runs.get(runId)!.threadId!) ?? "";
  /** The run's worker commits `files` and hands in. */
  async function works(runId: string, files: Record<string, string>) {
    const { threadId, workspaceId } = spine.runs.get(runId)!;
    spine.leases.begin(runId);
    await settled(workspaceId!);
    spine.delegations.starting(threadId!);
    spine.runs.recordActual(runId, { actualModel: MODELS.builder[1], actualSource: "engine_reported" }, known(...MODELS.builder));
    project.commit(spine.gitKind.pathOf(workspaceId!), files, "work");
    expect(await internal("POST", DELEGATED_RESULT_PATH, async () => ({ status: "done", summary: "s" }), { threadId, depth: 9, openedThreads: 0, delegatedRunId: runId } as never, { id: "a-bot" } as BotRecord)).toMatchObject({ status: 200 });
    settleDelegatedRun(threadId!, { ok: true, reply: "", failure: "" });
    await settled(workspaceId!);
  }
  /** Its review, queued: the review's run and what it is given. */
  async function review(chainId: string) {
    const started = await ensureReview(spine, context, chainId);
    if (started.kind !== "queued") throw new Error(JSON.stringify(started));
    return { id: started.runId, text: (spine.queue.get("run", started.runId)!.payload as QueuedRunPayload).request.chain!.text! };
  }
  /** The review is done, by the reviewing bot. */
  async function passes(reviewId: string, findings: unknown[] = []) {
    const threadId = `t-${++threads}`;
    spine.runs.atomic(() => {
      spine.delegations.assign(reviewId, "rev-bot", threadId);
      spine.queue.remove("run", reviewId);
    });
    spine.delegations.starting(threadId);
    spine.runs.recordActual(reviewId, { actualModel: MODELS.reviewer[1], actualSource: "engine_reported" }, known(...MODELS.reviewer));
    expect(await internal("POST", DELEGATED_RESULT_PATH, async () => ({ status: "done", summary: "read", verdict: "approve", findings }), { threadId, depth: 9, openedThreads: 0, delegatedRunId: reviewId } as never, { id: "rev-bot" } as BotRecord)).toMatchObject({ status: 200 });
    settleDelegatedRun(threadId, { ok: true, reply: "", failure: "" });
  }
  /** A finished slice whose review passed with `findings`. */
  async function reviewed(files: Record<string, string>, findings: unknown[]) {
    const id = await delegate({ project: "fixture", purpose: "slice", sliceKey: `s${++threads}` });
    await works(id, files);
    await passes((await review(id)).id, findings);
    return { id, workspaceId: spine.runs.get(id)!.workspaceId! };
  }
  const merge = async (id: string) => (await integrate({ runs: spine.runs, workspaces: spine.workspaces, leases: spine.leases, gitKind: spine.gitKind, projects: spine.projects, checks: project.checks }, { runs: [id] }, spine.runs.askedBy(LEAD.botId, {})) as { workspaceId: string }).workspaceId;
  const cancel = (runId: string) => spine.runs.transition(runId, "cancelled", { reason: "stopped" });
  const givenTo = (chainId: string) => spine.chains.findings(chainId).map((found) => found.givenRunId);
  const lastWake = () => String((JSON.parse((spine.hdb.db.prepare("SELECT payload_json FROM outbox WHERE kind = 'wake_requester' ORDER BY rowid DESC LIMIT 1").get() as { payload_json: string }).payload_json) as { report: string }).report);
  return { spine, internal, delegate, messageOf, works, review, passes, reviewed, merge, cancel, givenTo, lastWake, full: (none: boolean) => { slots = none ? 0 : 9; } };
}

describe("the notes of a review that passed", { timeout: 120_000 }, () => {
  it("are for the lead to know and not to do, and go to one later job on that code, whose reviewer knows", async () => {
    const at = await open();
    const work = await at.reviewed({ "first.txt": "one\n", "second.txt": "two\n" }, [note("the first is loose", "first.txt:1"), note("the second is long", "second.txt:1")]);
    const report = at.lastWake();
    expect(report).toContain("Review passed");
    expect(report).toContain("findings: none\nnotes (the check let the work through with these in view, and it stands as it is. They are to know, not to do: start no job for one, and tell the person those they would want to know. Hattera gives each to the next job that works on that code. One that shows something the person asked for is missing or does not work is no note: redo it with previous_run ");
    expect(report).toContain("round 1: the first is loose");
    expect(report).not.toContain("minor, open");

    // From the default branch, which does not have that code.
    const apart = await at.delegate({ project: "fixture", purpose: "slice", sliceKey: "apart" });
    expect(at.messageOf(apart)).not.toContain(GIVEN);
    expect(at.givenTo(work.id)).toEqual([null, null]);

    const workspaceId = await at.merge(work.id);
    const next = await at.delegate({ workspaceId }, ["./first.txt", "docs/"]);
    expect(at.messageOf(next)).toContain(GIVEN);
    expect(at.messageOf(next)).toContain("- the first is loose (first.txt:1)");
    expect(at.messageOf(next)).not.toContain("the second is long");
    expect(at.givenTo(work.id)).toEqual([next, null]);
    expect(chainLines(at.spine.chains, { id: work.id }).join("\n")).toMatch(new RegExp(`findings: \\S+ note \\(given to run ${next}\\), \\S+ note$`));

    await at.works(next, { "first.txt": "one, tight\n" });
    const { text } = await at.review(next);
    expect(text).toContain("The work was also given these notes of an earlier review, to settle in code it changes anyway. Settling one is part of its task, and leaving one is no fault:\n- the first is loose (first.txt:1)");
    expect(text).not.toContain("the second is long");
  });

  it("are free again when the job they were given to failed, and stay with its next try", async () => {
    const at = await open();
    const work = await at.reviewed({ "first.txt": "one\n" }, [note("the first is loose", "first.txt:1")]);
    const where = { workspaceId: work.workspaceId };
    const first = await at.delegate(where);
    expect(at.messageOf(first)).toContain("the first is loose");
    // Under way: nobody else gets it.
    const between = await at.delegate({ project: "fixture", purpose: "slice", sliceKey: "between" });
    at.cancel(between);
    expect(at.spine.chains.freeNotes(at.spine.workspaces.get(work.workspaceId)!.projectId, "app")).toEqual([]);

    at.cancel(first);
    const second = await at.delegate(where);
    expect(at.messageOf(second)).toContain("the first is loose");
    expect(at.givenTo(work.id)).toEqual([second]);

    // Another model tries it again: the note is that try's too.
    const { frozen: _frozen, ...requested } = at.spine.runs.get(second)!.requested;
    at.spine.runs.transition(second, "failed", { failureClass: "quota", reason: "limit" });
    const again = at.spine.runs.retryWith(second, { requested, selectionSource: "recovery", unassigned: true, reason: "again" });
    expect(notesOfTries(at.spine, again).map((found) => found.text)).toEqual(["the first is loose"]);
    expect(at.spine.chains.freeNotes(at.spine.workspaces.get(work.workspaceId)!.projectId, "app")).toEqual([]);
    at.cancel(again.id);
    expect(at.spine.chains.freeNotes(at.spine.workspaces.get(work.workspaceId)!.projectId, "app")).toHaveLength(1);
  });

  it("reach a job that waited for a slot, five at most, and never a fault or one that was answered", async () => {
    const at = await open();
    const work = await at.reviewed({ "first.txt": "one\n" }, [1, 2, 3, 4, 5, 6].map((number) => note(`note ${number}`, "first.txt:1")));
    at.spine.hdb.db.prepare("UPDATE review_findings SET response = 'fixed', response_run_id = ? WHERE text = 'note 2'").run(work.id);
    at.full(true);
    const waiting = await at.delegate({ workspaceId: work.workspaceId });
    expect(at.spine.runs.get(waiting)!.threadId).toBeNull();
    at.full(false);
    at.internal.dispatchQueued(at.spine.queue.get("run", waiting)!, "a-bot");
    const said = at.messageOf(waiting);
    expect([1, 2, 3, 4, 5, 6].filter((number) => said.includes(`- note ${number} (`))).toEqual([1, 3, 4, 5, 6]);

    const more = await at.reviewed({ "more.txt": "more\n" }, [1, 2, 3, 4, 5, 6, 7].map((number) => note(`later ${number}`, "more.txt:1")));
    const next = await at.delegate({ workspaceId: more.workspaceId });
    expect(at.givenTo(more.id).filter((runId) => runId === next)).toHaveLength(5);
  });
});

describe("the files of a note and of a job", () => {
  const tracked = [".gitignore", "README.md", "src/sheet.js", "src/sheet.json", "src/old/sheet.js", "test/sheet.test.js"];
  const of = (evidence: string, text = "") => filesOfNote({ evidence, text }, tracked);

  it("reads a note's files by their path, else by their name", () => {
    expect(of("src/sheet.js:196 returns -n")).toEqual(["src/sheet.js"]);
    expect(of("C:\\copies\\w1\\src\\sheet.js line 3")).toEqual(["src/sheet.js"]);
    expect(of("sheet.js:196")).toEqual(["src/sheet.js", "src/old/sheet.js"]);
    expect(of("git show", "The commit removes node_modules/ from .gitignore.")).toEqual([".gitignore"]);
    expect(of("npm test passes")).toEqual([]);
  });

  it("takes a brief's file, folder or pattern", () => {
    for (const files of [["src/sheet.js"], ["src/"], ["src"], ["./src/**/*.js"], ["src\\"], ["."], ["docs", "src/"]]) expect(namesFile(files, "src/sheet.js")).toBe(true);
    for (const files of [[], ["src/sheet"], ["sr"], ["test/"], ["sheet.js"]]) expect(namesFile(files, "src/sheet.js")).toBe(false);
  });
});
