// One Needs you item per component that has no test command in use and had
// work done in it, derived from a real hattera.db and a fixture repository in
// temporary folders; no engine and no server run.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { needsYouItemSchema } from "../../shared/api/needs-you.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { Hdb } from "../hdb/open.ts";
import type { RequestAuth } from "../request-auth.ts";
import { needsYouFor } from "../routes/needs-you.ts";
import { createOutbox } from "../routing/outbox.ts";
import { createTimerService } from "../routing/timers.ts";
import type { ProjectCommand } from "../../shared/projects.ts";
import { mainGit, setGates, temp, workspaceFixture } from "../testing/workspace-fixture.ts";
import { createBlobStore } from "../workspaces/blobs.ts";
import { createCheckProposals } from "../workspaces/check-proposals.ts";
import { createChecks, directLaunch } from "../workspaces/checks.ts";
import { noChecksKey } from "../workspaces/integrate.ts";
import { deliveredNotices, outboxNotices } from "../workspaces/notices.ts";
import { createCommandTries } from "../workspaces/try-commands.ts";
import { checkSetupFacts } from "./check-setup.ts";
import { createServerNeedsYou } from "./server.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

async function setUp() {
  const fixture = await workspaceFixture(opened, { setup: null });
  const { hdb, projects, projectId } = fixture;
  const outbox = createOutbox(hdb, createTimerService(hdb, { alarm: { set: () => null, clear: () => {} } }));
  const needsYou = createServerNeedsYou({
    store: { bot: () => undefined, botByThread: () => undefined, groupByThread: () => undefined, group: () => undefined, onChange: () => undefined },
    file: join(mkdtempSync(join(tmpdir(), "omb-check-setup-read-")), "needs-you.json"),
    openCardsAtStart: () => [], routineRuns: () => [], routineReportsTo: () => undefined, waitingOwner: () => [],
    setupFacts: () => null, onSetupFactsChanged: () => undefined, broadcast: () => undefined, intervalMs: 0,
    workspaceNotices: (since) => deliveredNotices(hdb.db, since), checkSetup: () => checkSetupFacts({ hdb, projects }),
  });
  outbox.handle("notify_owner", () => needsYou.workspaceNoticesChanged());
  const proposals = createCheckProposals({ db: hdb.db, projects });
  const notify = outboxNotices(outbox);
  let run = 0;
  /** As the propose_checks endpoint does: the proposal and its notice. */
  const propose = (argv: string[]) => {
    const proposal = proposals.propose({ projectId, componentId: "app", runId: `run-${run += 1}`, botId: "worker", commands: [{ kind: "test", argv, why: "Tests pass." }] });
    notify(`checks_proposed:${proposal.id}`, { topic: "checks_proposed", workspaceId: null, proposalId: proposal.id, message: "Builder proposes check commands for fixture." });
    outbox.deliverAll();
    return proposal;
  };
  const merged = () => {
    notify(noChecksKey(projectId, "app"), { topic: "no_checks", workspaceId: null, message: "fixture has no check commands, so Hattera merged without checking." });
    outbox.deliverAll();
  };
  /** A delegated run in a work copy of the component, taken to its end. */
  const work = async (purpose: "slice" | "review", key: string) => {
    const workspace = purpose === "slice" ? await fixture.gitKind.create({ projectId, componentId: "app", purpose, branch: `hattera/${key}`, sliceKey: key })
      : await fixture.gitKind.createReview({ projectId, componentId: "app", sha: mainGit(fixture.repo, "rev-parse", "main").trim() });
    const created = fixture.runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", botId: "worker",
      threadId: `t-${key}`, sessionKey: `s-${key}`, workspaceId: workspace.id, requester: { botId: "lead", threadId: "lead-thread" } });
    return { start: () => fixture.runs.transition(created.id, "running"), end: () => fixture.runs.transition(created.id, "succeeded") };
  };
  return { ...fixture, needsYou, proposals, propose, merged, work };
}

const command = (kind: ProjectCommand["kind"], ...cmd: string[]): ProjectCommand => ({ kind, cmd, cwdRel: "" });

describe("a component with no test command in use, in Needs you", () => {
  it("raises nothing for a component nobody worked in", async () => {
    const { needsYou } = await setUp();
    expect(needsYou.list()).toEqual([]);
    needsYou.dispose();
  });

  it("is one item for every proposal and unchecked merge, with the distinct commands, the owner's alone", async () => {
    const { needsYou, propose, merged, projectId } = await setUp();
    propose(["pnpm", "test", "a.test.ts"]);
    propose(["pnpm", "test"]);
    merged();
    propose(["pnpm", "test"]);
    const listed = needsYou.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: `checks:${projectId}:app:none`, kind: "checks_setup", where: null, blocking: true, mode: "code", read: "new",
      link: `/?settings=routing#routing-project-${projectId}`,
      checks: { project: "fixture", why: "none", proposed: [{ kind: "test", command: "pnpm test", times: 2 }, { kind: "test", command: "pnpm test a.test.ts", times: 1 }] },
    });
    expect(needsYouItemSchema.safeParse(listed[0]).success).toBe(true);
    const anyone: VisibleSet = { bot: () => true, thread: () => true, group: () => true } as unknown as VisibleSet;
    expect(needsYouFor({ kind: "session", scopes: ["client"] } as unknown as RequestAuth, listed, anyone)).toEqual([]);
    needsYou.dispose();
  });

  it("is there for an unchecked merge with no proposal", async () => {
    const { needsYou, merged } = await setUp();
    merged();
    expect(needsYou.list()).toMatchObject([{ kind: "checks_setup", checks: { project: "fixture", proposed: [] } }]);
    needsYou.dispose();
  });

  it("stays once seen and once every proposal is dismissed, and leaves when a test command is in use", async () => {
    const { needsYou, proposals, propose, projects, projectId } = await setUp();
    const ids = [propose(["pnpm", "test"]).id, propose(["npm", "test"]).id];
    needsYou.setRead([needsYou.list()[0]!.id], "seen");
    proposals.dismissAll(projectId, "app", ids);
    needsYou.checkSetupChanged();
    expect(needsYou.list()).toMatchObject([{ kind: "checks_setup", read: "seen", checks: { proposed: [] } }]);
    await setGates(projects, projectId, "app", [command("test", "pnpm", "test")]);
    needsYou.checkSetupChanged();
    expect(needsYou.list()).toEqual([]);
    needsYou.dispose();
  });

  it("is there for a run that wrote in a work copy, though it proposed nothing and was never merged; not for one that never ran, nor a review", async () => {
    const { needsYou, work } = await setUp();
    const review = await work("review", "review");
    review.start();
    review.end();
    const builder = await work("slice", "builder");
    needsYou.checkSetupChanged();
    expect(needsYou.list()).toEqual([]);
    builder.start();
    builder.end();
    needsYou.checkSetupChanged();
    expect(needsYou.list()).toMatchObject([{ kind: "checks_setup", checks: { why: "none", proposed: [] } }]);
    needsYou.dispose();
  });

  it("stays when only a lint proposal is approved, even once lint is in use", async () => {
    const { needsYou, proposals, projects, projectId } = await setUp();
    const lint = proposals.propose({ projectId, componentId: "app", runId: "run-1", botId: "worker", commands: [{ kind: "lint", argv: ["pnpm", "lint"], why: "Clean." }] });
    await proposals.approve(lint.id);
    needsYou.checkSetupChanged();
    expect(needsYou.list()).toMatchObject([{ checks: { why: "none" } }]);
    await setGates(projects, projectId, "app", [command("lint", "pnpm", "lint")]);
    needsYou.checkSetupChanged();
    expect(needsYou.list()).toMatchObject([{ checks: { why: "none" } }]);
    needsYou.dispose();
  });

  it("follows Try it: saved but not tried, in use, and back when a later try fails, as a new item though the owner put the first aside", async () => {
    const { needsYou, proposals, propose, projects, projectId, workspaces, gitKind, hdb, repo } = await setUp();
    const checks = createChecks({ db: hdb.db, workspaces, projects, blobs: createBlobStore(hdb, join(temp("omb-blobs-"), "blobs")), pathOf: (id) => gitKind.pathOf(id),
      env: () => ({ PATH: [dirname(process.execPath), process.env.PATH].join(delimiter) }), launch: directLaunch });
    const tries = createCommandTries({ projects, workspaces, gitKind, checks, recorded: () => needsYou.checkSetupChanged() });
    const tryIt = async () => {
      tries.start(projectId, "app");
      await expect.poll(() => tries.latest(projectId, "app")?.state, { timeout: 20_000 }).toBe("finished");
    };
    // Its tests pass while the default branch has README.md.
    const proposal = propose([process.execPath, "-e", "require('fs').accessSync('README.md')"]);
    await proposals.approve(proposal.id);
    needsYou.checkSetupChanged();
    const [untried] = needsYou.list();
    expect(untried).toMatchObject({ kind: "checks_setup", checks: { why: "not_tried", proposed: [] } });
    needsYou.setRead([untried!.id], "later");
    await tryIt();
    expect(needsYou.list()).toEqual([]);

    mainGit(repo, "rm", "-q", "README.md");
    mainGit(repo, "commit", "-q", "-m", "tests go red");
    await tryIt();
    const [red] = needsYou.list();
    expect(red).toMatchObject({ kind: "checks_setup", read: "new", checks: { why: "try_failed" } });
    expect(needsYouItemSchema.safeParse(red).success).toBe(true);
    needsYou.dispose();
  });
});
