// Reviewer lookup plan 4.3: reviews that wait on the owner are one blocking
// Needs you item per reason, derived from the waiting chains, the owner's
// alone. Through the server's Needs you over plain facts; the spine's
// derivation is covered in routing/review-chain.test.ts.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { needsYouItemSchema } from "../../shared/api/needs-you.ts";
import { UNCHECKED_ASSURANCE, type RolePolicy } from "../../shared/routing.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { needsYouFor } from "../routes/needs-you.ts";
import type { ReviewWaitingFacts, WaitingChainFacts } from "./review-waiting.ts";
import { createServerNeedsYou } from "./server.ts";

const role = (roleId: string, overrides: Partial<RolePolicy> = {}): RolePolicy => ({
  roleId, defaultTier: "standard", writerClass: "reader", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: UNCHECKED_ASSURANCE,
  allowedTiers: ["standard"], highRiskTiers: [], diversity: [], required: {}, bots: [], botsSource: "none", source: "seed", updatedAt: 1, ...overrides,
});

function setUp(chains: () => WaitingChainFacts[]) {
  const verifier = role("verifier");
  const facts = (): ReviewWaitingFacts[] => [{
    reason: "no_reviewer", chains: chains(), ahead: [], role: verifier, roles: [verifier, role("general", { writerClass: "none" })], tiers: ["economy", "standard"],
    bots: ["lead", "qa-bot", "builder-bot"], refusal: () => () => null, delegations: (lead, botId) => (lead === "lead" && botId === "qa-bot" ? 4 : 0),
  }];
  return createServerNeedsYou({
    store: { bot: () => undefined, botByThread: () => undefined, groupByThread: () => undefined, group: () => undefined, onChange: () => undefined },
    file: join(mkdtempSync(join(tmpdir(), "omb-review-waiting-read-")), "needs-you.json"),
    openCardsAtStart: () => [], routineRuns: () => [], routineReportsTo: () => undefined, waitingOwner: () => [],
    setupFacts: () => null, onSetupFactsChanged: () => undefined, broadcast: () => undefined, intervalMs: 0, reviewWaiting: facts,
  });
}

describe("reviews waiting on the owner in Needs you (reviewer lookup 4.3)", () => {
  it("is one blocking item while chains wait, owner-only, and leaves when none does", () => {
    let waiting: WaitingChainFacts[] = [
      { chainId: "c1", createdAt: 10, requesterBotId: "lead", held: 1, heldWorkBots: ["builder-bot"], work: { runId: "c1", title: "One" } },
      { chainId: "c2", createdAt: 20, requesterBotId: "lead", held: 3, heldWorkBots: ["other-bot"], work: { runId: "c2", title: null } },
    ];
    const needsYou = setUp(() => waiting);
    const [item] = needsYou.list();
    expect(item).toMatchObject({ id: "reviews:no_reviewer", kind: "review_waiting", blocking: true, where: null, createdAt: 10, read: "new",
      review: { reason: "no_reviewer", roleId: "verifier", tier: "standard", held: 4, chains: 2 } });
    expect(item!.botId).toBeUndefined();
    expect(needsYouItemSchema.safeParse(item).success).toBe(true);
    if (item?.kind !== "review_waiting") throw new Error("not a review item");
    expect(item.review.bots.map((bot) => [bot.botId, bot.delegations, bot.didHeldWork])).toEqual([["qa-bot", 4, false], ["builder-bot", 0, true]]);
    // Put aside or seen, a blocking item stays listed.
    needsYou.setRead([item.id], "seen");
    expect(needsYou.list()).toHaveLength(1);
    const anyone: VisibleSet = { bot: () => true, thread: () => true, group: () => true } as unknown as VisibleSet;
    expect(needsYouFor({ kind: "session", scopes: ["client"] } as unknown as RequestAuth, needsYou.list(), anyone)).toEqual([]);
    const held = waiting;
    waiting = [];
    needsYou.reviewsChanged();
    expect(needsYou.list()).toEqual([]);
    // It closes and opens with each live run that would wait: what the owner
    // said about it stays.
    waiting = held;
    needsYou.reviewsChanged();
    expect(needsYou.list()).toMatchObject([{ id: "reviews:no_reviewer", read: "seen" }]);
    needsYou.dispose();
  });
});
