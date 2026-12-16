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
import { memoryNotice } from "./memory-notice.ts";
import { createServerNeedsYou } from "./server.ts";

const DAY = Date.UTC(2026, 11, 15, 12);

function needsYouWith(count: () => number | null) {
  return createServerNeedsYou({
    store: { bot: () => undefined, group: () => undefined, botByThread: () => undefined, groupByThread: () => undefined, onChange: () => undefined },
    file: join(mkdtempSync(join(tmpdir(), "omb-memory-notice-")), "needs-you.json"),
    openCardsAtStart: () => [], routineRuns: () => [], routineReportsTo: () => undefined, waitingOwner: () => [],
    setupFacts: () => null, onSetupFactsChanged: () => undefined, broadcast: () => undefined,
    memoryReviewCount: count, intervalMs: 0,
  });
}

describe("the memory review notice (K-15)", () => {
  it("is one item a day while something waits, linking to the review in Settings", () => {
    expect(NEEDS_YOU_KINDS).toContain("memory_review");
    expect(memoryNotice(0, DAY)).toEqual([]);
    const [item] = memoryNotice(3, DAY);
    expect(item).toMatchObject({ kind: "memory_review", memory: { count: 3 }, where: null, blocking: false, link: "/?settings=general#knowledge-review" });
    expect(item!.id).toMatch(/^memory:memory_review:\d{4}-\d{2}-\d{2}$/);
    expect(item!.text).toBeUndefined();
    expect(memoryNotice(5, DAY)[0]!.id).toBe(item!.id);
    expect(memoryNotice(5, DAY + 24 * 60 * 60 * 1000)[0]!.id).not.toBe(item!.id);
    expect(needsYouItemSchema.safeParse({ ...item, read: "new" }).success).toBe(true);
  });

  it("is listed for the owner, never for a teammate, keeps its read state through the day, and leaves when nothing waits", () => {
    let count: number | null = 2;
    const needsYou = needsYouWith(() => count);
    const [item] = needsYou.list();
    expect(item).toMatchObject({ kind: "memory_review", memory: { count: 2 }, read: "new" });
    const nobody: VisibleSet = { bot: () => true, thread: () => true, group: () => true } as unknown as VisibleSet;
    expect(needsYouFor({ kind: "session", scopes: ["client"] } as unknown as RequestAuth, needsYou.list(), nobody)).toEqual([]);

    needsYou.setRead([item!.id], "seen");
    count = 4;
    needsYou.memoryChanged();
    expect(needsYou.list()).toMatchObject([{ id: item!.id, memory: { count: 4 }, read: "seen" }]);

    count = 0;
    needsYou.memoryChanged();
    expect(needsYou.list()).toEqual([]);
    count = null;
    needsYou.memoryChanged();
    expect(needsYou.list()).toEqual([]);
    needsYou.dispose();
  });
});
