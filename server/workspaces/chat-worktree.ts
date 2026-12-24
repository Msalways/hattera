// A 1:1 code chat in its own worktree (ui-plan 8.2 Q2, finish-plan W11).
// A new chat whose bot works in a registered project's folder works in a
// worktree of its own instead, on a branch of its own, so the owner's main
// checkout stays clean and Undo all covers shell edits there (SV-04b). A
// per-chat switch, "Work in its own worktree", is on by default for such
// chats; the owner turns it off before the chat's first turn. Once a chat
// has run, its folder is pinned (engines key their sessions to it), so the
// switch no longer changes anything.
//
// The worktree is a `scratch` workspace made at the chat's first turn, from
// the component's default branch; its processes carry the component's
// commit identity (procs.ts hook). A chat has no run, so it takes no lease.
import { resolve } from "node:path";

import type { GitKind } from "./git-kind.ts";
import type { ProjectStore } from "./projects.ts";
import type { Workspace, WorkspaceStore } from "./workspaces.ts";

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
  const target = resolve(folder);
  for (const project of projects.list()) {
    for (const component of project.components) {
      if (component.path && resolve(component.path) === target) return { projectId: project.id, componentId: component.componentId };
    }
  }
  return null;
}

/** The project a 1:1 conversation is in (memory eval fix M1): the project
 * of the chat's own worktree, else the registered component at the chat's
 * pinned folder, or at its bot's folder before the chat has run. Null when
 * it is in none: its memory is then the owner's personal memory. */
export function conversationProject(deps: Pick<ChatWorktreeDeps, "projects" | "workspaces">, botFolder: string | null | undefined, task: ChatWorktreeTask | undefined): string | null {
  const workspace = task?.workspaceId ? deps.workspaces.get(task.workspaceId) : null;
  if (workspace) return workspace.projectId;
  return componentAt(deps.projects, task && task.cwd !== undefined ? task.cwd : botFolder)?.projectId ?? null;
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

/** At a chat's first turn: its own worktree, made now, when the switch is
 * on and the bot's folder is a registered project; else null (the chat
 * works where it would have). Throws when making the worktree fails: the
 * caller says so in the chat and goes on in the project folder. */
export async function ensureChatWorktree(deps: ChatWorktreeDeps, botFolder: string | null | undefined, threadId: string, task: ChatWorktreeTask): Promise<{ workspace: Workspace; path: string } | null> {
  if (task.cwd !== undefined || task.ownWorktree === false) return null;
  const component = componentAt(deps.projects, botFolder);
  if (!component) return null;
  const existing = task.workspaceId ? deps.workspaces.get(task.workspaceId) : null;
  const workspace = existing && existing.state === "ready" ? existing
    : await deps.gitKind.create({ ...component, purpose: "scratch", branch: chatBranch(threadId), sliceKey: `chat:${threadId}` });
  if (workspace.state !== "ready") throw new Error(`the chat's worktree was made but its setup did not finish: ${workspace.stateReason ?? workspace.state}`);
  return { workspace, path: deps.gitKind.pathOf(workspace.id) };
}
