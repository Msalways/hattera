// propose_checks: a delegated worker proposes check commands for the
// component it works in, the owner approves or dismisses them. A real
// hattera.db and a fixture repository in temporary folders; no engine and
// no server run, and nothing proposed is ever run.
import { afterEach, describe, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import { briefText } from "../routing/delegate.ts";
import { createDelegateInternal, lacksTestCommand, PROPOSE_CHECKS_PATH } from "../routing/delegate-internal.ts";
import { createOutbox } from "../routing/outbox.ts";
import { createTimerService } from "../routing/timers.ts";
import type { BotRecord } from "../store.ts";
import { setGates, workspaceFixture } from "../testing/workspace-fixture.ts";
import { createCheckProposals, distinctCommands, parseProposeChecks, type ProposeChecksAsk } from "./check-proposals.ts";
import { checkSetupFacts } from "../needs-you/check-setup.ts";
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
  const propose = (commands: Proposed[], runId = "run-1") => proposals.propose({ projectId: fixture.projectId, componentId: "app", runId, botId: "worker", commands });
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

  it("refuses an empty list, a shell string, an unknown kind, a command listed twice, one the component has, and one the same run already proposed", async () => {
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
    expect((await refusal(() => propose([lint]))).message).toContain("already proposed by this run and waits for the owner");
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

  it("keeps the same command from another run as a proposal of its own, and counts the distinct commands, the kind included", async () => {
    const { propose, proposals } = await setUp();
    const file: Proposed = { kind: "test", argv: ["pnpm", "test", "a.test.ts"], why: "One file." };
    propose([file]);
    propose([test, lint], "run-2");
    propose([test, { ...test, kind: "check" }], "run-3");
    expect(proposals.pending()).toHaveLength(3);
    expect(distinctCommands(proposals.pending())).toEqual([
      { kind: "test", cmd: test.argv, times: 2 }, { kind: "test", cmd: file.argv, times: 1 }, { kind: "lint", cmd: lint.argv, times: 1 }, { kind: "check", cmd: test.argv, times: 1 },
    ]);
  });

  it("saving a component's commands closes the waiting proposals they cover, approved or typed in, and keeps the others", async () => {
    const { propose, proposals, commands, projects, projectId } = await setUp();
    const first = propose([test]);
    const same = propose([test], "run-2");
    const more = propose([test, lint], "run-3");
    await proposals.approve(first.id);
    expect(proposals.get(first.id)?.status).toBe("approved");
    expect(proposals.get(same.id)).toMatchObject({ status: "covered", decidedAt: expect.any(Number) });
    expect(proposals.pending().map((proposal) => proposal.id)).toEqual([more.id]);
    expect(commands()).toEqual([{ kind: "test", cmd: ["pnpm", "test"], cwdRel: "", gate: false, lastTry: null }]);

    // The owner types the last one in: another time limit, the same command. As another kind it is another one.
    const save = (kind: "check" | "lint") => projects.editComponent(projectId, "app", { commands: [...commands(), { kind, cmd: lint.argv, cwdRel: "", timeoutMs: 60_000 }] });
    await save("check");
    expect(proposals.get(more.id)?.status).toBe("pending");
    await save("lint");
    expect(proposals.get(more.id)?.status).toBe("covered");
    expect((await refusal(() => proposals.dismiss(more.id))).message).toContain("already covered");
  });

  it("the endpoint: a worker in a project workspace proposes for that component only, and the owner sees it on the component's setup item until it is decided", async () => {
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
    const setup = () => checkSetupFacts(spine as never, () => null).map(({ project, proposed }) => ({ project, proposed }));
    expect(setup()).toEqual([{ project: "fixture", proposed: [{ kind: "test", command: "pnpm test", times: 1 }] }]);
    // The proposal's own notice is delivered, which has the item read again, and not listed.
    expect(fixture.hdb.db.prepare("SELECT count(*) AS n FROM outbox WHERE key = ? AND delivered_at IS NOT NULL").get(`workspaces:checks_proposed:${proposalId}`)).toEqual({ n: 1 });
    expect(deliveredNotices(fixture.hdb.db, 0)).toEqual([]);

    // A lead, another project or component, a run with no workspace, a duplicate: refused.
    expect(await call({ project: "fixture", commands: [lint] })).toMatchObject({ status: 403 });
    expect(await call({ project: "elsewhere", commands: [lint] }, run.id)).toMatchObject({ status: 403 });
    expect(await call({ project: fixture.projectId, component: "web", commands: [lint] }, run.id)).toMatchObject({ status: 403 });
    expect(await call({ project: "fixture", commands: [lint] }, loose.id)).toMatchObject({ status: 409 });
    expect(await call({ project: "fixture", commands: [test] }, run.id)).toMatchObject({ status: 409 });
    expect(await call({ project: "fixture", commands: [] }, run.id)).toMatchObject({ status: 400 });

    // Dismissed, its command goes; the component still has no test command.
    fixture.proposals.dismiss(proposalId);
    expect(setup()).toEqual([{ project: "fixture", proposed: [] }]);
  });

  it("the worker's brief asks for a proposal when its run works in a component with no test command saved: none at all, or lint only; not once one is saved, tried or not", async () => {
    const { gitKind, workspaces, projects, projectId } = await setUp();
    const LINE = "This project has no test command. If you ran a command of the project's own that should run for any change, such as its tests, and it passed, propose it with propose_checks for the owner to approve; where running all of it takes long, use the argument {changed} in place of the files. Do not propose a command that names this task's files.";
    const workspace = await gitKind.create({ projectId, componentId: "app", purpose: "slice", branch: "hattera/p-brief", sliceKey: "p-brief" });
    const spine = { workspaces, projects } as never;
    const request = { title: "T", brief: { goal: "g", doneCheck: "d" }, workspace: { workspaceId: workspace.id } };
    const brief = (workspaceId: string | null, canSubmit = true) => briefText(request, "RUN", canSubmit, "", lacksTestCommand(spine, workspaceId));
    expect(brief(workspace.id)).toContain(LINE);
    // No workspace, or an engine that cannot mount the tool: nothing to propose with.
    expect(brief(null)).not.toContain(LINE);
    expect(brief(workspace.id, false)).not.toContain(LINE);
    const lint = { kind: "lint" as const, cmd: ["pnpm", "lint"], cwdRel: "" };
    const tests = { kind: "test" as const, cmd: ["pnpm", "test"], cwdRel: "" };
    await setGates(projects, projectId, "app", [lint]);
    expect(brief(workspace.id)).toContain(LINE);
    // Saved but not tried, then a try that failed: the owner's step.
    const saved = await projects.editComponent(projectId, "app", { commands: [lint, tests] });
    expect(brief(workspace.id)).not.toContain(LINE);
    projects.recordTries(projectId, "app", saved.components[0]!, [{ command: tests, tried: { outcome: "failed", at: 1, sha: null, exitCode: 1 } }]);
    expect(brief(workspace.id)).not.toContain(LINE);
  });
});
