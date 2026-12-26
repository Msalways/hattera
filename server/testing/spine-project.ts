// A fixture project registered in a started routing spine, for spine tests
// that need real workspaces (assurance routing slice 3b): its repository is
// a temporary `.pgit` fixture (workspace-fixture.ts), its checks run with
// the fixture's own launch (never the owner's login shell). Tests only.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { workspaceStamp } from "../routing/delegate-internal.ts";
import type { RoutingSpine } from "../routing/spine.ts";
import { createBlobStore } from "../workspaces/blobs.ts";
import { createChecks, directLaunch } from "../workspaces/checks.ts";
import type { Workspace } from "../workspaces/workspaces.ts";
import type { ProjectCommand, RiskArea } from "../../shared/projects.ts";
import { fixtureRepo, OWNER, setGates, temp, worktreeGit } from "./workspace-fixture.ts";

/** Fails while the tree holds bad.txt. */
export const BAD_FILE_CHECK = [process.execPath, "-e", "process.exit(require('fs').existsSync('bad.txt') ? 1 : 0)"];

export async function spineProject(spine: RoutingSpine, options: { components?: string[]; commands?: ProjectCommand[]; riskAreas?: RiskArea[] } = {}) {
  const components = options.components ?? ["app"];
  const repos = Object.fromEntries(components.map((componentId) => [componentId, fixtureRepo({ setup: null })]));
  const project = await spine.projects.register({ name: "fixture", components: components.map((componentId) => ({
    componentId, path: repos[componentId]!, gitDirName: ".pgit", defaultBranch: "main", commitIdentity: OWNER,
  })) });
  for (const componentId of components) {
    if (options.riskAreas) await spine.projects.editComponent(project.id, componentId, { riskAreas: options.riskAreas });
    if (options.commands) await setGates(spine.projects, project.id, componentId, options.commands);
  }
  const blobs = createBlobStore(spine.hdb, join(temp("omb-blobs-"), "blobs"));
  const checks = createChecks({ db: spine.hdb.db, workspaces: spine.workspaces, projects: spine.projects, blobs, pathOf: (id) => spine.gitKind.pathOf(id), gitKind: spine.gitKind,
    env: () => ({ PATH: dirname(process.execPath), NO_COLOR: "1" }), launch: directLaunch });
  /** The run takes its work copy as a dispatched run does: what was there is
   * read before its engine starts (spine.ts delegatedRunHandover). */
  async function begin(runId: string): Promise<void> {
    const workspaceId = spine.runs.get(runId)!.workspaceId!;
    spine.leases.begin(runId);
    await spine.gitKind.noteWriter(workspaceId);
    await spine.gitKind.settled(workspaceId);
  }
  /** The stamp Hattera puts on the run's result, its commits recorded. */
  const stamp = async (runId: string) => (await workspaceStamp(spine, spine.runs.get(runId)!.workspaceId!, runId)).stamp;
  /** A new slice workspace with `files` committed there (or left as they are). */
  async function slice(key: string, files: Record<string, string>, options: { commit?: boolean; componentId?: string } = {}): Promise<{ workspace: Workspace; path: string; head: string }> {
    const workspace = await spine.gitKind.create({ projectId: project.id, componentId: options.componentId ?? components[0]!, purpose: "slice", branch: `hattera/${key}`, sliceKey: key });
    const path = spine.gitKind.pathOf(workspace.id);
    commit(path, files, key, options.commit !== false);
    return { workspace, path, head: worktreeGit(path, "rev-parse", "HEAD").trim() };
  }
  /** Writes `files` in a worktree and commits them. */
  function commit(path: string, files: Record<string, string>, message: string, really = true): string {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(path, name), text);
    if (really && Object.keys(files).length) {
      worktreeGit(path, "add", "-A");
      worktreeGit(path, "commit", "-q", "-m", message);
    }
    return worktreeGit(path, "rev-parse", "HEAD").trim();
  }
  return { projectId: project.id, repos, checks, slice, commit, begin, stamp, deps: { workspaces: spine.workspaces, gitKind: spine.gitKind, checks, projects: spine.projects, runs: spine.runs } };
}
