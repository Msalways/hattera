// UI-40: the Changes tab's branch view, on a fixture repository in a
// temporary folder. A chat's worktree with a committed edit, a shell edit
// and a new untracked file lists all three against the merge base, with the
// head commit and the latest check of each kind; one file's diff comes
// whole; a bot, a thread with no workspace and a spine that is off are
// answered plainly. No server listens: the route is called directly.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { Hdb } from "../hdb/open.ts";
import type { RequestAuth } from "../request-auth.ts";
import { workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { createWorkspaceChangesRoutes, latestChecks, type WorkspaceChangesSpine } from "./workspace-changes.ts";

const opened: Hdb[] = [];
afterEach(() => {
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

type Answer = { status: number; body: Record<string, unknown> };

function caller(handler: ReturnType<typeof createWorkspaceChangesRoutes>) {
  return async (path: string, options: { bot?: boolean; scopes?: string[] } = {}): Promise<Answer | null> => {
    const url = new URL(path, "http://localhost");
    let answer: Answer | null = null;
    const res = { setHeader: () => undefined } as never;
    const req = { headers: options.bot ? { authorization: "Bearer bot" } : {} } as never;
    await handler({
      req, res, url, path: url.pathname, method: "GET",
      auth: { kind: "loopback", scopes: options.scopes ?? ["admin"] } as unknown as RequestAuth,
      json: (_res: unknown, status: number, body: unknown) => { answer = { status, body: body as Record<string, unknown> }; },
      readBody: async () => undefined,
    } as never);
    return answer;
  };
}

function evidence(hdb: Hdb, workspaceId: string, projectId: string, rows: { kind: string; exit: number | null; sha: string; at: number; timedOut?: boolean }[]) {
  const blob = "a".repeat(64);
  hdb.db.prepare("INSERT OR IGNORE INTO blobs (sha256, size, created_at, pruned_at) VALUES (?, 1, 1, NULL)").run(blob);
  rows.forEach((row, index) => {
    hdb.db.prepare(`INSERT INTO evidence (id, run_id, workspace_id, project_id, sha, kind, command_kind, exit_code, timed_out, duration_ms, blob_sha, created_at)
      VALUES (?, NULL, ?, ?, ?, 'command', ?, ?, ?, 1200, ?, ?)`).run(`ev-${index}`, workspaceId, projectId, row.sha, row.kind, row.exit, row.timedOut ? 1 : 0, blob, row.at);
  });
}

async function setUp() {
  const fixture = await workspaceFixture(opened, { setup: null });
  const workspace = await fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "scratch", branch: "hattera/chat-t1", sliceKey: "chat:t1" });
  const other = await fixture.gitKind.create({ projectId: fixture.projectId, componentId: "app", purpose: "slice", branch: "v2/other" });
  const path = fixture.gitKind.pathOf(workspace.id);
  // A committed edit on the branch, then a shell edit and a new file not committed.
  writeFileSync(join(path, "price.ts"), "export const total = price;\n");
  worktreeGit(path, "add", "-A");
  worktreeGit(path, "commit", "-q", "-m", "price");
  execFileSync("sed", process.platform === "darwin" ? ["-i", "", "s/price;/price * qty;/", join(path, "price.ts")] : ["-i", "s/price;/price * qty;/", join(path, "price.ts")]);
  writeFileSync(join(path, "notes.md"), "a\nb\n");
  const spine: WorkspaceChangesSpine = { gitKind: fixture.gitKind, workspaces: fixture.workspaces, projects: fixture.projects, hdb: fixture.hdb };
  let spineOn = true;
  const call = caller(createWorkspaceChangesRoutes({
    folder: (threadId) => (threadId === "t1" ? path : threadId === "plain" ? fixture.repo : null),
    workspaceAt: (folder) => (folder === path ? workspace.id : null),
    chatOwn: (threadId, workspaceId) => threadId === "t1" && workspaceId === workspace.id,
    spine: () => (spineOn ? spine : null),
    fromBot: (req) => Boolean(req.headers.authorization),
  }));
  return { ...fixture, workspace, other, path, call, setSpine: (on: boolean) => { spineOn = on; } };
}

describe("the Changes tab's branch view (UI-40)", () => {
  it("lists every file the branch changed, shell edits and untracked files too, with branch, head and merge base", async () => {
    const { call, workspace, other, path, hdb, projectId } = await setUp();
    const head = worktreeGit(path, "rev-parse", "HEAD").trim();
    evidence(hdb, workspace.id, projectId, [
      { kind: "test", exit: 1, sha: "old", at: 10 },
      { kind: "test", exit: 0, sha: head, at: 20 },
      { kind: "build", exit: null, sha: head, at: 15, timedOut: true },
    ]);
    const answer = await call("/api/threads/t1/workspace");
    expect(answer?.status).toBe(200);
    const body = answer!.body as unknown as { workspace: Record<string, unknown>; files: { path: string; status: string }[]; totals: Record<string, number>; checks: unknown[]; others: unknown[] };
    expect(body.workspace).toMatchObject({ id: workspace.id, branch: "hattera/chat-t1", baseBranch: "main", head, purpose: "scratch", chatOwn: true });
    expect(typeof body.workspace.mergeBase).toBe("string");
    expect(body.files.map((file) => [file.path, file.status]).sort()).toEqual([["notes.md", "added"], ["price.ts", "added"]]);
    expect(body.totals).toEqual({ files: 2, added: 3, removed: 0 });
    // The latest of each kind, in the kinds' order: build before test.
    expect(body.checks).toEqual([
      { kind: "build", ran: true, confined: false, exitCode: null, timedOut: true, durationMs: 1200, sha: head, at: 15 },
      { kind: "test", ran: true, confined: false, exitCode: 0, timedOut: false, durationMs: 1200, sha: head, at: 20 },
    ]);
    expect(body.others).toEqual([{ id: other.id, branch: "v2/other", purpose: "slice", state: other.state }]);
  });

  it("one file's diff against the merge base, whole, with the two ends", async () => {
    const { call, path } = await setUp();
    const answer = await call("/api/threads/t1/workspace/diff?path=price.ts");
    expect(answer?.status).toBe(200);
    expect(answer!.body).toMatchObject({ path: "price.ts", binary: false, truncated: false, head: worktreeGit(path, "rev-parse", "HEAD").trim() });
    expect(String(answer!.body.diff)).toContain("+export const total = price * qty;");
    expect(String(answer!.body.diff)).not.toContain("notes.md");
    expect((await call("/api/threads/t1/workspace/diff?path=README.md"))?.status).toBe(404);
    expect((await call("/api/threads/t1/workspace/diff"))?.status).toBe(400);
  });

  it("answers plainly without a workspace or the spine, and refuses a bot and a non-owner", async () => {
    const { call, setSpine } = await setUp();
    expect(await call("/api/threads/plain/workspace")).toEqual({ status: 200, body: { absent: "no_workspace" } });
    expect(await call("/api/threads/nope/workspace")).toEqual({ status: 200, body: { absent: "no_workspace" } });
    expect((await call("/api/threads/t1/workspace", { bot: true }))?.status).toBe(403);
    expect((await call("/api/threads/t1/workspace", { scopes: ["client"] }))?.status).toBe(403);
    setSpine(false);
    expect(await call("/api/threads/t1/workspace")).toEqual({ status: 200, body: { absent: "spine_off" } });
    expect((await call("/api/threads/t1/workspace/diff?path=price.ts"))?.status).toBe(409);
  });

  it("latestChecks is empty for a workspace no check ran in", async () => {
    const { hdb, workspace } = await setUp();
    expect(latestChecks(hdb.db, workspace.id)).toEqual([]);
  });
});
