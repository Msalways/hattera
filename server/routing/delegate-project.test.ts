// The delegate route's project checks, on a real routing spine
// (rnd/project-scope-plan.md 4.1, 4.3): the lead's project is resolved by id
// or name and stored as the id, an unknown one is refused, and a run is
// never linked to a run of another project. route_preview refuses the same
// links. Projects and workspaces are registry rows only: no repository is
// needed, because every refusal comes before a workspace is made.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { UNKNOWN_AUTH, type EngineCapability, type PoolEntry } from "../../shared/routing.ts";
import type { BotRecord } from "../store.ts";
import { createDelegateInternal } from "./delegate-internal.ts";
import type { DelegatedResult } from "./delegate.ts";
import { UNKNOWN_HEADROOM, type RouterWorld } from "./router.ts";
import type { NewRun } from "./runs.ts";
import { startRoutingSpine, stopRoutingSpine, type RoutingSpine } from "./spine.ts";

afterEach(() => stopRoutingSpine());

const ALPHA = `01J${"A".repeat(23)}`;
const BETA = `01J${"B".repeat(23)}`;
const LEAD = "lead-bot";
const LEAD_THREAD = "lead-thread";

const ENTRY: PoolEntry = {
  instanceId: "acct-a", model: "a-mid", variant: "", vendor: "vendor-a", vendorSource: "engine", tier: "standard", tierSource: "owner", tierBasis: "owner", check: false,
  status: "in_pool", place: "host", addedAt: 1, addedReason: "seed", updatedAt: 1, available: true, unavailableReason: null, auth: null, admittedByRule: null,
  priceChange: null, modelChange: null,
};
const CAPABILITY: EngineCapability = {
  instanceId: "acct-a", driverKind: "acct-a-driver", vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null, effortLevels: null,
  variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true, contextWindow: null, agentsMcp: true,
  oneShot: null, place: "host", provenance: {},
};
const WORLD: RouterWorld = {
  pool: { version: 1, tiers: ["economy", "standard", "premium"], entries: [ENTRY] }, engines: [CAPABILITY],
  models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false, auth: UNKNOWN_AUTH }),
  quota: UNKNOWN_HEADROOM, now: 1_800_000_000_000,
};
const DONE: DelegatedResult = { status: "done", summary: "built", artifacts: ["src/a.ts"], openQuestions: [], proposedSplit: [] };

/** A registered project with one component, and a workspace in it, as
 * registry rows. */
function register(spine: RoutingSpine, id: string, name: string): string {
  const db = spine.hdb.db;
  db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, 1)").run(id, name);
  db.prepare("INSERT INTO project_components (project_id, component_id, git_dir_name, default_branch, commands_json, created_at, updated_at) VALUES (?, 'app', '.git', 'main', '[]', 1, 1)").run(id);
  const workspace = `ws-${name}`;
  db.prepare(`INSERT INTO workspaces (id, project_id, component_id, kind, purpose, branch, state, path_rel, place_id, slice_key, created_at, updated_at)
    VALUES (?, ?, 'app', 'git', 'slice', ?, 'ready', ?, 'host', ?, 1, 1)`).run(workspace, id, `hattera/${name}`, `wt/${name}`, name);
  return workspace;
}

let threads = 0;
function setUp() {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-delegate-project-")), appVersion: "9.9.9" });
  const workspaces = { alpha: register(spine, ALPHA, "alpha"), beta: register(spine, BETA, "beta") };
  const deps = {
    spine: () => spine, world: async () => WORLD, roles: (found: RoutingSpine) => found.roles.list({ chiefBotIds: [] }), owner: () => ({}), threadSenders: () => [],
    leadSelection: () => undefined, runApprovalMode: () => undefined, roomThreads: { records: () => null, roomOfThread: () => null }, leadBots: () => [LEAD],
    maxDepth: 2, maxThreadsOpened: 50, bot: (id: string) => ({ id, name: id }), handoffRefusal: () => null, freeSlots: () => 9,
    engineFacts: () => ({ effortLevels: null, variants: [] }), live: () => true, canSubmit: () => true, origin: () => null, approvalRequired: () => false,
    askingTurn: (caller: { asking?: string }) => caller.asking ?? null,
    openQueuedHandoff: () => ({ ok: false, error: "unused" }), queueChanged: () => undefined,
    openHandoff: (_caller: unknown, _from: unknown, _thread: string, _owner: unknown, target: BotRecord, options: { onThreadCreated(task: { threadId: string }): void; message(task: { threadId: string }): string }) => {
      const task = { threadId: `worker-thread-${++threads}` };
      options.onThreadCreated(task);
      options.message(task);
      return { status: 201, body: { delegationId: `d-${threads}`, threadId: task.threadId, botName: target.name } };
    },
  };
  const handle = createDelegateInternal(deps as never);
  // The engine turn the lead's delegate call came in.
  let asking: string | undefined = "turn-1";
  const caller = () => ({ threadId: LEAD_THREAD, depth: 0, openedThreads: 0, ...(asking ? { asking } : {}) });
  const lead = { id: LEAD, name: "Lead" } as BotRecord;
  const delegate = async (body: Record<string, unknown>) => (await handle("POST", "/api/internal/delegate", async () => ({
    title: "T", brief: { goal: "g", doneCheck: "d" }, toBotId: "worker", selection: { instanceId: "acct-a", model: "a-mid" }, ...body,
  }), caller(), lead))!;
  const preview = async (body: Record<string, unknown>) => (await handle("POST", "/api/internal/route-preview", async () => ({ role: "builder", ...body }), caller(), lead))!;
  /** An ended run of the lead's in `project`, delivered or cancelled. */
  const ended = (project: string | null, delivered: boolean, overrides: Partial<NewRun> = {}) => {
    const run = spine.runs.create({ kind: "delegation", requested: { instanceId: "acct-a", model: "a-mid" }, selectionSource: "lead", roleId: "builder", botId: "worker",
      threadId: `old-${++threads}`, sessionKey: `old-${threads}`, requester: { botId: LEAD, threadId: "yesterday" }, ...(project ? { project } : {}), ...overrides });
    spine.runs.transition(run.id, "running");
    spine.runs.transition(run.id, delivered ? "succeeded" : "cancelled", delivered ? { result: DONE } : {});
    return run;
  };
  return { spine, workspaces, delegate, preview, ended, answering: (message: string | undefined) => { asking = message; } };
}

describe("delegate resolves the run's project (4.1)", () => {
  it("stores a project named by name as its id, and labels the reply", async () => {
    const { spine, delegate } = setUp();
    const reply = await delegate({ project: "alpha" });
    expect(reply.status).toBe(201);
    expect(spine.runs.project(String(reply.body.runId))).toBe(ALPHA);
    expect(spine.hdb.db.prepare("SELECT project FROM run_project WHERE run_id = ?").get(String(reply.body.runId))).toEqual({ project: ALPHA });
    expect(reply.body.project).toBe("project: alpha (this thread's project)");
    const byId = await delegate({ project: BETA });
    expect(spine.runs.project(String(byId.body.runId))).toBe(BETA);
  });

  it("keeps the engine turn the delegate call came in, and none when it is unknown (4.5)", async () => {
    const { spine, delegate, answering } = setUp();
    const asked = await delegate({ project: "alpha" });
    answering(undefined);
    const unasked = await delegate({ project: "alpha" });
    const turnOf = (runId: unknown) => (spine.hdb.db.prepare("SELECT requester_turn_id AS id FROM runs WHERE id = ?").get(String(runId)) as { id: string | null }).id;
    expect(turnOf(asked.body.runId)).toBe("turn-1");
    expect(turnOf(unasked.body.runId)).toBeNull();
    expect(spine.runs.threadRunProjects(LEAD_THREAD).map((run) => run.askedIn).sort()).toEqual(["turn-1", null].sort());
  });

  it("refuses an unknown project (404) with the registered projects, personal:* included, and opens no run", async () => {
    const { spine, delegate } = setUp();
    for (const project of ["gamma", "personal:*"]) {
      const reply = await delegate({ project });
      expect(reply.status).toBe(404);
      expect(reply.body.error).toBe(`there is no project ${project}; the registered projects are alpha (${ALPHA}), beta (${BETA})`);
    }
    expect(spine.runs.list({ kind: "delegation" })).toEqual([]);
  });

  it("refuses a workspace in another project than the run's (409)", async () => {
    const { spine, workspaces, delegate } = setUp();
    const byId = await delegate({ project: "alpha", workspace: { workspaceId: workspaces.beta } });
    expect(byId).toMatchObject({ status: 409, body: { error: "project alpha is not the project of the workspace the run works in (beta)" } });
    const byName = await delegate({ project: "alpha", workspace: { project: "beta", purpose: "slice", sliceKey: "s1" } });
    expect(byName).toMatchObject({ status: 409, body: { error: "project alpha is not the project of the workspace the run works in (beta)" } });
    expect(spine.runs.list({ kind: "delegation" })).toEqual([]);
  });
});

describe("delegate refuses links across projects (4.3)", () => {
  it("refuses previous_run, related_run and fixes_related in another project (409), naming both", async () => {
    const { spine, delegate, ended } = setUp();
    const cancelled = ended(ALPHA, false);
    const delivered = ended(ALPHA, true);
    const redo = await delegate({ project: "beta", previousRun: cancelled.id });
    expect(redo).toMatchObject({ status: 409, body: { error: expect.stringMatching(new RegExp(`^previous_run ${cancelled.id} is in project alpha, and this work is in project beta`)) } });
    const related = await delegate({ project: "beta", relatedRun: delivered.id });
    expect(related).toMatchObject({ status: 409, body: { error: expect.stringMatching(new RegExp(`^related_run ${delivered.id} is in project alpha, and this work is in project beta`)) } });
    const fix = await delegate({ project: "beta", relatedRun: delivered.id, fixesRelated: true });
    expect(fix).toMatchObject({ status: 409, body: { error: expect.stringMatching(new RegExp(`^related_run \\(fixes_related\\) ${delivered.id} is in project alpha, and this work is in project beta`)) } });
    // A workspace's project counts as the run's own.
    const inWorkspace = await delegate({ relatedRun: delivered.id, workspace: { project: "beta", purpose: "slice", sliceKey: "s2" } });
    expect(inWorkspace).toMatchObject({ status: 409, body: { error: expect.stringContaining("is in project alpha, and this work is in project beta") } });
    expect(spine.runs.list({ kind: "delegation" }).map((run) => run.id)).toEqual([cancelled.id, delivered.id]);
  });

  it("allows a link in the same project, and a run with no project takes its redone or related run's project", async () => {
    const { spine, delegate, ended } = setUp();
    const delivered = ended(ALPHA, true);
    const same = await delegate({ project: "alpha", relatedRun: delivered.id });
    expect(same.status).toBe(201);
    const related = await delegate({ relatedRun: delivered.id });
    expect(spine.runs.project(String(related.body.runId))).toBe(ALPHA);
    const fix = await delegate({ relatedRun: delivered.id, fixesRelated: true });
    expect(spine.runs.project(String(fix.body.runId))).toBe(ALPHA);
    const redo = await delegate({ previousRun: ended(BETA, false).id });
    expect(spine.runs.project(String(redo.body.runId))).toBe(BETA);
  });

  it("allows a link only where the old run truly has no project", async () => {
    const { spine, delegate, ended } = setUp();
    const loose = ended(null, true);
    const reply = await delegate({ project: "beta", relatedRun: loose.id });
    expect(reply.status).toBe(201);
    expect(spine.runs.project(String(reply.body.runId))).toBe(BETA);
    // A run from before 0072 that worked in a workspace is in its project.
    const old = ended(null, true, { workspaceId: `ws-alpha` });
    expect(spine.runs.project(old.id)).toBe(ALPHA);
    expect((await delegate({ project: "beta", relatedRun: old.id })).status).toBe(409);
  });

  it("route_preview refuses the same links, and an unknown project", async () => {
    const { preview, ended } = setUp();
    const delivered = ended(ALPHA, true);
    expect(await preview({ project: "beta", relatedRun: delivered.id })).toMatchObject({ status: 409, body: { error: expect.stringContaining("is in project alpha, and this work is in project beta") } });
    expect(await preview({ project: "gamma", relatedRun: delivered.id })).toMatchObject({ status: 404 });
  });
});

describe("a check the lead asks for is never given to the work's maker", () => {
  const check = { role: "verifier", toBotId: undefined, selection: undefined };
  const bindVerifier = (spine: RoutingSpine, bots: string[]) => void spine.roles.patchRoles([{ roleId: "verifier", bots }], { tiers: spine.pool.tiers(), botExists: () => true });

  it("refuses the teammate that did the work, by name or by role, saying what to do", async () => {
    const { spine, delegate, ended } = setUp();
    const built = ended(null, true);
    expect(await delegate({ ...check, toBotId: "worker", relatedRun: built.id })).toMatchObject({ status: 409, body: { error: expect.stringContaining("nobody checks their own work") } });
    bindVerifier(spine, ["worker"]);
    expect(await delegate({ ...check, relatedRun: built.id })).toMatchObject({ status: 409, body: { error: expect.stringContaining("nobody checks their own work") } });
    // The same teammate may still build on that work.
    expect((await delegate({ toBotId: "worker", role: "builder", relatedRun: built.id })).status).toBe(201);
  });

  it("refuses the model that did the work", async () => {
    const { spine, delegate, ended } = setUp();
    const built = ended(null, true);
    bindVerifier(spine, ["checker"]);
    expect(await delegate({ ...check, relatedRun: built.id })).toMatchObject({ status: 409, body: { error: expect.stringContaining("The model that did the work never checks it.") } });
  });
});
