// ui-plan 8.2 Q2: a 1:1 code chat in its own worktree, on fixture
// repositories in temporary folders. On by default for a new chat whose bot
// works in a registered project; off on the owner's word before the first
// turn; fixed once the chat has run. Also the owner route.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { Hdb } from "../hdb/open.ts";
import type { RequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "../routes/table.ts";
import { createChatWorktreeRoutes } from "../routes/workspaces-chat.ts";
import { mainGit, temp, unbornRepo, workspaceFixture, worktreeGit } from "../testing/workspace-fixture.ts";
import { chatBranch, chatWorktreeCleared, chatWorktreeState, componentAt, componentContaining, conversationProject, ensureChatWorktree, workedComponent, type ChatWorktreeTask } from "./chat-worktree.ts";
import { createWorktreeTurns } from "./turn-checkpoints.ts";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createProjectStore } from "./projects.ts";
import { clearMovedAside, createGitKind } from "./git-kind.ts";
import { createWorkspaceStore } from "./workspaces.ts";
import { openHdb } from "../hdb/open.ts";
import { OWNER } from "../testing/workspace-fixture.ts";

const opened: Hdb[] = [];
const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  for (const hdb of opened.splice(0)) if (hdb.db.isOpen) hdb.close();
});

/** A worktree that was made, not skipped or declined. */
function worktree<T extends { workspace: unknown }>(made: T | { skipped: string } | null): T {
  if (!made || "skipped" in made) throw new Error(`expected a worktree, got ${JSON.stringify(made)}`);
  return made;
}

describe("a chat's own worktree (ui-plan 8.2 Q2)", () => {
  it.each([["with its branch", {}, "removed"], ["and its branch kept", { keepBranch: true }, "archived"]])("is made anew once it was cleared away %s", async (_, options, state) => {
    const fixture = await workspaceFixture(opened, { setup: null });
    const made = worktree(await ensureChatWorktree(fixture, fixture.repo, "thread-abc", {}));
    const task = { workspaceId: made.workspace.id, cwd: made.path };
    expect(chatWorktreeCleared(fixture, task)).toBe(false);
    if (state === "archived") {
      writeFileSync(join(made.path, "more.txt"), "not merged\n");
      worktreeGit(made.path, "add", "more.txt");
      worktreeGit(made.path, "commit", "-q", "-m", "not merged");
    }
    expect((await fixture.gitKind.remove(made.workspace.id, options)).state).toBe(state);
    expect(chatWorktreeCleared(fixture, task)).toBe(true);
    // One that went on in the project's folder is not asked about again.
    expect(chatWorktreeCleared(fixture, { ...task, cwd: fixture.repo })).toBe(false);
    const next = worktree(await ensureChatWorktree(fixture, fixture.repo, "thread-abc", { workspaceId: task.workspaceId }));
    expect(next.workspace).toMatchObject({ state: "ready", purpose: "scratch" });
    expect(next.path).not.toBe(made.path);
    // What was not merged yet is in the new one.
    expect(existsSync(join(next.path, "more.txt"))).toBe(state === "archived");
  });

  it("is made anew whenever its folder is gone, whatever is recorded, but not while the place of all of them is missing", async () => {
    const fixture = await workspaceFixture(opened, { setup: null });
    const made = worktree(await ensureChatWorktree(fixture, fixture.repo, "thread-abc", {}));
    // Merged, while the owner's checkout is on a branch from before: git keeps
    // the chat's branch, and the removal ends as "kept" without a folder.
    mainGit(fixture.repo, "checkout", "-q", "-b", "older");
    writeFileSync(join(made.path, "more.txt"), "merged\n");
    worktreeGit(made.path, "add", "more.txt");
    worktreeGit(made.path, "commit", "-q", "-m", "merged");
    mainGit(fixture.repo, "branch", "-f", "main", chatBranch("thread-abc"));
    expect(await fixture.gitKind.remove(made.workspace.id)).toMatchObject({ state: "kept", stateReason: expect.stringContaining("worktree removed") });
    const task = { workspaceId: made.workspace.id, cwd: made.path };
    for (const state of ["kept", "failed", "ready"] as const) {
      fixture.workspaces.setState(made.workspace.id, state);
      expect(chatWorktreeCleared(fixture, task)).toBe(true);
    }
    expect(chatWorktreeCleared({ workspaces: { get: (id) => ({ ...fixture.workspaces.get(id)!, root: join(fixture.repo, "not-connected") }) } }, task)).toBe(false);
    const next = worktree(await ensureChatWorktree(fixture, fixture.repo, "thread-abc", { workspaceId: task.workspaceId }));
    expect([next.workspace.id === made.workspace.id, next.workspace.branch, next.workspace.baseRef, existsSync(join(next.path, "more.txt"))]).toEqual([false, `${chatBranch("thread-abc")}-2`, "main", true]);
    // What a removal moved aside and could not delete goes at the next start.
    mkdirSync(join(`${made.path}.gone`, "inner"), { recursive: true });
    expect(await clearMovedAside(fixture.workspaces, "")).toEqual([`${made.path}.gone`]);
    expect([existsSync(`${made.path}.gone`), existsSync(next.path)]).toEqual([false, true]);
  });

  it("is made at a new chat's first turn when its bot works in a registered project, on a branch of its own", async () => {
    const fixture = await workspaceFixture(opened, { setup: null });
    expect(componentAt(fixture.projects, fixture.repo)).toEqual({ projectId: fixture.projectId, componentId: "app" });
    expect(componentAt(fixture.projects, temp("omb-not-a-project-"))).toBeNull();
    const task: ChatWorktreeTask = {};
    expect(chatWorktreeState(fixture, fixture.repo, task)).toEqual({ available: true, on: true, started: false, workspace: null });
    const made = worktree(await ensureChatWorktree(fixture, fixture.repo, "thread-abc", task));
    expect(made?.workspace).toMatchObject({ purpose: "scratch", branch: chatBranch("thread-abc"), state: "ready" });
    expect(worktreeGit(made!.path, "branch", "--show-current").trim()).toBe("hattera/chat-thread-abc");
    // The main checkout is untouched.
    expect(mainGit(fixture.repo, "status", "--porcelain").trim()).toBe("");
    expect(mainGit(fixture.repo, "branch", "--show-current").trim()).toBe("main");
    // A shell edit in the chat's worktree is undone by Undo all (SV-04b).
    const turns = createWorktreeTurns(fixture.gitKind);
    const before = await turns.start(made!.workspace.id);
    writeFileSync(join(made!.path, "README.md"), "changed by a shell\n");
    const kept = await turns.keep(made!.workspace.id, before, "thread-abc:t1");
    expect(await turns.restore(made!.workspace.id, kept, "README.md")).toEqual({ status: "restored" });
    // Asked again before its folder is pinned, the same worktree is used.
    expect(worktree(await ensureChatWorktree(fixture, fixture.repo, "thread-abc", { workspaceId: made.workspace.id })).workspace.id).toBe(made.workspace.id);
  });

  it("names the component a conversation that has run worked in, from what is recorded only", async () => {
    const fixture = await workspaceFixture(opened, { setup: null });
    const app = { projectId: fixture.projectId, componentId: "app" };
    expect(workedComponent(fixture, { cwd: fixture.repo })).toEqual(app);
    expect(workedComponent(fixture, { cwd: join(fixture.repo, "inside") })).toEqual(app);
    const made = worktree(await ensureChatWorktree(fixture, fixture.repo, "thread-worked", {}));
    expect(workedComponent(fixture, { cwd: made!.path, workspaceId: made!.workspace.id })).toEqual(app);
    for (const task of [undefined, {}, { cwd: null }, { cwd: temp("omb-not-a-project-") }]) expect(workedComponent(fixture, task)).toBeNull();
  });

  it("names the project a conversation is in, for its memory (memory eval fix M1)", async () => {
    const fixture = await workspaceFixture(opened, { setup: null });
    const elsewhere = temp("omb-not-a-project-");
    // Before its first turn: the bot's folder decides.
    expect(conversationProject(fixture, fixture.repo, undefined)).toBe(fixture.projectId);
    expect(conversationProject(fixture, fixture.repo, {})).toBe(fixture.projectId);
    expect(conversationProject(fixture, elsewhere, {})).toBeNull();
    expect(conversationProject(fixture, undefined, {})).toBeNull();
    // Once run: the folder the chat is pinned to, or its own worktree's project.
    expect(conversationProject(fixture, fixture.repo, { cwd: elsewhere })).toBeNull();
    expect(conversationProject(fixture, elsewhere, { cwd: fixture.repo })).toBe(fixture.projectId);
    const made = worktree(await ensureChatWorktree(fixture, fixture.repo, "thread-mem", {}));
    expect(conversationProject(fixture, fixture.repo, { cwd: made!.path, workspaceId: made!.workspace.id })).toBe(fixture.projectId);
  });

  it("counts a folder inside a registered component as that project for memory, but makes a worktree only for the component's own folder", async () => {
    const fixture = await workspaceFixture(opened, { setup: null });
    const inside = join(fixture.repo, "server", "api");
    mkdirSync(inside, { recursive: true });
    const sibling = `${fixture.repo}-other`;
    mkdirSync(sibling);
    expect(componentContaining(fixture.projects, inside)).toEqual({ projectId: fixture.projectId, componentId: "app" });
    expect(componentContaining(fixture.projects, fixture.repo)).toEqual({ projectId: fixture.projectId, componentId: "app" });
    expect(componentContaining(fixture.projects, sibling)).toBeNull();
    expect(conversationProject(fixture, inside, {})).toBe(fixture.projectId);
    expect(conversationProject(fixture, fixture.repo, { cwd: inside })).toBe(fixture.projectId);
    expect(conversationProject(fixture, sibling, {})).toBeNull();
    // A worktree would start at the component's root and lose the subfolder,
    // so a chat in a subfolder keeps working where its bot works.
    expect(componentAt(fixture.projects, inside)).toBeNull();
    expect(await ensureChatWorktree(fixture, inside, "t-sub", {})).toBeNull();
  });

  it("skips a chat's own worktree with a plain reason while the repository has no commits yet", async () => {
    const hdb = openHdb({ dataDir: temp("omb-chat-unborn-db-"), appVersion: "9.9.9" });
    opened.push(hdb);
    const repo = unbornRepo({ branch: "master" });
    const projects = createProjectStore(hdb);
    await projects.register({ name: "fresh", components: [{ componentId: "app", path: repo, gitDirName: ".git", defaultBranch: "master", commitIdentity: OWNER }] });
    const workspaces = createWorkspaceStore(hdb, () => true);
    const gitKind = createGitKind({ projects, workspaces, root: temp("omb-chat-unborn-root-"), manifestDir: temp("omb-chat-unborn-manifests-"), instanceId: "test-instance",
      hooksFolder: temp("omb-chat-unborn-hooks-"), ownGitFolder: temp("omb-chat-unborn-git-"), sandboxedSetup: null, ownerSetup: null });
    const made = await ensureChatWorktree({ projects, workspaces, gitKind }, repo, "t-unborn", {});
    expect(made).toEqual({ skipped: expect.stringMatching(/no commits yet.*first commit/) });
    expect(workspaces.list()).toEqual([]);
    await expect(gitKind.create({ projectId: projects.list()[0]!.id, componentId: "app", purpose: "scratch", branch: "hattera/x" })).rejects.toThrow(/no commits yet/);
  });

  it("is not made when the owner turned it off, once the chat has run, or outside a registered project", async () => {
    const fixture = await workspaceFixture(opened, { setup: null });
    expect(await ensureChatWorktree(fixture, fixture.repo, "t-off", { ownWorktree: false })).toBeNull();
    expect(await ensureChatWorktree(fixture, fixture.repo, "t-ran", { cwd: fixture.repo })).toBeNull();
    expect(await ensureChatWorktree(fixture, fixture.repo, "t-ran-private", { cwd: null })).toBeNull();
    expect(await ensureChatWorktree(fixture, temp("omb-plain-"), "t-plain", {})).toBeNull();
    expect(await ensureChatWorktree(fixture, undefined, "t-none", {})).toBeNull();
    expect(fixture.workspaces.list()).toEqual([]);
  });

  it("the owner route: read the switch, set it before the first turn, refused after it and to a bot", async () => {
    const fixture = await workspaceFixture(opened, { setup: null });
    const task: ChatWorktreeTask = {};
    const routes = [createChatWorktreeRoutes({
      chat: (threadId) => threadId === "t1" ? { botFolder: fixture.repo, task, setOn: (on) => { task.ownWorktree = on; } } : null,
      spine: () => fixture,
      fromBot: (req) => Boolean(req.headers.authorization),
    })];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: { kind: "loopback", scopes: ["admin"] } as RequestAuth, json, readBody });
      if (!handled) json(res, 404, {});
    });
    servers.push(server);
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    expect(await call("GET", "/api/threads/t1/worktree")).toEqual({ status: 200, body: { available: true, on: true, started: false, workspace: null } });
    expect(await call("PUT", "/api/threads/t1/worktree", { on: false })).toMatchObject({ status: 200, body: { on: false } });
    expect(await call("PUT", "/api/threads/t1/worktree", { on: "yes" })).toMatchObject({ status: 400 });
    expect(await call("PUT", "/api/threads/t1/worktree", { on: true }, { authorization: "Bearer bot" })).toMatchObject({ status: 403 });
    expect(await call("GET", "/api/threads/nope/worktree")).toMatchObject({ status: 404 });
    task.cwd = fixture.repo;
    expect(await call("PUT", "/api/threads/t1/worktree", { on: true })).toMatchObject({ status: 409 });
    expect(task.ownWorktree).toBe(false);
  });
});
