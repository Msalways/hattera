// A 1:1 code chat in its own worktree (ui-plan 8.2 Q2, finish-plan W11).
// A new chat whose bot works in a registered project's folder works in a
// worktree of its own instead, on a branch of its own, so the owner's main
// checkout stays clean and Undo all covers shell edits there (SV-04b). A
// per-chat switch, "Work in its own worktree", is on by default for such
// chats; the owner turns it off before the chat's first turn. Once a chat
// has run, its folder is pinned (engines key their sessions to it), so the
// switch no longer changes anything, unless its worktree was cleared away:
// the next turn then makes a new one, or works in the folder.
//
// The worktree is a `scratch` workspace made at the chat's first turn, from
// the component's default branch; its processes carry the component's
// commit identity (procs.ts hook). A chat has no run, so it takes no lease.
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";

import { hasBranch, headBranch, runGit } from "./git.ts";

import type { GitKind } from "./git-kind.ts";
import type { ProjectStore } from "./projects.ts";
import type { Workspace, WorkspaceStore } from "./workspaces.ts";
import { comparablePath } from "./real-path.ts";

export interface ChatWorktreeTask {
  /** The folder the chat is pinned to; undefined before its first turn. */
  cwd?: string | null;
  /** The owner's switch; undefined is the default (on). */
  ownWorktree?: boolean;
  workspaceId?: string;
}

export interface ChatWorktreeDeps {
  projects: Pick<ProjectStore, "list">;
  workspaces: Pick<WorkspaceStore, "get">;
  gitKind: Pick<GitKind, "create" | "pathOf">;
}

/** The registered component whose folder is `folder`, if any. */
export function componentAt(projects: Pick<ProjectStore, "list">, folder: string | null | undefined): { projectId: string; componentId: string } | null {
  if (!folder) return null;
  const target = comparablePath(folder);
  for (const project of projects.list()) {
    for (const component of project.components) {
      if (component.path && comparablePath(component.path) === target) return { projectId: project.id, componentId: component.componentId };
    }
  }
  return null;
}

/** The registered component whose folder is `folder` or holds it (the
 * deepest, when components nest). A bot that works in `repo/server` talks
 * about the same app as one in `repo`, so its memory belongs to the
 * project. Worktrees still use componentAt: a worktree starts at the
 * component's root and would lose the subfolder. */
export function componentContaining(projects: Pick<ProjectStore, "list">, folder: string | null | undefined): { projectId: string; componentId: string } | null {
  if (!folder) return null;
  const target = comparablePath(folder);
  let best: { projectId: string; componentId: string; depth: number } | null = null;
  for (const project of projects.list()) {
    for (const component of project.components) {
      if (!component.path) continue;
      const root = comparablePath(component.path);
      const inside = relative(root, target);
      if (inside.split(sep)[0] === ".." || isAbsolute(inside)) continue;
      if (!best || root.length > best.depth) best = { projectId: project.id, componentId: component.componentId, depth: root.length };
    }
  }
  return best ? { projectId: best.projectId, componentId: best.componentId } : null;
}

/** The project a 1:1 conversation is in (memory eval fix M1): the project
 * of the chat's own worktree, else the registered component at the chat's
 * pinned folder, or at its bot's folder before the chat has run (that
 * folder or one inside it). Null when
 * it is in none: its memory is then the owner's personal memory. */
export function conversationProject(deps: Pick<ChatWorktreeDeps, "projects" | "workspaces">, botFolder: string | null | undefined, task: ChatWorktreeTask | undefined): string | null {
  const workspace = task?.workspaceId ? deps.workspaces.get(task.workspaceId) : null;
  if (workspace) return workspace.projectId;
  return componentContaining(deps.projects, task && task.cwd !== undefined ? task.cwd : botFolder)?.projectId ?? null;
}

/** The registered component a conversation that has run worked in: its own
 * worktree's, else the one holding the folder it is pinned to. Null when
 * neither is recorded: the bot's folder of today says nothing about then. */
export function workedComponent(deps: Pick<ChatWorktreeDeps, "projects" | "workspaces">, task: ChatWorktreeTask | null | undefined): { projectId: string; componentId: string } | null {
  const workspace = task?.workspaceId ? deps.workspaces.get(task.workspaceId) : null;
  if (workspace) return { projectId: workspace.projectId, componentId: workspace.componentId };
  return componentContaining(deps.projects, task?.cwd);
}

/** Whether the chat's folder is a worktree of its own that is gone. The folder
 * says so, not the recorded state: a removal that stopped half way leaves
 * another one. While the place of all worktrees is missing too (a disk that is
 * not connected), nothing was cleared away. */
export function chatWorktreeCleared(deps: Pick<ChatWorktreeDeps, "workspaces">, task: ChatWorktreeTask): boolean {
  const workspace = task.workspaceId ? deps.workspaces.get(task.workspaceId) : null;
  return workspace !== null && typeof task.cwd === "string" && !existsSync(task.cwd) && (workspace.root === null || existsSync(workspace.root));
}

/** The branch a chat's worktree starts: one per chat, never a slice's. */
export const chatBranch = (threadId: string) => `hattera/chat-${threadId.replace(/[^\w-]/g, "").slice(0, 24)}`;

export interface ChatWorktreeState {
  /** The bot's folder is a registered project's component. */
  available: boolean;
  on: boolean;
  /** The chat has run: its folder is pinned, the switch is fixed. */
  started: boolean;
  workspace: { id: string; branch: string | null; state: string } | null;
}

export function chatWorktreeState(deps: Pick<ChatWorktreeDeps, "projects" | "workspaces">, botFolder: string | null | undefined, task: ChatWorktreeTask): ChatWorktreeState {
  const workspace = task.workspaceId ? deps.workspaces.get(task.workspaceId) : null;
  return {
    available: componentAt(deps.projects, botFolder) !== null,
    on: task.ownWorktree !== false,
    started: task.cwd !== undefined,
    workspace: workspace ? { id: workspace.id, branch: workspace.branch, state: workspace.state } : null,
  };
}

function repositoryOf(projects: Pick<ProjectStore, "list">, where: { projectId: string; componentId: string }): { gitDir: string; defaultBranch: string } {
  const { path, gitDirName, defaultBranch } = projects.list().find((project) => project.id === where.projectId)!.components.find((item) => item.componentId === where.componentId)!;
  return { gitDir: join(path!, gitDirName), defaultBranch };
}

/** Whether `branch` exists and has commits the default branch lacks. */
async function holdsMore({ gitDir, defaultBranch }: { gitDir: string; defaultBranch: string }, branch: string): Promise<boolean> {
  if (!(await hasBranch(gitDir, branch))) return false;
  return Number((await runGit(gitDir, ["rev-list", "--count", `refs/heads/${branch}`, "--not", `refs/heads/${defaultBranch}`])).trim()) > 0;
}

/** At a chat's first turn: its own worktree, made now, when the switch is
 * on and the bot's folder is a registered project; else null (the chat
 * works where it would have). `skipped` with a plain reason when the
 * repository has no commit yet: a worktree starts from a commit, so the
 * chat works in the project folder until the first one. Throws when making
 * the worktree fails: the caller says so in the chat and goes on in the
 * project folder. */
export async function ensureChatWorktree(deps: ChatWorktreeDeps, botFolder: string | null | undefined, threadId: string, task: ChatWorktreeTask): Promise<{ workspace: Workspace; path: string } | { skipped: string } | null> {
  if (task.cwd !== undefined || task.ownWorktree === false) return null;
  const component = componentAt(deps.projects, botFolder);
  if (!component) return null;
  const existing = task.workspaceId ? deps.workspaces.get(task.workspaceId) : null;
  if (!existing) {
    const reason = await noCommitYet(deps.projects, component);
    if (reason) return { skipped: reason };
  }
  const usable = existing?.state === "ready" && existsSync(deps.gitKind.pathOf(existing.id)) ? existing : null;
  // One that is gone may have left a branch with work that is not merged: the
  // next one goes on from there.
  const kept = existing?.branch && !usable && await holdsMore(repositoryOf(deps.projects, component), existing.branch) ? existing.branch : null;
  const workspace = usable
    ?? await deps.gitKind.create({ ...component, purpose: "scratch", branch: chatBranch(threadId), freeBranch: true, sliceKey: `chat:${threadId}`, ...(kept ? { baseRef: `refs/heads/${kept}` } : {}) });
  if (workspace.state !== "ready") throw new Error(`the chat's worktree was made but its setup did not finish: ${workspace.stateReason ?? workspace.state}`);
  return { workspace, path: deps.gitKind.pathOf(workspace.id) };
}

/** Why a component cannot start a worktree yet: its default branch has no
 * commit because the repository has none. Null when it has one (or when
 * something else is wrong, which making the worktree reports itself). */
export async function noCommitYet(projects: Pick<ProjectStore, "list">, where: { projectId: string; componentId: string }): Promise<string | null> {
  const component = projects.list().find((project) => project.id === where.projectId)?.components.find((item) => item.componentId === where.componentId);
  if (!component?.path) return null;
  const gitDir = join(component.path, component.gitDirName);
  if (await hasBranch(gitDir, component.defaultBranch)) return null;
  const head = await headBranch(gitDir);
  if (!head.unborn || head.branch !== component.defaultBranch) return null;
  return `the repository has no commits yet; a chat gets its own folder after the first commit on ${component.defaultBranch}`;
}
