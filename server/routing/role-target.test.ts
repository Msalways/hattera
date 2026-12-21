// P1-15: delegating to a role. Which bound bot takes the run: one the lead
// may reach, with the most free capacity, then the fewest runs today. Pure;
// the end-to-end acceptance is in delegate.e2e.test.ts.
import { describe, expect, it } from "vitest";

import type { RolePolicy } from "../../shared/routing.ts";
import { pickRoleBot, runsTodayOf, usableRoleBots } from "./role-target.ts";
import type { Run } from "./runs.ts";
import { DOING_ASSURANCE } from "./assurance.ts";

const role = (bots: string[]): RolePolicy => ({
  roleId: "builder", defaultTier: "standard", writerClass: "writer", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE, allowedTiers: ["standard"], highRiskTiers: [], diversity: [], required: {}, bots,
  botsSource: bots.length ? "owner" : "none", source: "seed", updatedAt: 1,
});

function pick(bots: string[], free: Record<string, number>, options: { today?: Record<string, number>; refused?: Record<string, string>; lead?: string } = {}) {
  return pickRoleBot({
    role: role(bots),
    leadBotId: options.lead ?? "lead",
    access: (botId) => options.refused?.[botId] ?? null,
    free: (botId) => free[botId] ?? 0,
    runsToday: (botId) => options.today?.[botId] ?? 0,
  });
}

describe("picking a bot for a role (P1-15)", () => {
  it("two bots bound to the role, one at capacity: the other takes the run", () => {
    expect(pick(["a", "b"], { a: 0, b: 1 })).toEqual({ ok: true, value: { botId: "b", queued: false } });
  });

  it("the most free capacity first, then the fewest runs today, then the bot id", () => {
    expect(pick(["a", "b", "c"], { a: 1, b: 2, c: 2 }, { today: { b: 5, c: 1 } })).toEqual({ ok: true, value: { botId: "c", queued: false } });
    expect(pick(["b", "a"], { a: 1, b: 1 })).toEqual({ ok: true, value: { botId: "a", queued: false } });
  });

  it("every bot at capacity: the shortest line, and the run is queued", () => {
    expect(pick(["a", "b"], { a: -2, b: 0 })).toEqual({ ok: true, value: { botId: "b", queued: true } });
  });

  it("a role with no bound bot is refused with what to do and the role id", () => {
    const refused = pick([], {});
    expect(refused).toMatchObject({ ok: false });
    expect(!refused.ok && refused.error).toBe("Assign a bot to this role first: no bot serves the role builder. The owner binds bots to roles in Settings; or name a teammate with bot_id.");
  });

  it("never picks the lead itself, nor a bot it may not reach, and says why when none is left", () => {
    expect(pick(["lead", "a"], { lead: 5, a: 1 })).toEqual({ ok: true, value: { botId: "a", queued: false } });
    const refused = pick(["lead", "a"], { a: 1 }, { refused: { a: "another section" } });
    expect(refused).toEqual({ ok: false, error: "No bot that serves the role builder can take this run from you: a (another section). Name a teammate with bot_id, or ask the owner to bind one you can reach." });
  });
});

describe("usable bots of a role: the one rule for every pick (reviewer lookup 4.1)", () => {
  it("keeps bound bots the requester may reach, never the requester, and says why each other one is not usable", () => {
    const refused = { gone: "that bot belongs to a different section or is unavailable", hidden: "that bot belongs to a different section or is unavailable", far: "that bot is not on this bot's allowed peers" };
    expect(usableRoleBots({ bots: ["lead", "a", "gone", "b", "hidden", "far", "a"] }, "lead", (botId) => refused[botId as keyof typeof refused] ?? null)).toEqual({
      usable: ["a", "b"],
      refused: [{ botId: "gone", why: refused.gone }, { botId: "hidden", why: refused.hidden }, { botId: "far", why: refused.far }],
    });
  });

  it("S16: a role-only delegation to an unbound role is refused as today, now through usableRoleBots; one whose bots are all unusable says why", () => {
    expect(pick([], {})).toMatchObject({ ok: false, error: expect.stringContaining("Assign a bot to this role first") });
    expect(pick(["lead"], {})).toMatchObject({ ok: false, error: expect.stringContaining("Assign a bot to this role first") });
    expect(pick(["gone"], { gone: 3 }, { refused: { gone: "unavailable" } })).toEqual({ ok: false,
      error: "No bot that serves the role builder can take this run from you: gone (unavailable). Name a teammate with bot_id, or ask the owner to bind one you can reach." });
  });
});

describe("runs today (P1-15)", () => {
  it("counts a bot's delegated runs created since local midnight", () => {
    const now = new Date(2026, 11, 7, 15, 0).getTime();
    const midnight = new Date(2026, 11, 7, 0, 0).getTime();
    const run = (botId: string, createdAt: number) => ({ botId, kind: "delegation", createdAt }) as Run;
    const runs = [run("a", midnight + 1), run("a", midnight - 1), run("b", now), run("a", now)];
    expect(runsTodayOf(runs, now)("a")).toBe(2);
    expect(runsTodayOf(runs, now)("b")).toBe(1);
    expect(runsTodayOf(runs, now)("c")).toBe(0);
  });
});
