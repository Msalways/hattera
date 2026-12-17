// P2-18 acceptance tests, run side: waiting(lease) without a capacity slot,
// release at a run's final transition, paused_by_human when the owner takes
// the lease, and the boot path. A real hattera.db in a temporary folder; no
// repository (the core knows nothing about git).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { openHdb, type Hdb } from "../hdb/open.ts";
import { createOutbox } from "../routing/outbox.ts";
import { reconcile } from "../routing/reconcile.ts";
import { createTimerService } from "../routing/timers.ts";
import { createRunStore, runHasEnded, type RunStore } from "../routing/runs.ts";
import { createRunLeases, type RunLeases } from "./run-leases.ts";
import { createWorkspaceStore, type WorkspaceStore } from "./workspaces.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

let clock = 2_000_000;
const now = () => clock;
const settled = () => new Promise<void>((done) => setTimeout(done, 0));

/** The stores wired as the spine wires them, with a dispatcher that starts
 * each run handed the lease. */
/** The boot reconciler (P2-11) over a reopened store: it ends the runs an
 * earlier boot left unfinished. */
function bootReconcile({ hdb, runs }: { hdb: Hdb; runs: RunStore }) {
  const timers = createTimerService(hdb, { now });
  return reconcile({ db: hdb.db, runs, timers, outbox: createOutbox(hdb, timers, { now }), now }).interrupted;
}

function open(dataDir = mkdtempSync(join(tmpdir(), "omb-run-leases-"))) {
  const hdb = openHdb({ dataDir, appVersion: "9.9.9" });
  opened.push(hdb);
  let leases: RunLeases | null = null;
  const runs: RunStore = createRunStore(hdb, now, { ended: (run) => leases?.runEnded(run) });
  const workspaces: WorkspaceStore = createWorkspaceStore(hdb, runHasEnded(runs), now);
  const granted: string[] = [];
  leases = createRunLeases({ db: hdb.db, runs, workspaces, granted: (runId) => {
    granted.push(runId);
    runs.transition(runId, "running");
  } });
  return { hdb, runs, workspaces, leases, granted, dataDir };
}

function workspaceIn(hdb: Hdb, workspaces: WorkspaceStore): string {
  hdb.db.prepare("INSERT OR IGNORE INTO projects (id, name, created_at) VALUES ('01PROJECT0000000000000000A', 'hattera', 1)").run();
  hdb.db.prepare(`INSERT OR IGNORE INTO project_components (project_id, component_id, git_dir_name, default_branch, integration_branch, commands_json,
    commit_name, commit_email, created_at, updated_at) VALUES ('01PROJECT0000000000000000A', 'app', '.pgit', 'main', NULL, '[]', NULL, NULL, 1, 1)`).run();
  return workspaces.create({ projectId: "01PROJECT0000000000000000A", componentId: "app", kind: "test_kind", purpose: "slice", pathRel: `hattera/ws-${++made}` }).id;
}

let made = 0;
let sessions = 0;
const run = (runs: RunStore, workspaceId: string, roleId = "builder") => runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" },
  selectionSource: "lead", roleId, botId: "bot-1", threadId: `t-${++sessions}`, sessionKey: `s-${sessions}`, workspaceId });

describe("runs and the workspace lease (P2-18)", () => {
  it("two writer runs: the second waits as waiting(lease) with no capacity slot, and starts when the first ends", async () => {
    const { hdb, runs, workspaces, leases, granted } = open();
    const workspaceId = workspaceIn(hdb, workspaces);
    const first = run(runs, workspaceId);
    const second = run(runs, workspaceId);
    expect(runs.get(first.id)?.workspaceId).toBe(workspaceId);
    expect(leases.begin(first.id)).toEqual({ granted: true });
    runs.transition(first.id, "running");
    expect(leases.begin(second.id)).toEqual({ granted: false, heldBy: `run:${first.id}`, position: 1 });
    expect(runs.get(second.id)).toMatchObject({ status: "waiting", waitKind: "lease" });
    // Capacity (P1-22) counts running sessions only.
    expect(runs.runningSessions("bot-1")).toEqual([first.sessionKey]);

    runs.transition(first.id, "succeeded", { result: { ok: true } });
    // Released in the final transition's own transaction.
    expect(workspaces.lease(workspaceId)?.holder).toBe(`run:${second.id}`);
    expect(granted).toEqual([]);
    await settled();
    expect(granted).toEqual([second.id]);
    expect(runs.get(second.id)?.status).toBe("running");
    // Its first turn is an initial one, though it waited before it.
    expect(runs.segments.list(second.id).map((segment) => segment.reason)).toEqual(["initial"]);
  });

  it("a final transition that rolls back keeps the lease where it was", async () => {
    const { hdb, runs, workspaces, leases, granted } = open();
    const workspaceId = workspaceIn(hdb, workspaces);
    const [holder, waiter] = [run(runs, workspaceId), run(runs, workspaceId)];
    leases.begin(holder.id);
    runs.transition(holder.id, "running");
    leases.begin(waiter.id);
    hdb.db.exec("BEGIN IMMEDIATE");
    runs.transition(holder.id, "failed", { failureClass: "engine_error" });
    hdb.db.exec("ROLLBACK");
    await settled();
    expect(granted).toEqual([]);
    expect(workspaces.lease(workspaceId)?.holder).toBe(`run:${holder.id}`);
    expect(runs.get(waiter.id)?.status).toBe("waiting");
  });

  it("a run that crashes: the restart interrupts it, which frees its lease for the next run", async () => {
    const first = open();
    const workspaceId = workspaceIn(first.hdb, first.workspaces);
    const holder = run(first.runs, workspaceId);
    first.leases.begin(holder.id);
    first.runs.transition(holder.id, "running");
    first.hdb.close();

    const after = open(first.dataDir);
    expect(bootReconcile(after).map((interrupted) => interrupted.id)).toEqual([holder.id]);
    expect(after.workspaces.lease(workspaceId)).toBeNull();
    expect(after.workspaces.history(workspaceId).map((entry) => entry.event)).toEqual(["granted", "released"]);
    const next = run(after.runs, workspaceId);
    expect(after.leases.begin(next.id)).toEqual({ granted: true });
  });

  it("the owner takes the lease mid-turn: the run becomes paused_by_human after its turn and resumes when the owner releases", async () => {
    const { hdb, runs, workspaces, leases, granted } = open();
    const workspaceId = workspaceIn(hdb, workspaces);
    const holder = run(runs, workspaceId);
    leases.begin(holder.id);
    runs.transition(holder.id, "running");
    expect(leases.ownerTake(workspaceId)).toEqual({ paused: holder.id, afterTurn: true });
    // Mid-turn it keeps running; its turn ends, and it stops there.
    expect(runs.get(holder.id)?.status).toBe("running");
    expect(leases.afterTurn(holder.id)).toBe("paused");
    expect(runs.get(holder.id)?.status).toBe("paused_by_human");
    expect(runs.transitions(holder.id).at(-1)?.reason).toMatch(/owner took the workspace lease/);

    expect(leases.ownerRelease(workspaceId)).toEqual({ handedTo: holder.id });
    await settled();
    expect(granted).toEqual([holder.id]);
    expect(runs.get(holder.id)?.status).toBe("running");
    expect(leases.afterTurn(holder.id)).toBe("go_on");
  });

  it("the owner takes the lease from a run between turns: it pauses at once", () => {
    const { hdb, runs, workspaces, leases } = open();
    const workspaceId = workspaceIn(hdb, workspaces);
    const holder = run(runs, workspaceId);
    leases.begin(holder.id);
    expect(leases.ownerTake(workspaceId)).toEqual({ paused: holder.id, afterTurn: false });
    expect(runs.get(holder.id)?.status).toBe("paused_by_human");
    // A paused run that is cancelled gives nothing back to hand on.
    runs.transition(holder.id, "cancelled");
    expect(leases.ownerRelease(workspaceId)).toEqual({ handedTo: null });
    expect(workspaces.lease(workspaceId)).toBeNull();
  });

  it("a lease that expires mid-turn: the run asks again after its turn and waits behind the next holder", async () => {
    const { hdb, runs, workspaces, leases, granted } = open();
    const workspaceId = workspaceIn(hdb, workspaces);
    const [holder, waiter] = [run(runs, workspaceId), run(runs, workspaceId)];
    leases.begin(holder.id);
    runs.transition(holder.id, "running");
    leases.begin(waiter.id);
    expect(leases.nextExpiry()).toBe(workspaces.lease(workspaceId)!.expiresAt);
    clock = leases.nextExpiry()!;
    expect(leases.expireDue()).toEqual([{ workspaceId, expiredRunId: holder.id, handedTo: waiter.id }]);
    await settled();
    expect(granted).toEqual([waiter.id]);
    expect(leases.afterTurn(holder.id)).toBe("waiting");
    expect(runs.get(holder.id)).toMatchObject({ status: "waiting", waitKind: "lease" });
  });

  it("refuses a lease to a reader-class run and to a run with no workspace", () => {
    const { hdb, runs, workspaces, leases } = open();
    const workspaceId = workspaceIn(hdb, workspaces);
    expect(() => leases.begin(run(runs, workspaceId, "verifier").id)).toThrow(/reader-class run of role verifier/);
    const loose = runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", roleId: "builder" });
    expect(() => leases.begin(loose.id)).toThrow(/names no workspace/);
    // runs.workspace_id has no foreign key (0058 left it out; adding one
    // rebuilds runs), so the lease checks the workspace exists.
    expect(() => leases.begin(run(runs, "01NOSUCHWORKSPACE000000000").id)).toThrow(/no workspace 01NOSUCHWORKSPACE/);
  });

  it("a redo writes in the same workspace", () => {
    const { hdb, runs, workspaces } = open();
    const workspaceId = workspaceIn(hdb, workspaces);
    const first = run(runs, workspaceId);
    runs.transition(first.id, "running");
    runs.transition(first.id, "failed", { failureClass: "engine_error" });
    expect(runs.retryWith(first.id, { requested: { instanceId: "instance-b", model: "model-z" }, selectionSource: "recovery" }).workspaceId).toBe(workspaceId);
  });
});
