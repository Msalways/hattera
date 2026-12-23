// One Needs you item per component that has no check command and had work
// done in it, derived from a real hattera.db in a temporary folder; no
// engine and no server run.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { needsYouItemSchema } from "../../shared/api/needs-you.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { Hdb } from "../hdb/open.ts";
import type { RequestAuth } from "../request-auth.ts";
import { needsYouFor } from "../routes/needs-you.ts";
import { createOutbox } from "../routing/outbox.ts";
import { createTimerService } from "../routing/timers.ts";
import { workspaceFixture } from "../testing/workspace-fixture.ts";
import { createCheckProposals } from "../workspaces/check-proposals.ts";
import { noChecksKey } from "../workspaces/integrate.ts";
import { deliveredNotices, outboxNotices } from "../workspaces/notices.ts";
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
  return { ...fixture, needsYou, proposals, propose, merged };
}

describe("a component with no check command in Needs you", () => {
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
      id: `checks:${projectId}:app`, kind: "checks_setup", where: null, blocking: true, mode: "code", read: "new",
      link: `/?settings=routing#routing-project-${projectId}`,
      checks: { project: "fixture", proposed: [{ command: "pnpm test", times: 2 }, { command: "pnpm test a.test.ts", times: 1 }] },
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

  it("stays once seen and once every proposal is dismissed, and leaves when the component has a check command", async () => {
    const { needsYou, proposals, propose, projects, projectId } = await setUp();
    const ids = [propose(["pnpm", "test"]).id, propose(["npm", "test"]).id];
    needsYou.setRead([needsYou.list()[0]!.id], "seen");
    proposals.dismissAll(projectId, "app", ids);
    needsYou.checkSetupChanged();
    expect(needsYou.list()).toMatchObject([{ kind: "checks_setup", read: "seen", checks: { proposed: [] } }]);
    await projects.editComponent(projectId, "app", { commands: [{ kind: "test", cmd: ["pnpm", "test"], cwdRel: "" }] });
    needsYou.checkSetupChanged();
    expect(needsYou.list()).toEqual([]);
    needsYou.dispose();
  });
});
