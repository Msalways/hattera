// K-15: the daily "n memory items to review" notice in Needs you. Each day's
// notice is its own item, it carries a count and no words, it is the
// owner's alone, and it leaves when nothing waits. No server is started.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { NEEDS_YOU_KINDS, needsYouItemSchema } from "../../shared/api/needs-you.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { needsYouFor } from "../routes/needs-you.ts";
import type { ReviewCounts } from "../knowledge/review.ts";
import { memoryNotice } from "./memory-notice.ts";
import { createServerNeedsYou } from "./server.ts";

const DAY = Date.UTC(2026, 11, 15, 12);

function needsYouWith(count: () => ReviewCounts | null) {
  return createServerNeedsYou({
    store: { bot: () => undefined, group: () => undefined, botByThread: () => undefined, groupByThread: () => undefined, onChange: () => undefined },
    file: join(mkdtempSync(join(tmpdir(), "omb-memory-notice-")), "needs-you.json"),
    openCardsAtStart: () => [], routineRuns: () => [], routineReportsTo: () => undefined, waitingOwner: () => [],
    setupFacts: () => null, onSetupFactsChanged: () => undefined, broadcast: () => undefined,
    memoryReviewCount: count, intervalMs: 0,
  });
}

describe("the memory review notice (K-15)", () => {
  it("is one item a day while facts in use wait to be reviewed, linking to the review in Settings", () => {
    expect(NEEDS_YOU_KINDS).toContain("memory_review");
    expect(memoryNotice({ waiting: 0, unreviewed: 0 }, DAY)).toEqual([]);
    const [item] = memoryNotice({ waiting: 0, unreviewed: 3 }, DAY);
    expect(item).toMatchObject({ kind: "memory_review", memory: { count: 3, waiting: 0 }, where: null, blocking: false, link: "/?settings=general#knowledge-review" });
    expect(item!.id).toMatch(/^memory:memory_review:\d{4}-\d{2}-\d{2}$/);
    expect(item!.text).toBeUndefined();
    expect(memoryNotice({ waiting: 0, unreviewed: 5 }, DAY)[0]!.id).toBe(item!.id);
    expect(memoryNotice({ waiting: 0, unreviewed: 5 }, DAY + 24 * 60 * 60 * 1000)[0]!.id).not.toBe(item!.id);
    expect(needsYouItemSchema.safeParse({ ...item, read: "new" }).success).toBe(true);
  });

  it("waits on the owner while a sensitive fact, a merge or a conflict waits: listed when seen, counted by what waits", () => {
    const [item] = memoryNotice({ waiting: 2, unreviewed: 3 }, DAY);
    expect(item).toMatchObject({ kind: "memory_review", memory: { count: 5, waiting: 2 }, blocking: true, link: "/?settings=general#knowledge-review" });
    // one item across days: a seen ask stays listed until it is answered
    expect(memoryNotice({ waiting: 1, unreviewed: 0 }, DAY + 24 * 60 * 60 * 1000)[0]!.id).toBe(item!.id);
    expect(needsYouItemSchema.safeParse({ ...item, read: "seen" }).success).toBe(true);
  });

  it("is listed for the owner, never for a teammate, keeps its read state through the day, and leaves when nothing waits", () => {
    let count: ReviewCounts | null = { waiting: 0, unreviewed: 2 };
    const needsYou = needsYouWith(() => count);
    const [item] = needsYou.list();
    expect(item).toMatchObject({ kind: "memory_review", memory: { count: 2 }, read: "new" });
    const nobody: VisibleSet = { bot: () => true, thread: () => true, group: () => true } as unknown as VisibleSet;
    expect(needsYouFor({ kind: "session", scopes: ["client"] } as unknown as RequestAuth, needsYou.list(), nobody)).toEqual([]);

    needsYou.setRead([item!.id], "seen");
    count = { waiting: 0, unreviewed: 4 };
    needsYou.memoryChanged();
    expect(needsYou.list()).toMatchObject([{ id: item!.id, memory: { count: 4 }, read: "seen" }]);

    count = { waiting: 0, unreviewed: 0 };
    needsYou.memoryChanged();
    expect(needsYou.list()).toEqual([]);
    count = null;
    needsYou.memoryChanged();
    expect(needsYou.list()).toEqual([]);
    needsYou.dispose();
  });
});
