// Every contract in shared/api answers a well-formed server response and
// refuses a broken one (UI-02). One row per route: the args the client sends,
// a response the server really gives (trimmed to what the schema checks),
// and a response that breaks the contract.
import { afterEach, describe, expect, it, vi } from "vitest";

import { botRoutes } from "../../shared/api/bots";
import { configRoutes } from "../../shared/api/config";
import { instanceRoutes } from "../../shared/api/instances";
import { mcpRoutes } from "../../shared/api/mcp";
import { roomRoutes } from "../../shared/api/rooms";
import { routineRoutes } from "../../shared/api/routines";
import { routingRoutes } from "../../shared/api/routing";
import { searchRoutes } from "../../shared/api/search";
import { settingsRoutes } from "../../shared/api/settings";
import { teamRoutes } from "../../shared/api/teams";
import { LEVELS } from "../../shared/routing";
import { ContractError, request } from "./api";

const answer = (body: unknown) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
afterEach(() => vi.unstubAllGlobals());

const CONFIG = {
  composio: { configured: false, mode: "unavailable" }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
  rooms: { turnTimeoutMinutes: 30 }, localVm: { mode: "shared", maxInstances: 1, idleTimeoutMinutes: 30 },
  profile: { name: "Desk", email: "" }, features: { skillAuthoring: false }, signIn: { admins: [], members: [] },
};
const BOT = { id: "bot-a", name: "Bot A", threadId: "thread-a", modelSelection: { instanceId: "engine-1", model: "model-m" } };
const GROUP = { id: "room-1", name: "Room", memberIds: ["bot-a"], threadId: "thread-r" };
const PER_LEVEL = <T,>(value: T) => Object.fromEntries(LEVELS.map((level) => [level, value]));
const POOL = { version: 1, entries: [], groups: PER_LEVEL([]), levelText: PER_LEVEL("words"), keepUpToDate: true, waiting: [], levelChanges: [], groupsBy: "hattera", draft: null, accounts: [] };
const ROLES = { roles: [], lead: { selection: null, backups: [], updatedAt: null } };
const THREAD = {
  threadId: "thread-t", title: "Export", kind: "task", status: "open", card: null, cardVersion: 0, sliceId: null,
  createdBy: null, createdAt: null, closedAt: null, closedBy: null, closeNote: null, recorded: false,
};
const HIT = { name: "Bot A", threadId: "thread-a", messageId: "m1", role: "user", kind: "text", at: 1, snippet: "hi", matchStart: 0, matchLength: 2, onActivePath: true };
const SHARE = { document: { format: "openmaus-package", version: 2 }, filename: "team.omp", redacted: [], skipped: [], summary: {} };

type Row = { name: string; call: () => Promise<unknown>; good: unknown; bad: unknown };
const rows: Row[] = [
  // ── routing spine (v2) ──
  { name: "engines", call: () => request(routingRoutes.engines), good: { engines: [] }, bad: { engines: [{ instanceId: "x" }] } },
  { name: "health", call: () => request(routingRoutes.health), good: { status: "not_started", start: { state: "off" }, failures: 0, firstFailureAt: null, lastFailureAt: null, lastOperation: null, lastKind: null, lastMessage: null, failingOperations: [], recoveredAt: null }, bad: { status: "fine" } },
  { name: "pool", call: () => request(routingRoutes.pool), good: POOL, bad: { ...POOL, version: "1" } },
  { name: "patch pool", call: () => request(routingRoutes.patchPool, { body: { version: 1 } }), good: POOL, bad: {} },
  { name: "check pool sign-in", call: () => request(routingRoutes.checkPoolAuth, { body: { instanceId: "e", model: "m" } }),
    good: { check: { outcome: "signed-in", detail: "answered", checkedAt: 1, automatic: false }, pool: POOL },
    bad: { check: { outcome: "maybe", detail: "", checkedAt: 1, automatic: false }, pool: POOL } },
  { name: "roles", call: () => request(routingRoutes.roles), good: ROLES, bad: { ...ROLES, lead: null } },
  { name: "patch roles", call: () => request(routingRoutes.patchRoles, { body: { roles: [] } }), good: ROLES, bad: { roles: [] } },
  { name: "runs", call: () => request(routingRoutes.runs), good: { runs: [] }, bad: { runs: null } },
  { name: "accept review", call: () => request(routingRoutes.acceptReview, { params: { runId: "r" }, body: { reason: "checked by hand" } }), good: { runId: "r", chainId: "r", accepted: true }, bad: { runId: "r", accepted: "yes" } },
  // A full report fixture lives in ModelRoutingSettings.test.ts, which goes through this contract.
  { name: "report", call: () => request(routingRoutes.report), good: null, bad: { window: {} } },
  { name: "room overrides", call: () => request(routingRoutes.roomOverrides, { params: { threadId: "t" } }), good: { threadId: "t", overrides: [] }, bad: { overrides: [] } },
  { name: "set room override", call: () => request(routingRoutes.setRoomOverride, { params: { threadId: "t", botId: "b" }, body: { selection: { instanceId: "e", model: "m" } } }), good: { threadId: "t", overrides: [] }, bad: { threadId: 1, overrides: [] } },
  { name: "clear room override", call: () => request(routingRoutes.clearRoomOverride, { params: { threadId: "t", botId: "b" } }), good: { threadId: "t", overrides: [] }, bad: {} },
  { name: "room threads", call: () => request(routingRoutes.roomThreads, { params: { groupId: "g" } }), good: { groupId: "g", threads: [THREAD] }, bad: { groupId: "g", threads: [{ ...THREAD, kind: "chore" }] } },
  { name: "create room thread", call: () => request(routingRoutes.createRoomThread, { params: { groupId: "g" }, body: { kind: "task", title: "x" } }), good: { thread: THREAD }, bad: { thread: {} } },
  { name: "edit card", call: () => request(routingRoutes.editRoomThreadCard, { params: { groupId: "g", threadId: "t" }, body: { card: { brief: "", doneCheck: "", openQuestions: [] } } }), good: { thread: THREAD }, bad: { thread: null } },
  { name: "close thread", call: () => request(routingRoutes.closeRoomThread, { params: { groupId: "g", threadId: "t" }, body: {} }), good: { thread: { ...THREAD, status: "closed" } }, bad: { thread: { ...THREAD, status: "done" } } },
  { name: "reopen thread", call: () => request(routingRoutes.reopenRoomThread, { params: { groupId: "g", threadId: "t" } }), good: { thread: THREAD }, bad: {} },
  { name: "grant rounds", call: () => request(routingRoutes.grantDiscussionRounds, { params: { groupId: "g", threadId: "t" } }), good: { discussion: { discussionId: "d", status: "open", roundsUsed: 1, budget: 6 } }, bad: { discussion: { status: "open" } } },
  // ── the most-called v1 routes ──
  { name: "get config", call: () => request(configRoutes.get), good: CONFIG, bad: { ...CONFIG, rooms: undefined } },
  { name: "put config", call: () => request(configRoutes.put, { body: { language: "" } }), good: CONFIG, bad: { ok: true } },
  { name: "patch config", call: () => request(configRoutes.patch, { body: { threads: { maxConcurrentPerBot: 2 } } }), good: CONFIG, bad: { ...CONFIG, vps: { configured: "no" } } },
  { name: "bots snapshot", call: () => request(botRoutes.snapshot, { query: { messages: 200 } }), good: { bots: [{ ...BOT, messages: [], tasks: [] }], botQueuedMessages: {}, sections: [], groups: [{ ...GROUP, messages: [] }], computerControl: { "bot-a": { held: false, helpReason: null } } }, bad: { bots: [BOT], botQueuedMessages: {}, sections: [], groups: [], computerControl: {} } },
  { name: "patch bot", call: () => request(botRoutes.patch, { params: { botId: "bot-a" }, body: { unread: true } }), good: { bot: BOT }, bad: { ok: true } },
  { name: "patch bot profile", call: () => request(botRoutes.patchProfile, { params: { botId: "bot-a" }, body: { name: "B" } }), good: { bot: BOT }, bad: { bot: { id: "bot-a" } } },
  { name: "bot skills", call: () => request(botRoutes.skills, { params: { botId: "bot-a" } }), good: { skills: [{ name: "s", description: "", enabled: true, source: "user", warnings: [] }], staged: [] }, bad: { skills: [{ name: "s" }], staged: [] } },
  { name: "bot defaults", call: () => request(botRoutes.defaults), good: { defaults: { profile: {} }, modelSelection: { instanceId: "e", model: "m" }, suggestedName: "Ada" }, bad: { defaults: {}, modelSelection: null, suggestedName: "Ada" } },
  { name: "computer control", call: () => request(botRoutes.computerControl, { params: { botId: "bot-a" }, body: { action: "take" } }), good: { held: true, helpReason: null, heldSinceMs: 1 }, bad: { held: "yes" } },
  { name: "computer provision", call: () => request(botRoutes.computerProvision, { params: { botId: "bot-a" }, body: {} }), good: { configured: true, ready: false, container: "missing", problem: null }, bad: { state: "booting" } },
  { name: "auth session", call: () => request(settingsRoutes.session), good: { kind: "loopback", scopes: ["admin"], environmentId: "env" }, bad: { kind: "guest", scopes: [] } },
  { name: "custom domain", call: () => request(settingsRoutes.customDomain), good: { publicUrl: null, customDomain: null, fallbackUrl: null, supported: false, appPort: 1, webhookPort: 2, serverIpv4: null }, bad: { publicUrl: null } },
  { name: "team export", call: () => request(teamRoutes.exportTeam, { body: { format: "package", version: 2, team: "room-1", skills: "all", includeMemory: false } }), good: { ...SHARE, choices: { skills: [] } }, bad: SHARE },
  { name: "confirm import setup", call: () => request(teamRoutes.confirmImportSetup, { params: { installId: "i-1" }, body: {} }),
    good: { bound: [{ botId: "b", roleId: "builder", replaced: [] }], skillsOn: [], folders: [], leadRaised: false }, bad: { bound: [], skillsOn: [], folders: [] } },
  { name: "preset export", call: () => request(teamRoutes.exportPreset, { body: { format: "package", version: 2, kind: "library" } }), good: SHARE, bad: { ...SHARE, filename: null } },
  { name: "search", call: () => request(searchRoutes.search, { query: { q: "hi" } }), good: { hits: [HIT] }, bad: { hits: [{ ...HIT, at: "now" }] } },
  { name: "patch group", call: () => request(roomRoutes.patchGroup, { params: { groupId: "room-1" }, body: { name: "R" } }), good: { group: GROUP }, bad: { group: { id: "room-1" } } },
  { name: "room approval mode", call: () => request(roomRoutes.setApprovalMode, { params: { groupId: "room-1" }, body: { mode: "auto" } }),
    good: { group: { ...GROUP, approvalMode: "auto", memberApproval: [{ botId: "bot-a", mode: "auto", stepDown: null }] } },
    bad: { group: { ...GROUP, approvalMode: "auto", memberApproval: [{ botId: "bot-a", mode: "auto", stepDown: "no-reason" }] } } },
  { name: "respond", call: () => request(roomRoutes.respond, { params: { threadId: "t" }, body: { requestId: "r", behavior: "allow" } }), good: { ok: true, outcome: "allowed-once" }, bad: { ok: true, outcome: "maybe" } },
  { name: "mcp servers", call: () => request(mcpRoutes.list), good: { servers: [{ name: "fs", command: "x", args: [], envKeys: [], enabled: true }] }, bad: { servers: [{ name: "fs" }] } },
  { name: "mcp enable", call: () => request(mcpRoutes.setEnabled, { params: { name: "fs" }, body: { enabled: false } }), good: { servers: [] }, bad: {} },
  { name: "mcp new bots", call: () => request(mcpRoutes.setNewBots, { params: { name: "fs" }, body: { newBots: true } }), good: { servers: [] }, bad: {} },
  { name: "mcp add", call: () => request(mcpRoutes.add, { body: { name: "docs", type: "http", url: "https://mcp.example/mcp", enabled: false, bots: "all" } }), good: { servers: [] }, bad: {} },
  { name: "mcp change", call: () => request(mcpRoutes.change, { params: { name: "docs" }, body: { type: "http", url: "https://mcp.example/mcp", enabled: false } }), good: { servers: [] }, bad: {} },
  { name: "mcp sign-out", call: () => request(mcpRoutes.signOut, { params: { name: "docs" } }), good: { servers: [] }, bad: {} },
  { name: "mcp test", call: () => request(mcpRoutes.test, { params: { name: "docs" } }), good: { ok: false, error: "no", auth: "required" }, bad: { tools: [] } },
  { name: "routines", call: () => request(routineRoutes.list, { query: { from: 1, to: 2 } }), good: { routines: [{ id: "r", name: "R", botId: "b", schedule: {}, enabled: true }], runs: [] }, bad: { routines: [] } },
  { name: "patch routine", call: () => request(routineRoutes.patch, { params: { id: "r" }, body: { enabled: false } }), good: { routine: { id: "r", name: "R", botId: "b", schedule: {}, enabled: false } }, bad: { routine: null } },
  { name: "instances", call: () => request(instanceRoutes.list), good: { instances: [{ instanceId: "e", driverKind: "k", displayName: "E", snapshot: { state: "available" }, models: { default: "m", options: [{ id: "m", label: "M" }] } }] }, bad: { instances: [{ instanceId: "e" }] } },
];

describe("route contracts", () => {
  it.each(rows.filter((row) => row.good !== null))("$name accepts what the server sends", async ({ call, good }) => {
    answer(good);
    await expect(call()).resolves.toEqual(good);
  });

  it.each(rows)("$name refuses a broken response", async ({ call, bad }) => {
    answer(bad);
    await expect(call()).rejects.toBeInstanceOf(ContractError);
  });
});

// GET /api/config to a session that is not an administrator is trimmed by
// server/runtime.ts configForAccess: values, never sections. PUT and PATCH
// need the admin scope, so only GET (and the member's live frames, see
// src/state/live-frames.test.ts) ever carry this view.
describe("a member's trimmed config", () => {
  const ADMIN = {
    ...CONFIG,
    profile: { name: "Desk", email: "desk@example.test", aboutMe: "Runs the desk" },
    edition: { edition: "enterprise", features: ["budgets"], license: { expiresAt: "2027-01-01", expiresInDays: 20 } },
    browserProfiles: [{ id: "work", name: "Work", partitionId: "persist:work" }],
    signIn: { admins: ["desk@example.test"], members: ["ada@example.test"] },
    vps: { configured: true, sshAlias: "homelab" },
    opencodeGo: { configured: true, providerKeys: ["groq"] },
    membership: { authority: "local", pairingCodes: true },
  };
  const MEMBER = {
    ...ADMIN,
    profile: { name: "Desk", email: "" },
    edition: { edition: "enterprise", features: ["budgets"] },
    browserProfiles: [{ id: "work", name: "Work" }],
    signIn: { admins: [], members: [] },
    vps: { configured: true, sshAlias: "" },
    opencodeGo: { configured: true, providerKeys: [] },
  };

  it.each([["admin", ADMIN], ["member", MEMBER]])("GET accepts the %s view as it comes", async (_who, body) => {
    answer(body);
    await expect(request(configRoutes.get)).resolves.toEqual(body);
  });

  it("refuses a membership the UI cannot read", async () => {
    answer({ ...MEMBER, membership: { authority: "admin-portal", pairingCodes: true } });
    await expect(request(configRoutes.get)).rejects.toBeInstanceOf(ContractError);
  });
});
