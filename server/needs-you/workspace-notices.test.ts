// P2-21: owner notices about workspaces reach Needs you through the outbox.
// A notice written with its change and delivered once is one item, the
// owner's alone, linked to workspace cleanup in Settings; it is listed for a
// week and its read state sticks. A real hattera.db in a temporary folder;
// no server is started.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { needsYouItemSchema } from "../../shared/api/needs-you.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import type { RequestAuth } from "../request-auth.ts";
import { needsYouFor } from "../routes/needs-you.ts";
import { createOutbox } from "../routing/outbox.ts";
import { createTimerService } from "../routing/timers.ts";
import { deliveredNotices, outboxNotices } from "../workspaces/notices.ts";
import { createServerNeedsYou } from "./server.ts";
import { WORKSPACE_NOTICE_DAYS } from "./workspace-notices.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

let clock = Date.UTC(2026, 11, 17, 9);
const now = () => clock;

function setUp() {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-workspace-notices-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const timers = createTimerService(hdb, { now, alarm: { set: () => null, clear: () => {} } });
  const outbox = createOutbox(hdb, timers, { now });
  const needsYou = createServerNeedsYou({
    store: { bot: () => undefined, botByThread: () => undefined, groupByThread: () => undefined, group: () => undefined, onChange: () => undefined },
    file: join(mkdtempSync(join(tmpdir(), "omb-workspace-notices-read-")), "needs-you.json"),
    openCardsAtStart: () => [], routineRuns: () => [], routineReportsTo: () => undefined, waitingOwner: () => [],
    setupFacts: () => null, onSetupFactsChanged: () => undefined, broadcast: () => undefined, intervalMs: 0,
    workspaceNotices: (since) => deliveredNotices(hdb.db, since), now,
  });
  outbox.handle("notify_owner", () => needsYou.workspaceNoticesChanged());
  return { hdb, outbox, needsYou, notify: outboxNotices(outbox) };
}

describe("workspace notices in Needs you (P2-21)", () => {
  it("a delivered notice is one owner item linking to workspace cleanup, and a teammate never sees it", () => {
    const { outbox, needsYou, notify } = setUp();
    notify("missing:ws-1", { topic: "missing", workspaceId: "ws-1", message: "The own folder of v2/x (p/app) is missing on disk; it is marked failed." });
    // The same key again is the same notice.
    notify("missing:ws-1", { topic: "missing", workspaceId: "ws-1", message: "again" });
    expect(needsYou.list()).toEqual([]);
    expect(outbox.deliverAll()).toBe(1);
    const [item] = needsYou.list();
    expect(item).toMatchObject({
      kind: "workspace_notice", where: null, blocking: false, mode: "code", read: "new", link: "/?settings=routing#routing-workspaces",
      workspace: { topic: "missing", workspaceId: "ws-1", message: "The own folder of v2/x (p/app) is missing on disk; it is marked failed." },
    });
    expect(item!.botId).toBeUndefined();
    expect(needsYouItemSchema.safeParse(item).success).toBe(true);
    const anyone: VisibleSet = { bot: () => true, thread: () => true, group: () => true } as unknown as VisibleSet;
    expect(needsYouFor({ kind: "session", scopes: ["client"] } as unknown as RequestAuth, needsYou.list(), anyone)).toEqual([]);
    needsYou.dispose();
  });

  it("does not list the notices about check commands: the component's setup item stands for them", () => {
    const { outbox, needsYou, notify } = setUp();
    notify("no_checks:p:app", { topic: "no_checks", workspaceId: null, message: "fixture has no check commands, so Hattera merged without checking. Add them in Settings, Projects." });
    notify("checks_proposed:01J", { topic: "checks_proposed", workspaceId: null, proposalId: "01J", message: "Builder proposes check commands for fixture: pnpm test." });
    notify("janitor:2026-12-17", { topic: "janitor", workspaceId: null, message: "2 own folders can be removed." });
    expect(outbox.deliverAll()).toBe(3);
    expect(needsYou.list().map((item) => ("workspace" in item ? item.workspace?.topic : item.kind))).toEqual(["janitor"]);
    needsYou.dispose();
  });

  it("links a notice about models to Model routing, in every mode", () => {
    const { outbox, needsYou, notify } = setUp();
    notify("own-choice:one:big", { topic: "models", workspaceId: null, message: "One was left to pick the model itself, and it picked Big." });
    outbox.deliverAll();
    const [item] = needsYou.list();
    expect(item).toMatchObject({ link: "/?settings=routing", mode: "both", blocking: false, workspace: { topic: "models" } });
    expect(needsYouItemSchema.safeParse(item).success).toBe(true);
    needsYou.dispose();
  });

  it("links a review_waiting notice an earlier version delivered to Model routing (slice 3a)", () => {
    const { outbox, needsYou, notify } = setUp();
    notify("review_waiting:no_model:verifier", { topic: "review_waiting", workspaceId: null, message: "Delegated work is waiting for review: no model in the pool can serve the verifier role now." });
    outbox.deliverAll();
    const [item] = needsYou.list();
    expect(item).toMatchObject({ kind: "workspace_notice", link: "/?settings=routing", workspace: { topic: "review_waiting" } });
    expect(needsYouItemSchema.safeParse(item).success).toBe(true);
    needsYou.dispose();
  });

  it("leaves the list once seen, and after a week unseen", () => {
    const { outbox, needsYou, notify } = setUp();
    notify("janitor:2026-12-16", { topic: "janitor", workspaceId: null, message: "3 own folders can be removed." });
    notify("janitor:2026-12-17", { topic: "janitor", workspaceId: null, message: "2 own folders can be removed." });
    outbox.deliverAll();
    const seen = needsYou.list().find((listed) => "workspace" in listed && listed.workspace.message.startsWith("3"));
    needsYou.setRead([seen!.id], "seen");
    expect(needsYou.list().map((listed) => ("workspace" in listed ? listed.workspace.message : null))).toEqual(["2 own folders can be removed."]);
    clock += (WORKSPACE_NOTICE_DAYS + 1) * 24 * 60 * 60 * 1000;
    notify("janitor:2026-12-25", { topic: "janitor", workspaceId: null, message: "1 own folder can be removed." });
    outbox.deliverAll();
    expect(needsYou.list().map((listed) => ("workspace" in listed ? listed.workspace.message : null))).toEqual(["1 own folder can be removed."]);
    needsYou.dispose();
  });
});
