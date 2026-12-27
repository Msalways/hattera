// P2-18 acceptance tests: the core workspace record and its writer lease,
// over a real hattera.db in a temporary data folder. The core knows nothing
// about git, so these tests make no repository: the project component the
// workspace belongs to is a plain row.
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import type { RequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { createWorkspaceRoutes } from "../routes/workspaces.ts";
import { createOutbox } from "../routing/outbox.ts";
import { reconcile } from "../routing/reconcile.ts";
import { createTimerService } from "../routing/timers.ts";
import { createRunStore, runHasEnded, type RunStore } from "../routing/runs.ts";
import { createGitKind } from "./git-kind.ts";
import { createJanitor } from "./janitor.ts";
import { createProjectStore } from "./projects.ts";
import { createRunLeases } from "./run-leases.ts";
import { createWorkspaceStore, DEFAULT_LEASE_TTL_MS, type WorkspaceStore } from "./workspaces.ts";

const opened: Hdb[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

let clock = 1_000_000;
const now = () => clock;

/** The boot reconciler (P2-11) over a reopened store: it ends the runs an
 * earlier boot left unfinished. */
function bootReconcile({ hdb, runs }: { hdb: Hdb; runs: RunStore }) {
  const timers = createTimerService(hdb, { now });
  return reconcile({ db: hdb.db, runs, timers, outbox: createOutbox(hdb, timers, { now }), now }).interrupted;
}

function open(dataDir = mkdtempSync(join(tmpdir(), "omb-workspaces-"))) {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
  opened.push(hdb);
  const runs = createRunStore(hdb, now);
  return { hdb, runs, workspaces: createWorkspaceStore(hdb, runHasEnded(runs), now), dataDir };
}

function seedComponent(hdb: Hdb): void {
  hdb.db.prepare("INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('01PROJECT0000000000000000A', 'hattera', 1)").run();
  hdb.db.prepare(`INSERT OR IGNORE INTO project_components (project_id, component_id, git_dir_name, default_branch, integration_branch, commands_json,
    commit_name, commit_email, created_at, updated_at) VALUES ('01PROJECT0000000000000000A', 'app', '.pgit', 'main', NULL, '[]', NULL, NULL, 1, 1)`).run();
}

function slice(workspaces: WorkspaceStore, hdb: Hdb, pathRel = "hattera/ws-1") {
  seedComponent(hdb);
  return workspaces.create({ projectId: "01PROJECT0000000000000000A", componentId: "app", kind: "test_kind", purpose: "slice", pathRel, branch: "v2/p2-99-x" });
}

let sessions = 0;
const writerRun = (runs: RunStore) => runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead",
  roleId: "builder", botId: "bot-1", threadId: `t-${++sessions}`, sessionKey: `s-${sessions}` });

describe("workspace record and writer lease (P2-18)", () => {
  it("two writer runs on one workspace: the second waits, and starts when the first ends", () => {
    const { hdb, runs, workspaces } = open();
    const workspace = slice(workspaces, hdb);
    const first = writerRun(runs);
    const second = writerRun(runs);
    expect(workspaces.takeForRun(workspace.id, first.id)).toMatchObject({ granted: true, lease: { holder: `run:${first.id}`, expiresAt: clock + DEFAULT_LEASE_TTL_MS } });
    expect(workspaces.takeForRun(workspace.id, second.id)).toEqual({ granted: false, heldBy: `run:${first.id}`, position: 1 });
    // Asking again keeps its place, once.
    expect(workspaces.takeForRun(workspace.id, second.id)).toEqual({ granted: false, heldBy: `run:${first.id}`, position: 1 });
    expect(workspaces.release(workspace.id, first.id, "run succeeded")).toEqual({ start: second.id, pause: null });
    expect(workspaces.lease(workspace.id)).toMatchObject({ holder: `run:${second.id}`, waiting: [] });
    expect(workspaces.history(workspace.id).map((entry) => [entry.event, entry.holder])).toEqual([
      ["granted", `run:${first.id}`], ["queued", `run:${second.id}`], ["released", `run:${first.id}`], ["granted", `run:${second.id}`],
    ]);
  });

  it("a holder whose run ended without releasing is reclaimed, and an ended waiter loses its place", () => {
    const { hdb, runs, workspaces } = open();
    const workspace = slice(workspaces, hdb);
    const [holder, gone, next] = [writerRun(runs), writerRun(runs), writerRun(runs)];
    workspaces.takeForRun(workspace.id, holder.id);
    workspaces.takeForRun(workspace.id, gone.id);
    runs.transition(holder.id, "running");
    runs.transition(holder.id, "failed", { failureClass: "engine_error" });
    runs.transition(gone.id, "cancelled");
    expect(workspaces.takeForRun(workspace.id, next.id)).toMatchObject({ granted: true, lease: { holder: `run:${next.id}` } });
    expect(workspaces.history(workspace.id).map((entry) => entry.event)).toEqual(["granted", "queued", "reclaimed", "left_queue", "granted"]);
    expect(() => workspaces.takeForRun(workspace.id, holder.id)).toThrow(/has ended/);
  });

  it("a run that crashes: the boot reconciler releases its lease and hands it to a live waiter", () => {
    const first = open();
    const workspace = slice(first.workspaces, first.hdb);
    const holder = writerRun(first.runs);
    first.runs.transition(holder.id, "running");
    first.workspaces.takeForRun(workspace.id, holder.id);
    first.hdb.close();
    // Restart: the run store's boot pass marks the holder interrupted.
    const after = open(first.dataDir);
    expect(bootReconcile(after).map((run) => run.id)).toEqual([holder.id]);
    const waiter = writerRun(after.runs);
    after.hdb.db.prepare("INSERT INTO workspace_lease_waiters (workspace_id, run_id, since, seq) VALUES (?, ?, ?, 1)").run(workspace.id, waiter.id, clock);
    expect(after.workspaces.reconcile()).toEqual([{ workspaceId: workspace.id, endedRunId: holder.id, outcome: { start: waiter.id, pause: null } }]);
    expect(after.workspaces.lease(workspace.id)?.holder).toBe(`run:${waiter.id}`);
    expect(after.workspaces.reconcile()).toEqual([]);
  });

  it("the owner takes the lease while a run holds it: the run is to pause, and gets the lease back first when the owner releases", () => {
    const { hdb, runs, workspaces } = open();
    const workspace = slice(workspaces, hdb);
    const holder = writerRun(runs);
    const waiter = writerRun(runs);
    workspaces.takeForRun(workspace.id, holder.id);
    expect(workspaces.ownerTake(workspace.id)).toEqual({ start: null, pause: holder.id });
    expect(workspaces.lease(workspace.id)).toMatchObject({ holder: "owner", pausedRunId: holder.id, expiresAt: null });
    expect(workspaces.takeForRun(workspace.id, waiter.id)).toEqual({ granted: false, heldBy: "owner", position: 1 });
    expect(workspaces.ownerRelease(workspace.id)).toEqual({ start: holder.id, pause: null });
    expect(workspaces.lease(workspace.id)).toMatchObject({ holder: `run:${holder.id}`, waiting: [waiter.id] });
    // Taking a free lease pauses nobody; releasing it hands it to the waiter.
    workspaces.release(workspace.id, holder.id, "done");
    workspaces.release(workspace.id, waiter.id, "done");
    expect(workspaces.ownerTake(workspace.id)).toEqual({ start: null, pause: null });
    expect(() => workspaces.renew(workspace.id, waiter.id)).toThrow(/does not hold/);
  });

  it("a run lease past its expiry is released and handed on", () => {
    const { hdb, runs, workspaces } = open();
    const workspace = slice(workspaces, hdb);
    const [holder, waiter] = [writerRun(runs), writerRun(runs)];
    workspaces.takeForRun(workspace.id, holder.id, { ttlMs: 60_000 });
    workspaces.takeForRun(workspace.id, waiter.id);
    clock += 30_000;
    expect(workspaces.expireDue()).toEqual([]);
    workspaces.renew(workspace.id, holder.id, { ttlMs: 60_000 });
    clock += 59_000;
    expect(workspaces.expireDue()).toEqual([]);
    clock += 1_000;
    expect(workspaces.expireDue()).toEqual([{ workspaceId: workspace.id, expiredRunId: holder.id, outcome: { start: waiter.id, pause: null } }]);
  });

  it("lease history rejects updates and deletes; at most one holder row per workspace", () => {
    const { hdb, runs, workspaces } = open();
    const workspace = slice(workspaces, hdb);
    const run = writerRun(runs);
    workspaces.takeForRun(workspace.id, run.id);
    expect(() => hdb.db.prepare("UPDATE workspace_lease_events SET holder = 'owner'").run()).toThrow(/append-only/);
    expect(() => hdb.db.prepare("DELETE FROM workspace_lease_events").run()).toThrow(/append-only/);
    expect(() => hdb.db.prepare("INSERT INTO workspace_lease_holders (workspace_id, holder_kind, since) VALUES (?, 'owner', 1)").run(workspace.id)).toThrow(/UNIQUE|PRIMARY/);
  });

  it("keeps paths relative to the workspace root and gives a review checkout no writer lease", () => {
    const { hdb, runs, workspaces } = open();
    seedComponent(hdb);
    const base = { projectId: "01PROJECT0000000000000000A", componentId: "app", kind: "test_kind", purpose: "slice" as const };
    for (const pathRel of ["/abs/ws", "../up", "C:\\ws", ""]) expect(() => workspaces.create({ ...base, pathRel })).toThrow(/relative/);
    const review = workspaces.create({ ...base, purpose: "review", pathRel: "hattera/review-1" });
    expect(review).toMatchObject({ state: "creating", pathRel: "hattera/review-1", placeId: "host", headSha: null });
    expect(() => workspaces.takeForRun(review.id, writerRun(runs).id)).toThrow(/is a review checkout/);
    expect(workspaces.setState(review.id, "kept", "uncommitted changes")).toMatchObject({ state: "kept", stateReason: "uncommitted changes" });
  });

  it("static: the core module and what it imports know nothing about git or processes", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const seen = new Set<string>();
    const offending: string[] = [];
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const source = readFileSync(file, "utf8");
      for (const [, spec] of source.matchAll(/^import[^"']*["']([^"']+)["']/gm)) {
        if (/git|child_process|packs?\//i.test(spec!)) offending.push(`${file}: ${spec}`);
        if (spec!.startsWith(".")) visit(resolve(dirname(file), spec!));
      }
    };
    visit(join(here, "workspaces.ts"));
    expect(offending).toEqual([]);
    expect(seen.size).toBeGreaterThan(1);
  });
});

describe("workspace lease routes (P2-18)", () => {
  async function serve(scopes: RequestAuth["scopes"] = ["admin"]) {
    const { hdb, runs, workspaces, dataDir } = open();
    const leases = createRunLeases({ db: hdb.db, runs, workspaces, granted: () => {} });
    const root = mkdtempSync(join(tmpdir(), "omb-workspaces-root-"));
    const projects = createProjectStore(hdb);
    const timers = createTimerService(hdb, { now });
    const janitor = createJanitor({ projects, workspaces, gitKind: createGitKind({ projects, workspaces, root, hooksFolder: join(dataDir, "git-no-hooks"), ownGitFolder: join(dataDir, "git-own"), manifestDir: join(dataDir, "review-manifests"), instanceId: "test-instance", sandboxedSetup: null, ownerSetup: null }), runs, root, outbox: createOutbox(hdb, timers, { now }) });
    const routes = [createWorkspaceRoutes({ spine: () => ({ workspaces, leases, janitor }), fromBot: (req: IncomingMessage) => Boolean(req.headers.authorization) })];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes } as RequestAuth, json, readBody });
      if (!handled) json(res, 404, {});
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hdb, runs, workspaces };
  }
  const post = (base: string, path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("lets the owner take the lease, pausing the run mid-turn after it, release it, and refuses bots", async () => {
    const { base, hdb, runs, workspaces } = await serve();
    const workspace = slice(workspaces, hdb);
    const run = writerRun(runs);
    runs.transition(run.id, "running");
    workspaces.takeForRun(workspace.id, run.id);
    const taken = await post(base, `/api/workspaces/${workspace.id}/lease`, { action: "take" });
    expect([taken.status, await taken.json()]).toEqual([200, expect.objectContaining({ paused: run.id, afterTurn: true, lease: expect.objectContaining({ holder: "owner" }) })]);
    const handed = await post(base, `/api/workspaces/${workspace.id}/lease`, { action: "release" });
    expect(await handed.json()).toMatchObject({ handedTo: run.id, lease: { holder: `run:${run.id}` } });
    workspaces.release(workspace.id, run.id, "done");
    expect((await post(base, `/api/workspaces/${workspace.id}/lease`, { action: "take" })).status).toBe(200);
    const listed = await (await fetch(`${base}/api/workspaces`)).json() as { workspaces: { lease: { holder: string } | null }[] };
    expect(listed.workspaces[0]!.lease?.holder).toBe("owner");
    expect((await post(base, `/api/workspaces/${workspace.id}/lease`, { action: "release" })).status).toBe(200);
    expect(workspaces.lease(workspace.id)).toBeNull();
    expect((await post(base, `/api/workspaces/${workspace.id}/lease`, { action: "release" })).status).toBe(409);
    expect((await post(base, `/api/workspaces/${workspace.id}/lease`, { action: "take" }, { authorization: "Bearer bot" })).status).toBe(403);
  });

  it("refuses a client session", async () => {
    const { base } = await serve(["client"]);
    expect((await fetch(`${base}/api/workspaces`)).status).toBe(403);
  });
});
