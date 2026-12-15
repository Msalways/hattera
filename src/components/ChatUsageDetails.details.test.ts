// P7: the Details panel's context and account blocks say something true. The
// context level comes with its size, and a usage check that refused its
// sign-in reads as that, not as "Sign in again" while chats work.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { TaskUsage } from "@/state/store";

const fixture = vi.hoisted(() => ({ report: null as unknown }));
vi.mock("./usePlanUsageReport", () => ({
  usePlanUsageReport: () => ({ report: fixture.report, loading: false, error: "", now: 0, load: vi.fn(async () => {}) }),
}));

const { AccountAllowance, ContextOccupancy } = await import("./ChatUsageDetails");

const closed = { available: false, remainingPercent: null, usedPercent: null, resetsAt: null };
const refused = { id: "claude", name: "Claude", driver: "claude", plan: null, ok: false, error: "Sign in again in Claude", errorKind: "sign-in", fiveHour: closed, weekly: closed, extra: [] };

describe("Details: context", () => {
  it("gives the level its size in plain mode", () => {
    const usage = { input: 10, output: 5, costUsd: null, turns: 1, context: { tokens: 12_000, window: 200_000 } } as unknown as TaskUsage;
    const html = renderToStaticMarkup(createElement(ContextOccupancy, { usage, numbers: false }));
    expect(html).toContain("plenty of room");
    expect(html).toMatch(/data-context-size="true">12k of 200k</);
  });
});

describe("Details: account allowance", () => {
  it("says the allowance check refused its sign-in, without asking to sign in, while the engine is signed in", () => {
    fixture.report = { fetchedAt: "", providers: [refused] };
    const html = renderToStaticMarkup(createElement(AccountAllowance, { instanceId: "claude", instanceName: "Claude", open: true, engineSignedIn: true }));
    expect(html).toContain("data-allowance-check-refused");
    expect(html).toContain("Chats are not affected");
    expect(html).not.toContain("Sign in again");
    expect(html).not.toContain("text-danger");
  });

  it("keeps the sign-in warning when the engine is not signed in either", () => {
    fixture.report = { fetchedAt: "", providers: [refused] };
    const html = renderToStaticMarkup(createElement(AccountAllowance, { instanceId: "claude", instanceName: "Claude", open: true, engineSignedIn: false }));
    expect(html).toContain("Sign in again in Claude");
    expect(html).toContain("text-danger");
  });
});
