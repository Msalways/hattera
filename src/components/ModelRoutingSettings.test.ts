// @vitest-environment happy-dom
// P1-20: the Model routing page: the roles editor, the lead's selection and
// backup list, the runs list and the routing report (P1-25). The models at its
// top have their own test (ModelPoolSettings.test.ts). Every
// request goes to an in-process fake of the routing API; names of engines,
// models and bots are neutral placeholders from that fake, never the UI's.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { serveFakeApi } from "@/testing/fake-api";
import { DOING_ASSURANCE, type Level, type PoolEntry, type PoolResponse, type RolePolicy, type RolesResponse, type RoutingReportResponse, type RunView, type RunsResponse, type SpineHealthResponse } from "../../shared/routing";
import * as stubbedStore from "@/state/store";
import { createServerCache, ServerCacheContext } from "@/state/server-cache";
/** Each render gets its own server cache, as each app window does. */
const withCache = (node: ReturnType<typeof createElement>) =>
  createElement(ServerCacheContext.Provider, { value: createServerCache() }, node);


(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const server = vi.hoisted(() => ({
  calls: [] as Array<{ path: string; method: string; body: unknown }>,
  handle: (_path: string, _method: string, _body: unknown): unknown => ({}),
}));

vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => stubbedStore.useStore()),
}));
vi.mock("./ProviderIcons", () => ({ InstanceProviderMark: () => null }));
vi.mock("@/state/store", () => ({
  useStore: () => ({
    state: {
      bots: [{ id: "bot-a", name: "Bot A" }, { id: "bot-b", name: "Bot B" }],
      instances: [{ instanceId: "engine-1", displayName: "Engine One" }, { instanceId: "engine-2", displayName: "Engine Two" }],
    },
    dispatch: vi.fn(),
  }),
}));

serveFakeApi((path, method, body) => {
  server.calls.push({ path, method, body });
  return server.handle(path, method, body);
});

const { ModelRoutingSettings } = await import("./ModelRoutingSettings");

const entry = (overrides: Partial<PoolEntry> & Pick<PoolEntry, "instanceId" | "model">): PoolEntry => ({
  variant: "", vendor: "vendor-x", vendorSource: "engine", status: "in_pool", place: "host",
  addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, priceChange: null, modelChange: null,
  usable: true, whyNot: null, isNew: false, suggestedGroup: null, olderThan: null, placedBy: null, alsoAs: [], shownAs: { name: overrides.model, exactId: null, from: "listing", disagrees: false }, ...overrides,
});
const role = (overrides: Partial<RolePolicy> & Pick<RolePolicy, "roleId">): RolePolicy => ({
  writerClass: "none", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE, diversity: [], required: {}, bots: [], botsSource: "none", source: "seed", updatedAt: 1, ...overrides,
});
const runView = (overrides: Partial<RunView> & Pick<RunView, "id">): RunView => ({
  rootRunId: overrides.id, parentRunId: null, previousRunId: null, kind: "delegation", botId: "bot-a", roleId: "builder",
  requested: { instanceId: "engine-1", model: "model-ask" }, actualModel: null, actualSource: "unknown", selectionSource: "router_top",
  chosenBy: "router-top", routeReason: null, status: "succeeded", waitKind: null, failureClass: null, resultReady: false, delivered: false, markedWrong: null, tokens: null, work: null, createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000, ...overrides,
});

let pool: PoolResponse;
let roles: RolesResponse;
let runs: RunsResponse;
let report: RoutingReportResponse;
let health: SpineHealthResponse;
const HEALTH_OK: SpineHealthResponse = {
  status: "ok", start: { state: "started", at: 1 }, failures: 0, firstFailureAt: null, lastFailureAt: null, lastOperation: null, lastKind: null, lastMessage: null, failingOperations: [], recoveredAt: null,
};

function fakeServer(path: string, method: string, body: any): unknown {
  if (path === "/api/routing/pool" && method === "GET") return pool;
  if (path === "/api/routing/pool" && method === "PATCH") {
    for (const edit of body.entries ?? []) {
      pool.entries = pool.entries.map((item) => item.instanceId === edit.instanceId && item.model === edit.model
        ? { ...item, status: edit.status, whyNot: edit.status === "removed_by_owner" ? "removed" as const : null, usable: edit.status === "in_pool" } : item);
    }
    pool = { ...pool, version: pool.version + 1 };
    return pool;
  }
  if (path === "/api/routing/roles" && method === "GET") return roles;
  if (path === "/api/routing/roles" && method === "PATCH") {
    for (const edit of body.roles ?? []) {
      roles.roles = roles.roles.map((item) => item.roleId === edit.roleId ? { ...item, ...edit, ...(edit.bots ? { botsSource: "owner" as const } : {}) } : item);
    }
    if (body.lead) {
      const view = (selection: { instanceId: string; model: string }) => ({ ...selection, poolStatus: "in_pool" as const, available: true });
      roles.lead = { selection: body.lead.selection ? view(body.lead.selection) : null, backups: (body.lead.backups ?? []).map(view), updatedAt: 2 };
    }
    return roles;
  }
  const wrong = /^\/api\/routing\/runs\/([^/]+)\/mark-wrong$/.exec(path);
  if (wrong) {
    const markedWrong = method === "POST" ? { reason: body.reason, at: 5 } : null;
    runs = { runs: runs.runs.map((item) => item.id === wrong[1] ? { ...item, markedWrong } : item) };
    return { runId: wrong[1], markedWrong };
  }
  if (path === "/api/routing/review-sampling" && method === "PUT") {
    report = { ...report, assurance: { ...report.assurance, sampling: { ...report.assurance.sampling, rate: body.rate } } };
    return { rate: body.rate };
  }
  const levelled = /^\/api\/routing\/runs\/([^/]+)\/level$/.exec(path);
  if (levelled) {
    runs = { runs: runs.runs.map((item) => item.id === levelled[1] ? { ...item, work: { ...item.work!, ownerLevel: body.level } } : item) };
    return { run: runs.runs.find((item) => item.id === levelled[1]) };
  }
  if (path.startsWith("/api/routing/runs")) return runs;
  if (path.startsWith("/api/routing/report")) return report;
  if (path === "/api/routing/health" && method === "GET") return health;
  if (path === "/api/routing/enforcement" && method === "GET") return { automatic: true, engines: [] };
  if (path === "/api/routing/price-list" && method === "GET") {
    return { source: "hattera", updatedAt: Date.UTC(2026, 11, 15, 6), off: null, refreshing: false, lastSuccessAt: null, lastFailure: null, nextAt: Date.UTC(2026, 11, 15, 18) };
  }
  throw new Error(`unexpected ${method} ${path}`);
}

let host: HTMLDivElement;
let root: Root;

const MODELS_AT = Date.parse("2026-11-03T12:00:00.000Z");

beforeEach(async () => {
  pool = {
    version: 1,
    entries: [
      entry({ instanceId: "engine-1", model: "model-priced" }),
      entry({ instanceId: "engine-2", model: "model-free" }),
      entry({ instanceId: "engine-2", model: "model-mine" }),
      entry({ instanceId: "engine-2", model: "model-paid", usable: false, whyNot: "needs-yes" }),
      entry({ instanceId: "engine-1", model: "model-dropped", status: "removed_by_owner", usable: false, whyNot: "removed" }),
    ],
    levelText: { extra_hard: "x", hard: "h", normal: "n", easy: "e", very_easy: "v" }, keepUpToDate: true, waiting: [], levelChanges: [],
    groups: {
      extra_hard: [], very_easy: [], hard: [{ instanceId: "engine-2", model: "model-mine", variant: "" }], normal: [{ instanceId: "engine-1", model: "model-priced", variant: "" }],
      easy: [{ instanceId: "engine-2", model: "model-free", variant: "" }],
    },
    groupsBy: "owner", draft: null,
    accounts: [{ instanceId: "engine-1", billing: "subscription", yesAt: null, needsYes: false }, { instanceId: "engine-2", billing: "per-use", yesAt: null, needsYes: true }],
  };
  roles = {
    roles: [
      role({ roleId: "lead", level: "hard", bots: ["bot-a"], botsSource: "default" }),
      role({ roleId: "builder", level: "normal" }),
    ],
    lead: { selection: { instanceId: "engine-2", model: "model-mine", poolStatus: "in_pool", available: true }, backups: [], updatedAt: 1 },
  };
  runs = {
    runs: [
      runView({ id: "run-unknown", requested: { instanceId: "engine-1", model: "model-ask" }, resultReady: true, delivered: true,
        checkState: { kind: "failed", sha: "abcdef0123456789", commands: [{ kind: "test", command: "make check", outcome: "failed", evidenceId: "E1" }] } }),
      runView({ id: "run-known", requested: { instanceId: "engine-2", model: "model-free" }, actualModel: "model-free-reported", actualSource: "engine_reported",
        selectionSource: "lead", chosenBy: "lead-override", routeReason: "bigger context", status: "failed", failureClass: "quota", tokens: { input: 1200, output: 34 } }),
    ],
  };
  const select = (instanceId: string, model: string, level: Level | null) => ({ instanceId, model, variant: "", level });
  report = {
    window: { since: Date.UTC(2026, 10, 2), until: Date.UTC(2026, 10, 16), sinceSource: "first_boot" },
    leadBots: ["bot-a"],
    leadPrefix: { leadTurns: 5, turnsWithPromptBytes: 4, meanStableBytes: 8_000, meanStableTokens: 2_000 },
    delegations: { runs: 30, briefs: 26 },
    limits: [{ week: "2026-11-02", quotaLimitErrors: 3, quotaFailedRuns: 2 }],
    runsByRoleLevel: [{ roleId: "builder", level: "normal", runs: 11, succeeded: 7, noVerdict: 0, failed: 3, other: 1 }, { roleId: "builder", level: "easy", runs: 2, succeeded: 1, noVerdict: 0, failed: 1, other: 0 }, { roleId: null, level: null, runs: 1, succeeded: 1, noVerdict: 0, failed: 0, other: 0 }],
    overrides: { decisions: 27, overridden: [{ decisionId: "d-1", roleId: "verifier", decidedAt: 1, chosen: select("engine-2", "model-mine", "hard"),
      top: select("engine-1", "model-priced", "normal"), reason: "high-risk auth change", runId: "run-o", outcome: { status: "succeeded", failureClass: null, resultStatus: "done" } }] },
    vendorShare: [{ roleId: "lead", total: { turns: 5, tokens: 7_500 }, vendors: [
      { vendor: "vendor-x", turns: 4, input: 5_000, output: 1_500, cachedInput: 0, tokens: 6_500, turnShare: 0.8, tokenShare: 6_500 / 7_500 },
      { vendor: null, turns: 1, input: 1_000, output: 0, cachedInput: 0, tokens: 1_000, turnShare: 0.2, tokenShare: 1_000 / 7_500 },
    ] }],
    workerSuccess: { briefs: 26, finished: 24, firstTryDone: 15, noVerdict: 0, rate: 15 / 24, byRole: [{ roleId: "builder", briefs: 11, finished: 9, firstTryDone: 5, noVerdict: 0, rate: 5 / 9 }] },
    roomTurns: { turns: 7, measured: 5, notMeasured: 2, reuse: { pairs: 3, sameStable: 2, share: 2 / 3, notMeasured: 1 }, byKind: [
      { kind: "overview", turns: 3, measured: 2, notMeasured: 1, totalBytes: { median: 20_300, p90: 22_400 }, turnBytes: { median: 14_000, p90: 16_000 },
        reuse: { pairs: 1, sameStable: 1, share: 1, notMeasured: 1 } },
      { kind: "task", turns: 3, measured: 3, notMeasured: 0, totalBytes: { median: 10_200, p90: 11_800 }, turnBytes: { median: 4_500, p90: 6_000 },
        reuse: { pairs: 2, sameStable: 1, share: 0.5, notMeasured: 0 } },
      { kind: "decision", turns: 0, measured: 0, notMeasured: 0, totalBytes: null, turnBytes: null, reuse: { pairs: 0, sameStable: 0, share: null, notMeasured: 0 } },
      { kind: "question", turns: 1, measured: 0, notMeasured: 1, totalBytes: null, turnBytes: null, reuse: { pairs: 0, sameStable: 0, share: null, notMeasured: 0 } },
    ] },
    durability: {
      missingTables: [],
      interrupted: { runs: 3, byReason: [{ reason: "crash", runs: 2 }, { reason: "upgrade", runs: 1 }], rerunOnce: 1, reportedToLead: 2, reportDelivered: 1 },
      orphanProcesses: { reaped: 2, gone: 1 },
      timers: { lateAfterMs: 60_000, fired: 6, late: 3, lateBy: { median: 30 * 60_000, p90: 120 * 60_000, max: 120 * 60_000 }, byKind: [] },
      outbox: { rows: 6, delivered: 4, firstTry: 3, retried: 2, failedTries: 4, undelivered: 2 },
      leaseWaits: { waits: 4, granted: 2, left: 1, waiting: 1, waited: { median: 30 * 60_000, p90: 40 * 60_000, max: 40 * 60_000 } },
      workspaces: { created: 10, merged: 2, keptDirty: 1, keptOther: 1, removed: 2, failed: 2, open: 2 },
      checks: { runs: 7, passed: 4, noVerdict: 0, rate: 4 / 7, byRole: [{ roleId: "builder", runs: 3, passed: 2, noVerdict: 0, rate: 2 / 3 }, { roleId: null, runs: 2, passed: 1, noVerdict: 0, rate: 0.5 }] },
      cascades: { stops: 2, runsStopped: 4, throughParent: 3 },
      gaps: ["lease-wait-in-memory", "terminal-history-in-memory", "chat-worktrees-no-lease", "workspace-state-not-history"],
    },
    modelRecord: {
      levels: [],
      rows: [
        { instanceId: "engine-1", reportedModel: "full-model-1", requestedModel: null, variant: "", roleId: "builder", place: { project: "Shop", component: "web" },
          passed: 3, passedByReviewOnly: 1, failed: 1, blocked: 1, notChecked: 4, notCheckedWhy: { self_reviewed: 2, own_checks_changed: 1, not_checked: 1 }, workerFailed: 0, firstAt: MODELS_AT, lastAt: MODELS_AT + 3 * 86_400_000 },
        { instanceId: "engine-2", reportedModel: null, requestedModel: "model-mine", variant: "", roleId: null, place: null,
          passed: 0, passedByReviewOnly: 0, failed: 0, blocked: 0, notChecked: 2, notCheckedWhy: { own_checks_not_seen: 2 }, workerFailed: 1, firstAt: MODELS_AT, lastAt: MODELS_AT },
      ],
      underReview: 1, notCounted: 7, testsKeptSince: MODELS_AT, ownChecksSeenSince: null,
    },
    assurance: {
      spend: {
        byStep: [
          { step: "executor", turns: 3, input: 3_400, output: 650, cachedInput: 300, costUsd: 2, unpricedTurns: 0 },
          { step: "review", turns: 2, input: 1_100, output: 130, cachedInput: 0, costUsd: 0.375, unpricedTurns: 0 },
          { step: "rework", turns: 1, input: 900, output: 90, cachedInput: 0, costUsd: 0, unpricedTurns: 1 },
          { step: "lead-asked review", turns: 1, input: 200, output: 20, cachedInput: 0, costUsd: 0.0625, unpricedTurns: 0 },
        ],
        byStepAndRisk: [{ step: "review", risk: "high", turns: 2, input: 1_100, output: 130, cachedInput: 0, costUsd: 0.375, unpricedTurns: 0 }],
      },
      reviews: (["low", "normal", "high"] as const).map((risk) => ({
        risk, ends: { chains: risk === "high" ? 2 : 0, pending: 0, passed: risk === "high" ? 1 : 0, blocked: risk === "high" ? 1 : 0, unreviewed: 0, acceptedByLead: 0, acceptedByOwner: risk === "high" ? 1 : 0 },
        reviews: risk === "high" ? 2 : 0, findings: risk === "high" ? 3 : 0, blocking: risk === "high" ? 3 : 0, minor: 0, breaksBrief: 0, breaksFixedByAnswer: 0,
        fates: { open: 0, fixed: risk === "high" ? 1 : 0, disputed: 0, acceptedOpen: risk === "high" ? 2 : 0 }, perReview: risk === "high" ? 1.5 : null,
      })),
      riskShares: [{
        project: "alpha", runs: 4,
        levels: [
          { risk: "low", runs: 2, share: 0.5, sources: { lead: 2, area: 0, checks: 0, owner: 0, default: 0 }, withReason: 2, escaped: 0 },
          { risk: "normal", runs: 1, share: 0.25, sources: { lead: 0, area: 0, checks: 0, owner: 0, default: 1 }, withReason: 0, escaped: 0 },
          { risk: "high", runs: 1, share: 0.25, sources: { lead: 1, area: 0, checks: 0, owner: 0, default: 0 }, withReason: 1, escaped: 1 },
        ],
        lowReasons: { shown: [{ runId: "run-a4", reason: "copy tweak", createdAt: 1 }, { runId: "run-a3", reason: "rename only", createdAt: 0 }], more: 3 },
      }],
      escapes: [
        { risk: "low", delivered: 4, escaped: 1, byFix: 0, byOwner: 1, rate: 0.25 },
        { risk: "normal", delivered: 3, escaped: 0, byFix: 0, byOwner: 0, rate: 0 },
        { risk: "high", delivered: 2, escaped: 2, byFix: 2, byOwner: 1, rate: 1 },
      ],
      sampling: {
        rate: 0.1, decided: 3, sampled: 1, byRate: [{ rate: 0.1, decided: 3, sampled: 1 }],
        ends: { chains: 1, pending: 0, passed: 1, blocked: 0, unreviewed: 1, acceptedByLead: 0, acceptedByOwner: 0 }, skipped: 1,
        findings: { reviews: 2, findings: 1, blocking: 1, minor: 0, breaksBrief: 0, breaksFixedByAnswer: 0, fates: { open: 0, fixed: 1, disputed: 0, acceptedOpen: 0 }, perReview: 0.5 },
        spend: { turns: 3, input: 2_000, output: 220, cachedInput: 0, costUsd: 0.875, unpricedTurns: 0 },
      },
      leadRead: {
        decided: 7, sampled: 2, sentBack: 1, byRate: [], skipped: 0,
        ends: { chains: 2, pending: 0, passed: 2, blocked: 0, unreviewed: 0, acceptedByLead: 0, acceptedByOwner: 0 },
        findings: { reviews: 2, findings: 1, blocking: 0, minor: 1, breaksBrief: 0, breaksFixedByAnswer: 0, fates: { open: 1, fixed: 0, disputed: 0, acceptedOpen: 0 }, perReview: 0.5 },
        spend: { turns: 2, input: 0, output: 0, cachedInput: 0, costUsd: 0, unpricedTurns: 0 },
      },
    },
  };
  health = { ...HEALTH_OK };
  server.calls.length = 0;
  server.handle = fakeServer;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(withCache(createElement(ModelRoutingSettings))));
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

const q = <T extends Element = HTMLElement>(selector: string) => host.querySelector<T>(selector);
const qa = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)];
const button = (scope: Element, label: string) => [...scope.querySelectorAll("button")].find((node) => node.textContent === label || node.getAttribute("aria-label") === label)!;
const click = (node: HTMLElement) => act(async () => node.click());
const choose = (select: HTMLSelectElement, value: string) => act(async () => {
  select.value = value;
  select.dispatchEvent(new Event("change", { bubbles: true }));
});
const patches = (path: string) => server.calls.filter((call) => call.path === path && call.method === "PATCH").map((call) => call.body);

describe("Model routing settings", () => {
  it("shows the model price list's source and date on the page", async () => {
    await vi.waitFor(() => expect(q("[data-price-list]")).not.toBeNull());
    expect(q("[data-price-list]")!.getAttribute("data-price-list")).toBe("hattera");
    expect(q("[data-price-list]")!.textContent).toContain("Hattera's own fetch from models.dev");
    expect(button(q("[data-price-list]")!, "Refresh now")).toBeDefined();
  });

  it("binds a role's bots through the roles API, and asks for no tier", async () => {
    const builder = q('[data-role="builder"]')!;
    expect(builder.querySelector("select")).toBeNull();
    expect(builder.textContent).not.toMatch(/tier|economy|standard|premium/i);
    await click(builder.querySelector<HTMLInputElement>('input[aria-label="Bots: Bot B"]')!);
    expect(patches("/api/routing/roles")).toEqual([{ roles: [{ roleId: "builder", bots: ["bot-b"] }] }]);
    expect(q('[data-role="builder"]')!.querySelector<HTMLInputElement>('input[aria-label="Bots: Bot B"]')!.checked).toBe(true);
    // The lead role says who serves it until the owner binds it.
    expect(q('[data-role="lead"]')!.textContent).toContain("Chief of Staff");
  });

  it("edits the lead's backup list by hand: add, reorder, remove, keeping the lead's selection", async () => {
    const lead = q("[data-lead]")!;
    const lead1 = { instanceId: "engine-2", model: "model-mine" };
    const add = lead.querySelector<HTMLSelectElement>('select[aria-label="Add a backup"]')!;
    // The grouped models, hardest first; not a removed one, nor one that
    // waits for a yes to spend money.
    expect([...add.options].map((option) => option.value)).toEqual(["", "engine-2/model-mine/", "engine-1/model-priced/", "engine-2/model-free/"]);
    await choose(add, "engine-1/model-priced/");
    await choose(q<HTMLSelectElement>('[data-lead] select[aria-label="Add a backup"]')!, "engine-2/model-free/");
    expect(patches("/api/routing/roles")).toEqual([
      { lead: { selection: lead1, backups: [{ instanceId: "engine-1", model: "model-priced" }] } },
      { lead: { selection: lead1, backups: [{ instanceId: "engine-1", model: "model-priced" }, { instanceId: "engine-2", model: "model-free" }] } },
    ]);
    const backups = () => qa("[data-lead-backup]").map((row) => row.dataset.leadBackup);
    expect(backups()).toEqual(["engine-1/model-priced/", "engine-2/model-free/"]);
    await click(button(q('[data-lead-backup="engine-2/model-free/"]')!, "Move up"));
    expect(backups()).toEqual(["engine-2/model-free/", "engine-1/model-priced/"]);
    await click(button(q('[data-lead-backup="engine-2/model-free/"]')!, "Remove backup"));
    expect(patches("/api/routing/roles").at(-1)).toEqual({ lead: { selection: lead1, backups: [{ instanceId: "engine-1", model: "model-priced" }] } });
    expect(backups()).toEqual(["engine-1/model-priced/"]);
  });

  it("sets the lead's selection from the pool", async () => {
    await choose(q<HTMLSelectElement>('[data-lead] select[aria-label="Lead selection"]')!, "engine-1/model-priced/");
    expect(patches("/api/routing/roles")).toEqual([{ lead: { selection: { instanceId: "engine-1", model: "model-priced" }, backups: [] } }]);
  });

  it("lists runs with requested and actual, and unknown when the engine did not say, never the requested model", () => {
    const unknown = q('[data-run="run-unknown"]')!;
    expect(unknown.querySelector("[data-run-requested]")!.textContent).toBe("model-ask, in Engine One");
    expect(unknown.querySelector("[data-run-actual]")!.textContent).toBe("unknown");
    // How its work was checked, in words; nothing for a run with no state.
    expect(unknown.querySelector('[data-run-check="failed"]')!.textContent).toBe("Failed · test: make check (failed) · On commit abcdef012345");
    expect(q('[data-run="run-known"] [data-run-check]')).toBeNull();
    const known = q('[data-run="run-known"]')!;
    expect(known.querySelector("[data-run-actual]")!.textContent).toBe("model-free-reported");
    expect(known.textContent).toContain("bigger context");
    expect(known.textContent).toContain("quota");
    expect(known.textContent).toContain("Bot A");
    expect(known.textContent).toContain("1200 in, 34 out");
  });

  it("shows how hard work was said to be, why, and which model took it; the owner may say another level while it counts", async () => {
    const work = { level: "hard" as const, said: "normal" as const, reason: "touches sign-in", why: "First in Hard that can run now.", ownerLevel: null, change: "next-time" as const };
    runs = { runs: runs.runs.map((item) => item.id === "run-unknown" ? { ...item, work } : { ...item, work: { ...work, said: null, reason: null, change: null } }) };
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(withCache(createElement(ModelRoutingSettings))));
    const row = () => q('[data-work="run-unknown"]')!;
    expect(row().querySelector("p")!.textContent).toBe("Hard · said to be Normal · “touches sign-in”");
    expect(row().querySelector("[data-work-why]")!.textContent).toBe("First in Hard that can run now.");
    const select = () => row().querySelector("select")!;
    expect(select().closest("label")!.textContent).toContain("When it is handed out again:");
    expect(select().options[0]!.textContent).toBe("Normal, as the lead said");
    await choose(select(), "extra_hard");
    expect(select().value).toBe("extra_hard");
    await choose(select(), "");
    expect(server.calls.filter((call) => call.path.endsWith("/level")).map((call) => [call.path, call.body])).toEqual([
      ["/api/routing/runs/run-unknown/level", { level: "extra_hard" }], ["/api/routing/runs/run-unknown/level", { level: null }]]);
    // Nothing left to change: no control.
    expect(q('[data-work="run-known"] select')).toBeNull();
  });

  it("filters runs by status through the runs API", async () => {
    await choose(q<HTMLSelectElement>('select[aria-label="Run status"]')!, "failed");
    expect(server.calls.filter((call) => call.path.startsWith("/api/routing/runs")).at(-1)!.path).toBe("/api/routing/runs?status=failed");
  });

  it("shows the routing report from the report API, with its window and an unnamed vendor as unknown", () => {
    const section = q("[data-report]")!;
    expect(section.querySelector("[data-report-window]")!.textContent).toContain("when model routing first ran");
    expect(section.querySelector("[data-report-success]")!.textContent).toBe("The worker said done on the first try: 15 of 24 ended briefs (62.5%). That is the worker's own word, not a check.");
    const cells = (name: string) => [...section.querySelectorAll(`[data-report-table="${name}"] tbody tr`)].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
    expect(cells("vendors")).toEqual([["lead", "vendor-x", "4", "80.0%", "86.7%"], ["lead", "unknown", "1", "20.0%", "13.3%"]]);
    // Per role, the old labels summed; no label is shown anywhere.
    expect(cells("roles")).toEqual([["builder", "13", "8", "0", "4", "1"], ["no role", "1", "1", "0", "0", "0"]]);
    expect(section.textContent).not.toMatch(/\btier|premium|economy/i);
    expect(cells("overrides")).toEqual([["verifier", "model-priced, in Engine One", "model-mine, in Engine Two", "high-risk auth change", "succeeded, worker said done"]]);
    expect(cells("limits")).toEqual([["2026-11-02", "3", "2"]]);
  });

  it("shows how models did: each number by its own name, a model not reported as such, and since when tests are kept", () => {
    const day = (at: number) => new Date(at).toLocaleDateString();
    const rows = [...q('[data-report-table="models"]')!.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
    expect([...q('[data-report-table="models"]')!.querySelectorAll("th")].map((cell) => cell.textContent))
      .toEqual(["Model that ran", "Kind of work", "Passed a check", "Failed a check", "Blocked by review", "Not checked", "Worker gave up", "When"]);
    expect(rows).toEqual([
      ["full-model-1, in Engine One", "builder · Shop / web", "3 (1 by an independent review alone)", "1", "1", "41 with no test result Hattera could count and no review of its own1 judged only by tests or check settings the work itself changed or added2 reviewed only by the same bot or model", "0", `${day(MODELS_AT)} - ${day(MODELS_AT + 3 * 86_400_000)}`],
      ["not known (asked for model-mine, in Engine Two)", "no role · no work copy", "0", "0", "0", "22 tested before Hattera kept whether the work's own tests alone judged it", "1", day(MODELS_AT)],
    ]);
    expect(q("[data-report-models-since]")!.textContent).toContain(`since ${day(MODELS_AT)}.`);
    expect(q("[data-report-models-own-checks]")!.textContent).toContain("so no work shows as passed");
    expect(q("[data-report-models-left-out]")!.textContent).toContain("1 still under review, and 7 that say nothing about one model");
  });

  it("shows room turn prompt size per thread kind, turns from before 1b-06 as not measured", () => {
    const section = q("[data-report]")!;
    expect(section.querySelector("[data-report-room-turns]")!.textContent)
      .toBe("7 room turns, 2 written before prompt size was recorded (not measured). Same stable prefix as the bot's previous turn in the thread: 2 of 3 (66.7%).");
    const rows = [...section.querySelectorAll('[data-report-table="room-turns"] tbody tr')].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
    const n = (value: number) => value.toLocaleString();
    expect(rows).toEqual([
      ["Overview", "3", "1", `${n(20_300)} / ${n(22_400)}`, `${n(14_000)} / ${n(16_000)}`, "1 of 1 (100.0%)"],
      ["Task", "3", "0", `${n(10_200)} / ${n(11_800)}`, `${n(4_500)} / ${n(6_000)}`, "1 of 2 (50.0%)"],
      ["Decision", "0", "0", "not measured", "not measured", "0 of 0 (n/a)"],
      ["Question", "1", "1", "not measured", "not measured", "0 of 0 (n/a)"],
    ]);
  });

  it("shows restarts and folders (P2-25), and what those figures cannot see", () => {
    const figures = q("[data-report-durability]")!;
    const lines = [...figures.querySelectorAll("p")].map((line) => line.textContent);
    const m = (value: number) => `${value.toLocaleString()} min`;
    expect(lines).toEqual([
      "3 runs interrupted, 1 cut runs handed back once. The lead was told of 2 (1 delivered).",
      "Engine processes left by an earlier start: 2 stopped, 1 already gone.",
      `6 timers fired, 3 of them more than a minute late (median ${m(30)}, longest ${m(120)}).`,
      "6 deliveries after a change: 4 delivered (3 on the first try), 2 needed a retry, 2 not delivered yet.",
      `4 waits to write in a bot's own folder: 2 granted (median wait ${m(30)}, longest ${m(40)}), 1 left the line, 1 still waiting.`,
      "10 folders made for builders and chats. Now: 2 merged, 1 kept with uncommitted changes, 1 kept for another reason, 2 removed, 2 failed, 2 still open.",
      "2 stops reached the work under them: 4 runs stopped, 3 of them through their parent.",
      "Checks run by Hattera: 4 of 7 passed (57.1%).",
    ]);
    expect(q("[data-report-durability-missing]")).toBeNull();
    const rows = [...q('[data-report-table="checks"]')!.querySelectorAll("tbody tr")].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
    expect(rows).toEqual([["builder", "3", "2", "0", "66.7%"], ["no role", "2", "1", "0", "50.0%"]]);
    expect(q("[data-report-gaps]")!.querySelectorAll("li")).toHaveLength(4);
    expect(q("[data-report-gaps]")!.textContent).toContain("a restart interrupts it instead of resuming it");
  });

  it("shows whether checking pays for itself: spend per step, reviews and fates, risk per project with low-risk reasons, escapes and the sample (section 7)", () => {
    const section = q("[data-report-assurance]")!;
    const cells = (name: string) => [...section.querySelectorAll(`[data-report-table="${name}"] tbody tr`)].map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
    const n = (value: number) => value.toLocaleString();
    expect(cells("assurance-spend")).toEqual([
      ["the work", "all", "3", n(3_400), n(650), n(300), "$2.00", "0"],
      ["review", "all", "2", n(1_100), n(130), "0", "$0.38", "0"],
      ["rework", "all", "1", n(900), n(90), "0", "$0.00", "1"],
      ["lead-asked review", "all", "1", n(200), n(20), "0", "$0.06", "0"],
      ["review", "high", "2", n(1_100), n(130), "0", "$0.38", "0"],
    ]);
    expect(cells("assurance-reviews")[2]).toEqual(["high", "2", "1 / 1 / 0 / 0", "0 / 1", "3 (3)", "1 / 0 / 2 / 0"]);
    expect(cells("assurance-risk")).toEqual([["alpha", "4", "2 (50.0%); 2 with a reason; 0 escaped", "1 (25.0%); 0 with a reason; 0 escaped", "1 (25.0%); 1 with a reason; 1 escaped"]]);
    expect([...q('[data-report-low-reasons="alpha"]')!.querySelectorAll("li")].map((item) => item.textContent)).toEqual(["copy tweak", "rename only", "and 3 more"]);
    expect(cells("assurance-escapes")).toEqual([["low", "4", "1", "0", "1", "25.0%"], ["normal", "3", "0", "0", "0", "0.0%"], ["high", "2", "2", "2", "1", "100.0%"]]);
    const sampling = q("[data-report-sampling]")!;
    expect(sampling.textContent).toContain("3 low-risk results decided in this window, 1 sampled.");
    expect(q("[data-report-lead-read]")!.textContent).toContain("7 results, 1 sent back by the lead");
    expect(sampling.textContent).toContain("Sampled reviews: 1, 1 findings (1 blocking); fixed 1, disputed 0, accepted open 0, open 0.");
    expect(q("[data-report-sampling-skipped]")!.textContent).toBe("Skipped samples (no reviewer): 1, ended unreviewed after waiting 24 hours for you.");
    expect(q<HTMLSelectElement>("[data-report-sampling-rate]")!.value).toBe("0.1");
    expect([...q<HTMLSelectElement>("[data-report-sampling-rate]")!.options].map((option) => option.textContent)).toEqual(["Off", "1 in 20", "1 in 10", "1 in 5", "1 in 2", "Every one"]);
  });

  it("sets the low-risk sample rate through its owner route, Off included, and shows the rate saved", async () => {
    await choose(q<HTMLSelectElement>("[data-report-sampling-rate]")!, "0");
    expect(server.calls.filter((call) => call.path === "/api/routing/review-sampling").map((call) => [call.method, call.body])).toEqual([["PUT", { rate: 0 }]]);
    await expect.poll(() => q<HTMLSelectElement>("[data-report-sampling-rate]")!.value).toBe("0");
  });

  it("marks a delivered result wrong with a reason, and takes the mark back (0084)", async () => {
    const row = q('[data-run="run-unknown"]')!;
    // Only a run that delivered work offers it.
    expect(q('[data-run="run-known"] [data-run-mark-wrong]')).toBeNull();
    await click(row.querySelector<HTMLElement>("[data-run-mark-wrong]")!);
    const form = q('[data-run="run-unknown"] [data-run-mark-wrong-form]')!;
    expect(button(form, "Mark wrong").disabled).toBe(true);
    const input = form.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "the total ignores refunds");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(button(q('[data-run="run-unknown"] [data-run-mark-wrong-form]')!, "Mark wrong"));
    const marks = () => server.calls.filter((call) => call.path === "/api/routing/runs/run-unknown/mark-wrong").map((call) => [call.method, call.body]);
    expect(marks()).toEqual([["POST", { reason: "the total ignores refunds" }]]);
    // The run's change frame refreshes the list; here, a fresh render reads it.
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(withCache(createElement(ModelRoutingSettings))));
    await expect.poll(() => q('[data-run="run-unknown"] [data-run-marked-wrong]')?.textContent).toContain("Marked wrong: the total ignores refunds");
    await click(button(q('[data-run="run-unknown"] [data-run-marked-wrong]')!, "Undo"));
    expect(marks().at(-1)).toEqual(["DELETE", undefined]);
  });

  it("names the records a hattera.db from before phase 2 does not have", async () => {
    report = { ...report, durability: { ...report.durability, missingTables: ["outbox", "evidence"] } };
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(withCache(createElement(ModelRoutingSettings))));
    await expect.poll(() => q("[data-report-durability-missing]")?.textContent)
      .toBe("This hattera.db was written before these records existed, so they count as none: outbox, evidence.");
  });

  it("asks for the report from the date the owner picks", async () => {
    const input = q<HTMLInputElement>('input[type="date"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "2026-11-09");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(server.calls.filter((call) => call.path.startsWith("/api/routing/report")).at(-1)!.path).toBe("/api/routing/report?since=2026-11-09");
  });

  it("shows nothing about the spine's health while nothing has failed", () => {
    expect(q("[data-routing-health]")).toBeNull();
  });

  it("opens on the models, before the checks, the prices and the roles", () => {
    const at = (selector: string) => q(selector)!.compareDocumentPosition(q("[data-models]")!);
    for (const later of ["[data-price-list]", "[data-role]", "[data-lead]"]) expect(at(later) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it("warns at the top with the last failure and its time while the spine is failing, and shows when it recovered after Check again", async () => {
    const first = Date.UTC(2026, 11, 8, 9, 0);
    const last = Date.UTC(2026, 11, 8, 9, 5);
    health = { ...HEALTH_OK, status: "failing", failures: 3, firstFailureAt: first, lastFailureAt: last, lastOperation: "room-plan", lastKind: "must",
      lastMessage: "could not read the model override of thread thread-1: no such table: room_thread_overrides", failingOperations: ["room-plan"], recoveredAt: null };
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(withCache(createElement(ModelRoutingSettings))));
    const warning = q("[data-routing-health]")!;
    expect(warning.dataset.routingHealth).toBe("failing");
    expect(warning.getAttribute("role")).toBe("alert");
    // At the top of the page, before the pool.
    expect(warning.parentElement!.firstElementChild).toBe(warning);
    expect(warning.textContent).toContain("Model routing cannot read or write its records");
    expect(warning.textContent).toContain(`3 reads or writes of hattera.db have failed since ${new Date(first).toLocaleString()}`);
    expect(warning.querySelector("[data-routing-health-last]")!.textContent)
      .toBe(`Last failure, at ${new Date(last).toLocaleString()}: could not read the model override of thread thread-1: no such table: room_thread_overrides`);

    const recoveredAt = Date.UTC(2026, 11, 8, 9, 7);
    health = { ...health, status: "recovered", failingOperations: [], recoveredAt };
    await click(button(warning, "Check again"));
    const recovered = q("[data-routing-health]")!;
    expect(recovered.dataset.routingHealth).toBe("recovered");
    expect(recovered.getAttribute("role")).toBe("status");
    expect(recovered.textContent).toContain(`Model routing records are working again (since ${new Date(recoveredAt).toLocaleString()})`);
    expect(recovered.textContent).toContain(`The last, at ${new Date(last).toLocaleString()}: could not read the model override`);
  });

  it("shows the health warning even when the rest of the page could not load", async () => {
    health = { ...HEALTH_OK, status: "failing", failures: 1, firstFailureAt: 1, lastFailureAt: 1, lastOperation: "room-plan", lastKind: "must", lastMessage: "disk I/O error", failingOperations: ["room-plan"] };
    server.handle = (path, method, body) => {
      if (path === "/api/routing/pool") throw new Error("disk I/O error");
      return fakeServer(path, method, body);
    };
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(withCache(createElement(ModelRoutingSettings))));
    expect(q("[data-routing-health]")!.dataset.routingHealth).toBe("failing");
    expect(host.textContent).toContain("Could not load model routing: disk I/O error");
  });

  // A3: on in config but failed to start. Settings opens the page with only
  // the error: the reason, the way out, and that the rest keeps working.
  describe("a spine that failed to start", () => {
    const at = Date.UTC(2026, 11, 8, 8, 0);
    const failed = (start: Partial<Extract<SpineHealthResponse["start"], { state: "failed" }>>): SpineHealthResponse => ({ ...HEALTH_OK, status: "not_started",
      start: { state: "failed", at, reason: "boom", code: null, file: "/data/hattera.db", backupsDir: "/data/backups", backupFile: null, ...start } });
    const open = async (startFailed: boolean) => {
      server.calls.length = 0;
      await act(async () => root.unmount());
      root = createRoot(host);
      await act(async () => root.render(withCache(createElement(ModelRoutingSettings, { startFailed }))));
      return q("[data-routing-health]")!;
    };

    it("shows only the error with the reason, the copy taken before a failed migration, and that the rest keeps working", async () => {
      health = failed({ code: "migration_failed", reason: "hattera.db migration 0015_pool_vendor_source.ts failed: duplicate column name: vendor_source",
        backupFile: "/data/backups/hattera-1-s13.db" });
      const notice = await open(true);
      expect(notice.dataset.routingHealth).toBe("not_started");
      expect(notice.getAttribute("role")).toBe("alert");
      expect(notice.textContent).toContain(`Model routing is on in config.json but did not start (at ${new Date(at).toLocaleString()})`);
      expect(notice.querySelector("[data-routing-health-reason]")!.textContent).toBe(health.start.state === "failed" ? health.start.reason : "");
      expect(notice.querySelector("[data-routing-health-way-out]")!.textContent).toContain("a copy was taken first: /data/backups/hattera-1-s13.db");
      expect(notice.textContent).toContain("restart Hattera to try again");
      expect(notice.textContent).toContain("the rest of Hattera keeps working without model routing");
      // Only the health is read: the pool, roles and runs do not answer.
      expect(server.calls.map((call) => call.path)).toEqual(["/api/routing/health"]);
      expect(q("[data-models]")).toBeNull();
    });

    it("names the backups folder for a database another build wrote, and the cause for anything else", async () => {
      health = failed({ code: "schema_too_new" });
      expect((await open(true)).querySelector("[data-routing-health-way-out]")!.textContent)
        .toContain("move /data/hattera.db and the -wal and -shm files beside it to another folder, start Hattera once, stop it, and run \"hattera db restore\" with a copy from /data/backups.");
      health = failed({ code: null, reason: "EACCES: permission denied, mkdir '/data'" });
      const notice = await open(true);
      expect(notice.querySelector("[data-routing-health-reason]")!.textContent).toBe("EACCES: permission denied, mkdir '/data'");
      expect(notice.querySelector("[data-routing-health-way-out]")!.textContent).toContain("data folder's permissions");
    });

    it("shows nothing about the start after a healthy one", async () => {
      expect(await open(false)).toBeNull();
    });
  });
});
