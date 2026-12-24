// propose_checks: a delegated worker proposes check commands for the
// component it works in, the owner approves or dismisses them. A real
// hattera.db and a fixture repository in temporary folders; no engine and
// no server run, and nothing proposed is ever run.
import { afterEach, describe, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { briefText } from "../routing/delegate.ts";
import { createDelegateInternal, lacksChecks, PROPOSE_CHECKS_PATH } from "../routing/delegate-internal.ts";
import { createOutbox } from "../routing/outbox.ts";
import { createTimerService } from "../routing/timers.ts";
import type { BotRecord } from "../store.ts";
import { workspaceFixture } from "../testing/workspace-fixture.ts";
import { createCheckProposals, parseProposeChecks, type ProposeChecksAsk } from "./check-proposals.ts";
import { deliveredNotices } from "./notices.ts";
import { ProjectError } from "./projects.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

type Proposed = ProposeChecksAsk["commands"][number];
const test: Proposed = { kind: "test", argv: ["pnpm", "test"], why: "The unit tests pass." };
const lint: Proposed = { kind: "lint", argv: ["pnpm", "exec", "oxlint", "src"], why: "Lint is clean." };

async function setUp() {
  const fixture = await workspaceFixture(opened, { setup: null });
  const proposals = createCheckProposals({ db: fixture.hdb.db, projects: fixture.projects });
  const propose = (commands: Proposed[]) => proposals.propose({ projectId: fixture.projectId, componentId: "app", runId: "run-1", botId: "worker", commands });
  const commands = () => fixture.projects.get(fixture.projectId)!.components[0]!.commands;
  return { ...fixture, proposals, propose, commands };
}

async function refusal(work: () => unknown): Promise<ProjectError> {
  const error = await Promise.resolve().then(work).then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ProjectError);
  return error as ProjectError;
}

describe("check proposals", () => {
  it("stores a pending proposal and runs nothing: the component's commands stay as they were", async () => {
    const { propose, proposals, commands } = await setUp();
    const proposal = propose([test, lint]);
    expect(proposal).toMatchObject({
      componentId: "app", runId: "run-1", botId: "worker", status: "pending", decidedAt: null,
      commands: [{ kind: "test", cmd: ["pnpm", "test"], cwdRel: "", why: "The unit tests pass." }, { kind: "lint", cmd: ["pnpm", "exec", "oxlint", "src"], cwdRel: "", why: "Lint is clean." }],
    });
    expect(proposals.pending().map((pending) => pending.id)).toEqual([proposal.id]);
    expect(commands()).toEqual([]);
  });

  it("refuses an empty list, a shell string, an unknown kind, a command listed twice, one the component has, and one already waiting", async () => {
    const { propose, projects, projectId } = await setUp();
    expect(parseProposeChecks({ project: "fixture", commands: [] })).toMatchObject({ ok: false, error: expect.stringContaining("at least one") });
    expect(parseProposeChecks({ project: "fixture", commands: [{ kind: "test", argv: "pnpm test && rm -rf /", why: "x" }] })).toMatchObject({ ok: false, error: expect.stringContaining("never one shell string") });
    expect(parseProposeChecks({ project: "fixture", commands: [{ kind: "deploy", argv: ["make", "deploy"], why: "x" }] })).toMatchObject({ ok: false });
    expect(parseProposeChecks({ project: "fixture", commands: [{ kind: "test", argv: [""], why: "x" }] })).toMatchObject({ ok: false });
    expect(parseProposeChecks({ project: "fixture", commands: [{ kind: "test", argv: ["pnpm", "test"] }] })).toMatchObject({ ok: false, error: expect.stringContaining("why") });
    expect(parseProposeChecks({ project: "fixture", commands: [test] })).toEqual({ ok: true, value: { project: "fixture", commands: [test] } });

    expect((await refusal(() => propose([]))).status).toBe(400);
    expect((await refusal(() => propose([test, test]))).message).toContain("test: pnpm test is listed twice");
    await projects.editComponent(projectId, "app", { commands: [{ kind: "test", cmd: ["pnpm", "test"], cwdRel: "" }] });
    expect((await refusal(() => propose([test]))).message).toContain("already one of the component's commands");
    propose([lint]);
    expect((await refusal(() => propose([lint]))).message).toContain("already proposed and waits for the owner");
  });

  it("approve adds the commands through the project store, keeping what the owner added meanwhile; dismiss closes; each happens once", async () => {
    const { propose, proposals, projects, projectId, commands } = await setUp();
    const approved = propose([test, lint]);
    await projects.editComponent(projectId, "app", { commands: [{ kind: "lint", cmd: ["pnpm", "exec", "oxlint", "src"], cwdRel: "" }] });
    expect(await proposals.approve(approved.id)).toMatchObject({ status: "approved", decidedAt: expect.any(Number) });
    // Approved, and not in use until a try passes on the default branch.
    expect(commands()).toEqual([{ kind: "lint", cmd: ["pnpm", "exec", "oxlint", "src"], cwdRel: "", gate: false, lastTry: null }, { kind: "test", cmd: ["pnpm", "test"], cwdRel: "", gate: false, lastTry: null }]);
    expect((await refusal(() => proposals.approve(approved.id))).status).toBe(409);

    const dismissed = propose([{ kind: "build", argv: ["pnpm", "build"], why: "It builds." }]);
    expect(proposals.dismiss(dismissed.id)).toMatchObject({ status: "dismissed" });
    expect(commands()).toHaveLength(2);
    expect((await refusal(() => proposals.dismiss(dismissed.id))).status).toBe(409);
    expect(proposals.pending()).toEqual([]);
    expect((await refusal(() => proposals.dismiss("01J00000000000000000000000"))).status).toBe(404);
  });

  it("the endpoint: a worker in a project workspace proposes for that component only, and the owner hears it in Needs you until it is decided", async () => {
    const fixture = await setUp();
    const timers = createTimerService(fixture.hdb, { alarm: { set: () => null, clear: () => {} } });
    const outbox = createOutbox(fixture.hdb, timers);
    outbox.handle("notify_owner", () => {});
    const workspace = await fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "slice", branch: "hattera/p-checks", sliceKey: "p-checks" });
    const run = fixture.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", botId: "worker",
      threadId: "t-1", sessionKey: "s-1", workspaceId: workspace.id, requester: { botId: "lead", threadId: "lead-thread" } });
    const loose = fixture.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", botId: "worker",
      threadId: "t-2", sessionKey: "s-2", requester: { botId: "lead", threadId: "lead-thread" } });
    const spine = { runs: fixture.runs, workspaces: fixture.workspaces, projects: fixture.projects, hdb: fixture.hdb, outbox };
    const handle = createDelegateInternal({ spine: () => spine } as never);
    const call = (body: unknown, delegatedRunId?: string) => handle("POST", PROPOSE_CHECKS_PATH, async () => body,
      { threadId: "t-1", depth: 1, openedThreads: 0, ...(delegatedRunId ? { delegatedRunId } : {}) }, { id: "worker", name: "Builder" } as BotRecord);

    const reply = await call({ project: "fixture", commands: [test] }, run.id);
    expect(reply).toMatchObject({ status: 201, body: { commands: 1 } });
    const proposalId = String(reply!.body.proposalId);
    expect(fixture.proposals.get(proposalId)).toMatchObject({ runId: run.id, botId: "worker", status: "pending" });
    const notices = () => deliveredNotices(fixture.hdb.db, 0).map((delivered) => delivered.notice);
    expect(notices()).toEqual([{ source: "workspaces", topic: "checks_proposed", workspaceId: null, proposalId,
      message: "Builder proposes check commands for fixture: pnpm test. Approve or dismiss them in Settings, Projects." }]);

    // A lead, another project or component, a run with no workspace, a duplicate: refused.
    expect(await call({ project: "fixture", commands: [lint] })).toMatchObject({ status: 403 });
    expect(await call({ project: "elsewhere", commands: [lint] }, run.id)).toMatchObject({ status: 403 });
    expect(await call({ project: fixture.projectId, component: "web", commands: [lint] }, run.id)).toMatchObject({ status: 403 });
    expect(await call({ project: "fixture", commands: [lint] }, loose.id)).toMatchObject({ status: 409 });
    expect(await call({ project: "fixture", commands: [test] }, run.id)).toMatchObject({ status: 409 });
    expect(await call({ project: "fixture", commands: [] }, run.id)).toMatchObject({ status: 400 });

    // Decided, it leaves Needs you.
    fixture.proposals.dismiss(proposalId);
    expect(notices()).toEqual([]);
  });

  it("the worker's brief asks for a proposal only when its run works in a component with no check commands", async () => {
    const { gitKind, workspaces, projects, projectId } = await setUp();
    const LINE = "This project has no check commands; if you ran a command that checks your work and it passed, propose it with propose_checks for the owner to approve.";
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "hattera/p-brief", sliceKey: "p-brief" });
    const spine = { workspaces, projects } as never;
    const request = { title: "T", brief: { goal: "g", doneCheck: "d" }, workspace: { workspaceId: workspace.id } };
    const brief = (workspaceId: string | null, canSubmit = true) => briefText(request, "RUN", canSubmit, "", lacksChecks(spine, workspaceId));
    expect(brief(workspace.id)).toContain(LINE);
    // No workspace, or an engine that cannot mount the tool: nothing to propose with.
    expect(brief(null)).not.toContain(LINE);
    expect(brief(workspace.id, false)).not.toContain(LINE);
    await projects.editComponent(projectId, "app", { commands: [{ kind: "test", cmd: ["pnpm", "test"], cwdRel: "" }] });
    expect(brief(workspace.id)).not.toContain(LINE);
  });
});
