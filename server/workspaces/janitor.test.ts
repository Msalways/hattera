// P2-21 acceptance tests: the workspace janitor and the boot reconcile, on
// fixture repositories in temporary folders (git in `.pgit`, a local bare
// repository as origin). Nothing is removed except through `apply`.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { Hdb } from "../hdb/open.ts";
import type { RequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { createWorkspaceRoutes } from "../routes/workspaces.ts";
import { mainGit, temp, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { createOutbox } from "../routing/outbox.ts";
import { createTimerService } from "../routing/timers.ts";
import { createJanitor, parseWorktreeList } from "./janitor.ts";
import { realPath } from "./real-path.ts";
import { deliveredNotices, type WorkspaceNotice } from "./notices.ts";

const opened: Hdb[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

const DAY = 24 * 60 * 60 * 1000;

async function setUp(options: { now?: () => number } = {}) {
  const fixture = await workspaceFixture(opened, { setup: null, origin: true });
  const timers = createTimerService(fixture.hdb, { alarm: { set: () => null, clear: () => {} } });
  const outbox = createOutbox(fixture.hdb, timers);
  outbox.handle("notify_owner", () => {});
  const janitor = createJanitor({ projects: fixture.projects, workspaces: fixture.workspaces, gitKind: fixture.gitKind, runs: fixture.runs, root: fixture.root,
    outbox, ...(options.now ? { now: options.now } : {}) });
  const slice = (branch: string) => fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "slice", branch });
  /** Owner notices in the outbox, delivered or not. */
  const notices = () => (fixture.hdb.db.prepare("SELECT key, payload_json FROM outbox WHERE kind = 'notify_owner' ORDER BY created_at").all() as { key: string; payload_json: string }[])
    .map((row) => ({ key: row.key, ...JSON.parse(row.payload_json) as WorkspaceNotice }));
  return { ...fixture, janitor, notices, slice, outbox, timers };
}

const classes = (report: { entries: { workspaceId: string | null; class: string; reasons: string[] }[] }) =>
  Object.fromEntries(report.entries.map((entry) => [entry.workspaceId ?? "unknown", `${entry.class}: ${entry.reasons.join("; ")}`]));

describe("workspace janitor (P2-21)", () => {
  it("removes a merged clean workspace on apply, keeps a dirty one with the reason, and removes nothing without apply", async () => {
    const { repo, janitor, slice, gitKind, workspaces } = await setUp();
    const merged = await slice("v2/p2-99-merged");
    const dirty = await slice("v2/p2-99-dirty");
    const mergedPath = gitKind.pathOf(merged.id);
    writeFileSync(join(mergedPath, "done.txt"), "done\n");
    worktreeGit(mergedPath, "add", "done.txt");
    worktreeGit(mergedPath, "commit", "-q", "-m", "done");
    mainGit(repo, "merge", "-q", "--ff-only", "v2/p2-99-merged");
    mainGit(repo, "push", "-q", "origin", "main");
    writeFileSync(join(gitKind.pathOf(dirty.id), "draft.txt"), "draft\n");

    const report = await janitor.report();
    expect(classes(report)).toEqual({
      [merged.id]: "remove: merged into origin/main",
      [dirty.id]: "keep: 1 uncommitted change(s)",
    });
    // A report removes nothing.
    expect(existsSync(mergedPath)).toBe(true);
    expect(workspaces.get(merged.id)?.state).toBe("ready");

    expect(await janitor.apply()).toEqual([{ workspaceId: merged.id, state: "removed", reason: null }]);
    expect(existsSync(mergedPath)).toBe(false);
    expect(existsSync(gitKind.pathOf(dirty.id))).toBe(true);
    expect(mainGit(repo, "rev-parse", `refs/hattera/archive/${merged.id}`).trim()).toBe(mainGit(repo, "rev-parse", "main").trim());
    expect(classes(await janitor.report())).toEqual({ [dirty.id]: "keep: 1 uncommitted change(s)" });
  });

  it("keeps a workspace holding an ignored file that .worktreeinclude did not bring, and not one holding only the files it brought", async () => {
    const { janitor, slice, gitKind } = await setUp();
    const brought = await slice("v2/p2-99-env-only");
    const stray = await slice("v2/p2-99-stray");
    expect(existsSync(join(gitKind.pathOf(brought.id), ".env"))).toBe(true);
    mkdirSync(join(gitKind.pathOf(stray.id), ".cache"));
    writeFileSync(join(gitKind.pathOf(stray.id), ".cache", "only-copy"), "results\n");
    expect(classes(await janitor.report())).toEqual({
      [brought.id]: "remove: merged into origin/main",
      [stray.id]: "keep: ignored files .worktreeinclude did not bring: .cache/",
    });
    await janitor.apply();
    expect(existsSync(join(gitKind.pathOf(stray.id), ".cache", "only-copy"))).toBe(true);
  });

  it("keeps a merged work copy with an edit git status does not show, and says so", async () => {
    const { janitor, slice, gitKind } = await setUp();
    const hidden = await slice("v2/p2-99-hidden");
    const path = gitKind.pathOf(hidden.id);
    worktreeGit(path, "update-index", "--skip-worktree", "README.md");
    writeFileSync(join(path, "README.md"), "edited\n");
    expect(worktreeGit(path, "status", "--porcelain")).toBe("");
    expect(classes(await janitor.report())).toEqual({ [hidden.id]: "keep: 1 uncommitted change(s)" });
  });

  it("one work copy that cannot be read, or removed, is kept with why, and the others are reported and removed", async () => {
    const { janitor, slice, gitKind, workspaces } = await setUp();
    const [bad, stuck, good] = [await slice("v2/p2-99-bad"), await slice("v2/p2-99-stuck"), await slice("v2/p2-99-good")];
    const { uncommitted, remove } = gitKind;
    gitKind.uncommitted = async (id) => { if (id === bad.id) throw new Error("too many untracked files"); return uncommitted(id); };
    gitKind.remove = async (id, options) => { if (id === stuck.id) throw new Error("busy"); return remove(id, options); };
    expect(classes(await janitor.report())).toMatchObject({ [bad.id]: "keep: could not be read (too many untracked files)", [good.id]: "remove: merged into origin/main" });
    const results = await janitor.apply();
    expect(results).toHaveLength(2);
    expect(results).toEqual(expect.arrayContaining([{ workspaceId: stuck.id, state: "ready", reason: "not removed: busy" }, { workspaceId: good.id, state: "removed", reason: null }]));
    expect(workspaces.get(bad.id)!.state).toBe("ready");
  });

  it("keeps unpushed and active work, and removes stale work only when the owner names it, keeping its branch", async () => {
    let clock = Date.now();
    const { repo, janitor, slice, gitKind, workspaces } = await setUp({ now: () => clock });
    const local = await slice("v2/p2-99-local");
    const pushed = await slice("v2/p2-99-pushed");
    for (const workspace of [local, pushed]) {
      const path = gitKind.pathOf(workspace.id);
      writeFileSync(join(path, "work.txt"), `${workspace.branch}\n`);
      worktreeGit(path, "add", "work.txt");
      worktreeGit(path, "commit", "-q", "-m", "work");
    }
    mainGit(repo, "push", "-q", "origin", "v2/p2-99-pushed");
    clock = Date.now();
    expect(classes(await janitor.report())).toEqual({
      [local.id]: "keep: 1 commit(s) not on any remote",
      [pushed.id]: "keep: unmerged, active (idle 0 day(s))",
    });
    clock += 8 * DAY;
    expect(classes(await janitor.report())[pushed.id]).toBe("stale: unmerged, idle 8 day(s)");
    expect(await janitor.apply()).toEqual([]);
    expect(existsSync(gitKind.pathOf(pushed.id))).toBe(true);
    expect(await janitor.apply({ stale: [pushed.id] })).toEqual([{ workspaceId: pushed.id, state: "archived", reason: expect.stringMatching(/branch v2\/p2-99-pushed kept/) }]);
    expect(existsSync(gitKind.pathOf(pushed.id))).toBe(false);
    expect(mainGit(repo, "branch", "--list", "v2/p2-99-pushed").trim()).toBe("v2/p2-99-pushed");
    expect(workspaces.get(local.id)?.state).toBe("ready");
  });

  it("boot: a worktree folder deleted by hand fails its workspace, interrupts its run with workspace_missing, and tells the owner once through the outbox", async () => {
    const { hdb, janitor, slice, gitKind, runs, leases, workspaces, notices, outbox } = await setUp();
    const workspace = await slice("v2/p2-99-gone");
    const run = runs.create({ kind: "delegation", requested: { instanceId: "instance-a", model: "model-y" }, selectionSource: "lead", roleId: "builder", workspaceId: workspace.id,
      requester: { botId: "lead-bot", threadId: "lead-thread" } });
    leases.begin(run.id);
    runs.transition(run.id, "running");
    rmSync(gitKind.pathOf(workspace.id), { recursive: true, force: true });

    expect(janitor.reconcileMissing()).toEqual([{ workspaceId: workspace.id, interruptedRunId: run.id }]);
    expect(workspaces.get(workspace.id)).toMatchObject({ state: "failed", stateReason: "workspace missing" });
    expect(runs.get(run.id)).toMatchObject({ status: "interrupted", interruptReason: "workspace_missing" });
    expect(workspaces.lease(workspace.id)).toBeNull();
    expect(notices()).toEqual([{ key: `workspaces:missing:${workspace.id}`, source: "workspaces", topic: "missing", workspaceId: workspace.id,
      message: expect.stringMatching(/v2\/p2-99-gone .* is missing on disk; it is marked failed and run .* was stopped/) }]);
    // The lead that asked for the run is woken, as after a restart.
    expect(outbox.byKey(`wake:${run.id}`)).toMatchObject({ kind: "wake_requester", target: "lead-bot", payload: { kind: "interrupted", reason: "workspace_missing" } });
    // Nothing reaches the owner before delivery; then the notice is listed.
    expect(deliveredNotices(hdb.db, 0)).toEqual([]);
    expect(outbox.deliverAll()).toBe(1);
    expect(deliveredNotices(hdb.db, 0).map((delivered) => delivered.notice.topic)).toEqual(["missing"]);
    // A second boot tells nobody again.
    expect(janitor.reconcileMissing()).toEqual([]);
    expect(notices()).toHaveLength(1);
  });

  it("a notice and its change are one transaction: a change that rolls back leaves no notice", async () => {
    const { hdb, janitor, slice, gitKind, workspaces, notices } = await setUp();
    const workspace = await slice("v2/p2-99-rolled");
    rmSync(gitKind.pathOf(workspace.id), { recursive: true, force: true });
    hdb.db.exec("BEGIN IMMEDIATE");
    janitor.reconcileMissing();
    hdb.db.exec("ROLLBACK");
    expect(notices()).toEqual([]);
    expect(workspaces.get(workspace.id)?.state).not.toBe("failed");
  });

  it("reports a worktree made by hand under the root as adoptable and adopts it on the owner's word; one elsewhere is foreign", async () => {
    const { repo, projectId, janitor, root, workspaces } = await setUp();
    const manual = join(root, projectId, "by-hand");
    mainGit(repo, "worktree", "add", "-q", "-b", "v2/by-hand", manual, "main");
    const outside = join(temp("omb-janitor-outside-"), "elsewhere");
    mainGit(repo, "worktree", "add", "-q", "-b", "v2/elsewhere", outside, "main");

    const before = await janitor.report();
    expect(before.entries.map((entry) => [entry.branch, entry.class]).sort()).toEqual([["v2/by-hand", "adoptable"], ["v2/elsewhere", "foreign"]]);
    expect(workspaces.list()).toEqual([]);
    await expect(janitor.adopt(outside)).rejects.toThrow(/foreign, not adoptable/);

    const adopted = await janitor.adopt(manual);
    expect(adopted).toMatchObject({ authority: "adopted", state: "ready", branch: "v2/by-hand", pathRel: `${projectId}/by-hand`, kind: "git_worktree", root: realPath(root) });
    const after = await janitor.report();
    expect(after.entries.find((entry) => entry.branch === "v2/by-hand")).toMatchObject({ workspaceId: adopted.id, class: "remove" });
    expect(existsSync(manual)).toBe(true);
  });

  it("serves the report, apply and adopt to the owner only", async () => {
    const fixture = await setUp();
    const routes = [createWorkspaceRoutes({ spine: () => ({ workspaces: fixture.workspaces, leases: fixture.leases, janitor: fixture.janitor }), fromBot: (req) => Boolean(req.headers.authorization) })];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes: ["admin"] } as RequestAuth, json, readBody });
      if (!handled) json(res, 404, {});
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const workspace = await fixture.slice("v2/p2-99-route");

    const report = await (await fetch(`${base}/api/workspaces/janitor`)).json() as { entries: { workspaceId: string; class: string }[] };
    expect(report.entries).toEqual([expect.objectContaining({ workspaceId: workspace.id, class: "remove" })]);
    const applied = await fetch(`${base}/api/workspaces/janitor/apply`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(await applied.json()).toMatchObject({ applied: [{ workspaceId: workspace.id, state: "removed" }], report: { entries: [] } });
    expect((await fetch(`${base}/api/workspaces/janitor/adopt`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: "/nowhere" }) })).status).toBe(409);
    expect((await fetch(`${base}/api/workspaces/janitor`, { headers: { authorization: "Bearer bot" } })).status).toBe(403);
  });

  it("parses git worktree list --porcelain -z", () => {
    const output = ["worktree /r/.pgit", "HEAD abc", "branch refs/heads/main", "", "worktree /w/one", "HEAD def", "detached", "locked by hand", "",
      "worktree /w/two", "HEAD 123", "branch refs/heads/x", "prunable gitdir file points to non-existent location", "", ""].join("\0");
    expect(parseWorktreeList(output)).toEqual([
      { path: "/r/.pgit", head: "abc", branch: "main", locked: false, prunable: false, bare: false },
      { path: "/w/one", head: "def", branch: null, locked: true, prunable: false, bare: false },
      { path: "/w/two", head: "123", branch: "x", locked: false, prunable: true, bare: false },
    ]);
  });
});

// A3: the default root moved out of the data folder. A workspace made
// before (no root stored) keeps its folder under the root of that time.
describe("workspaces made under the earlier root", () => {
  it("are found where they were made: not missing at boot, and their folder is the earlier one", async () => {
    const { projects, workspaces, gitKind, runs, root, outbox } = await setUp();
    const legacyRoot = temp("omb-workspace-legacy-root-");
    const old = workspaces.create({ projectId: projects.list()[0].id, componentId: "app", kind: "git_worktree", purpose: "slice", pathRel: "fixture/old-one", branch: "v2/old" });
    workspaces.setState(old.id, "ready");
    expect(old.root).toBeNull();
    mkdirSync(join(legacyRoot, "fixture", "old-one"), { recursive: true });
    const janitor = createJanitor({ projects, workspaces, gitKind, runs, root, legacyRoot, outbox });
    expect(janitor.reconcileMissing()).toEqual([]);
    // Under the new root alone it would be missing.
    const unaware = createJanitor({ projects, workspaces, gitKind, runs, root, outbox });
    expect(unaware.reconcileMissing().map((found) => found.workspaceId)).toEqual([old.id]);
  });
});
