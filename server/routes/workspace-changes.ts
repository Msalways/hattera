// The Changes tab's branch view (UI-40), contracts in shared/api/workspaces.ts
// workspaceChangesRoutes:
//   GET /api/threads/:t/workspace            branch, head, files against the
//                                             merge base, checks, other worktrees
//   GET /api/threads/:t/workspace/diff?path= one file's diff against the merge base
// Only for a thread whose folder is a git workspace (a chat's own worktree,
// or a run's). Owner only: admin scope, and a bot's capability is refused,
// because a diff shows file contents. Read-only: nothing here writes.
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";

import {
  CHECK_KINDS,
  type WorkspaceChangedFileWire,
  type WorkspaceChangesAbsent,
  type WorkspaceChangesWire,
  type WorkspaceCheckWire,
  type WorkspaceFileDiffWire,
} from "../../shared/api/workspaces.ts";
import type { DiffFile, GitKind } from "../workspaces/git-kind.ts";
import type { ProjectStore } from "../workspaces/projects.ts";
import type { WorkspaceStore } from "../workspaces/workspaces.ts";
import { PASS, type RouteHandler } from "./table.ts";

/** What one file's branch diff may carry (src/lib/diff-paging.ts, S-UI-4:
 * a 5,000-line diff is about 288 KB). */
export const WORKSPACE_FILE_DIFF_MAX_BYTES = 1024 * 1024;

export interface WorkspaceChangesSpine {
  gitKind: Pick<GitKind, "diff" | "head">;
  workspaces: Pick<WorkspaceStore, "get" | "list">;
  projects: Pick<ProjectStore, "get">;
  hdb: { db: DatabaseSync };
}

export interface WorkspaceChangesRouteDeps {
  /** The thread's working folder, or null for no such thread or a thread
   * with no folder of its own (a room, a private folder). */
  folder(threadId: string): string | null;
  /** The live git workspace at that folder, if any. */
  workspaceAt(folder: string): string | null;
  /** Whether the workspace is the chat's own worktree. */
  chatOwn(threadId: string, workspaceId: string): boolean;
  spine(): WorkspaceChangesSpine | null;
  fromBot(req: IncomingMessage): boolean;
}

const GONE: ReadonlySet<string> = new Set(["removed", "archived", "merged", "failed"]);

const STATUS: Record<string, WorkspaceChangedFileWire["status"]> = { A: "added", D: "deleted" };

export function changedFile(file: DiffFile): WorkspaceChangedFileWire {
  return { path: file.path, status: STATUS[file.status] ?? "changed", added: file.added, removed: file.removed, binary: file.binary };
}

interface EvidenceRow {
  command_kind: string;
  exit_code: number | null;
  timed_out: number;
  ran: number;
  confined: number;
  no_verdict: WorkspaceCheckWire["noVerdict"];
  duration_ms: number;
  sha: string | null;
  created_at: number;
}

/** The latest run of each command kind in the workspace, in the kinds'
 * order (build, test, lint, typecheck, check). */
export function latestChecks(db: DatabaseSync, workspaceId: string): WorkspaceCheckWire[] {
  const rows = db.prepare(`SELECT command_kind, exit_code, timed_out, ran, confined, CASE WHEN v.verdict = 'passed' THEN NULL ELSE COALESCE(v.verdict, no_verdict) END AS no_verdict, duration_ms, sha, evidence.created_at FROM evidence LEFT JOIN evidence_verdicts v ON v.evidence_id = evidence.id
    WHERE workspace_id = ? AND kind = 'command' AND rerun = 0 ORDER BY evidence.created_at DESC, id DESC`).all(workspaceId) as unknown as EvidenceRow[];
  const latest = new Map<string, EvidenceRow>();
  for (const row of rows) if (!latest.has(row.command_kind)) latest.set(row.command_kind, row);
  return CHECK_KINDS.flatMap((kind) => {
    const row = latest.get(kind);
    return row ? [{ kind, ran: row.ran === 1, confined: row.confined === 1, noVerdict: row.no_verdict, exitCode: row.exit_code, timedOut: row.timed_out === 1, durationMs: row.duration_ms, sha: row.sha, at: row.created_at }] : [];
  });
}

const ROUTE = /^\/api\/threads\/([\w-]+)\/workspace(\/diff)?$/;

export function createWorkspaceChangesRoutes(deps: WorkspaceChangesRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth, json }) => {
    const match = ROUTE.exec(path);
    if (!match || method !== "GET") return PASS;
    res.setHeader("cache-control", "private, no-store");
    if (deps.fromBot(req) || !auth.scopes.includes("admin")) return json(res, 403, { error: "Only the owner reads the changes in a chat's own folder." });
    const threadId = match[1]!;
    const folder = deps.folder(threadId);
    const absent = (why: WorkspaceChangesAbsent) => json(res, 200, { absent: why });
    const spine = deps.spine();
    if (!spine) return match[2] ? json(res, 409, { error: "the routing spine is off" }) : absent("spine_off");
    const workspaceId = folder ? deps.workspaceAt(folder) : null;
    const workspace = workspaceId ? spine.workspaces.get(workspaceId) : null;
    if (!workspace || GONE.has(workspace.state)) return match[2] ? json(res, 404, { error: "this chat has no own folder in git" }) : absent("no_workspace");

    if (match[2]) {
      const file = url.searchParams.get("path");
      if (!file) return json(res, 400, { error: "Send ?path=" });
      try {
        const diff = await spine.gitKind.diff(workspace.id, { hunks: true, path: file, maxHunkBytes: WORKSPACE_FILE_DIFF_MAX_BYTES });
        const entry = diff.files.find((candidate) => candidate.path === file);
        if (!entry) return json(res, 404, { error: "the branch does not change that file" });
        const answer: WorkspaceFileDiffWire = {
          path: file,
          diff: entry.binary ? "" : diff.hunks?.text ?? "",
          truncated: diff.hunks?.truncated ?? false,
          binary: entry.binary,
          mergeBase: diff.mergeBase,
          head: await spine.gitKind.head(workspace.id),
        };
        return json(res, 200, answer);
      } catch (error) {
        return json(res, 500, { error: `could not read the diff: ${error instanceof Error ? error.message : String(error)}` });
      }
    }

    try {
      const [diff, head] = await Promise.all([spine.gitKind.diff(workspace.id), spine.gitKind.head(workspace.id)]);
      const component = spine.projects.get(workspace.projectId)?.components.find((candidate) => candidate.componentId === workspace.componentId);
      const others = spine.workspaces.list({ projectId: workspace.projectId, componentId: workspace.componentId })
        .filter((other) => other.id !== workspace.id && !GONE.has(other.state) && other.state !== "removed")
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((other) => ({ id: other.id, branch: other.branch, purpose: other.purpose, state: other.state }));
      const answer: WorkspaceChangesWire = {
        workspace: {
          id: workspace.id,
          branch: workspace.branch,
          baseBranch: component?.defaultBranch ?? workspace.baseRef ?? "",
          head,
          mergeBase: diff.mergeBase,
          purpose: workspace.purpose,
          chatOwn: deps.chatOwn(threadId, workspace.id),
        },
        totals: diff.totals,
        files: diff.files.map(changedFile),
        checks: latestChecks(spine.hdb.db, workspace.id),
        others,
      };
      return json(res, 200, answer);
    } catch (error) {
      return json(res, 500, { error: `could not read the chat's own folder: ${error instanceof Error ? error.message : String(error)}` });
    }
  };
}
