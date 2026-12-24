// Needs you for components with no test command in use: one item per
// component whose work Hattera does not test, in place of one per proposal
// and one per unchecked merge. "Done" runs a component's `test` commands
// only, and only those in use (they passed a try on the default branch), so
// a lint command, or a test command nobody tried, does not end the item. It
// says which case holds, in the check state's own reasons (noGate), names
// the distinct commands workers proposed (propose_checks), and links to the
// project in Settings, where they are approved, written and tried.
//
// The item is derived, never written, so it cannot be spent, expire or be
// missed after a restart, and what an earlier version stored folds into it.
// It is there while the component has no test command in use and work was
// done there: a delegated run wrote in a work copy of it or, with none, in
// its folder, a worker proposed commands (whatever the owner decided since), or `integrate` merged
// unchecked (its `no_checks` notice). A component nobody worked in raises
// nothing. It waits on the owner, so it blocks: Later puts it aside.
//
// Its id names the case and when that case began (the project store's
// testStateSince): stored, and moved only by a write that changes the case,
// so it is the same across reads, restarts and other edits. The case ending
// and beginning again, or tests that were in use going red, is a new item,
// also to an owner who had put the last one aside.
//
// The runtime marks this source changed when a run is written, a try ends,
// a check notice is delivered, and when the owner decides a proposal, edits
// a component or removes a project.
import type { DatabaseSync } from "node:sqlite";

import type { NeedsYouCheckSetup } from "../../shared/api/needs-you.ts";
import { settingsPath, settingsSpot } from "../../shared/app-paths.ts";
import { boundText } from "../live/tool-events.ts";
import type { RoutingSpine } from "../routing/spine.ts";
import { createCheckProposals, distinctCommands } from "../workspaces/check-proposals.ts";
import { noGate } from "../workspaces/check-state.ts";
import { noChecksKey } from "../workspaces/integrate.ts";
import { noticedAt } from "../workspaces/notices.ts";
import type { NeedsYouOpen, NeedsYouSource } from "./index.ts";
import { NEEDS_YOU_TEXT_CHARS } from "./sources.ts";

export const CHECK_SETUP_SOURCE = "checks";

export interface CheckSetupFacts extends NeedsYouCheckSetup {
  projectId: string;
  componentId: string;
  /** When the case began: the test commands came to stand so. */
  since: number;
  /** When work there was first unchecked for it: what the item is dated. */
  openedAt: number;
}

/** When a delegated run first worked in a work copy of the component; null
 * when none did. A review checkout is not one: nothing is written there
 * (check-gate.ts). A run that never got to run did no work. */
function firstWorkedAt(db: DatabaseSync, projectId: string, componentId: string): number | null {
  const { at } = db.prepare(`SELECT MIN(t.at) AS at FROM runs r
    JOIN workspaces w ON w.id = r.workspace_id
    JOIN run_transitions t ON t.run_id = r.id AND t.to_status = 'running'
    WHERE r.kind = 'delegation' AND w.project_id = ? AND w.component_id = ? AND w.purpose <> 'review'`).get(projectId, componentId) as { at: number | null };
  return at === null ? null : Number(at);
}

type Spine = Pick<RoutingSpine, "projects" | "runs" | "checkStates"> & { hdb: Pick<RoutingSpine["hdb"], "db"> };

/** The component a conversation worked in by its folder, or null when that
 * is not recorded (workspaces/chat-worktree.ts workedComponent). */
export type WorkedComponent = (botId: string, threadId: string) => { projectId: string; componentId: string } | null;

const keyOf = (projectId: string, componentId: string) => `${projectId}/${componentId}`;

/** When a delegated run first wrote in each of the components in `wanted`
 * with no work copy, by component. Its conversation's folder says which
 * component; without one, the project the run is for does when it has only
 * one. A run whose component neither tells is left out, never guessed. */
function firstWorkedInFolders(spine: Spine, wanted: ReadonlySet<string>, worked: WorkedComponent): Map<string, number> {
  const found = new Map<string, number>();
  if (wanted.size === 0) return found;
  const rows = spine.hdb.db.prepare(`SELECT r.id, MIN(t.at) AS at FROM runs r JOIN run_transitions t ON t.run_id = r.id AND t.to_status = 'running'
    WHERE r.kind = 'delegation' AND r.workspace_id IS NULL GROUP BY r.id ORDER BY at, r.id`).all() as { id: string; at: number }[];
  for (const { id, at } of rows) {
    if (found.size === wanted.size) break;
    const run = spine.runs.get(id);
    if (!run || !spine.checkStates.writes(run)) continue;
    let place = run.botId !== null && run.threadId !== null ? worked(run.botId, run.threadId) : null;
    if (!place) {
      const projectId = spine.runs.project(id);
      const components = projectId === null ? [] : spine.projects.get(projectId)?.components ?? [];
      if (components.length === 1) place = { projectId: projectId!, componentId: components[0]!.componentId };
    }
    const key = place && keyOf(place.projectId, place.componentId);
    if (key && wanted.has(key) && !found.has(key)) found.set(key, Number(at));
  }
  return found;
}

/** The components whose tests the owner has to set up, from hattera.db. */
export function checkSetupFacts(spine: Spine, workedComponent: WorkedComponent): CheckSetupFacts[] {
  const { db } = spine.hdb;
  const proposals = createCheckProposals({ db, projects: spine.projects });
  const pending = proposals.pending();
  const projects = spine.projects.list();
  const untested = new Set(projects.flatMap((project) => project.components.filter(({ commands }) => noGate(commands, ["test"]) !== null).map(({ componentId }) => keyOf(project.id, componentId))));
  const inFolders = firstWorkedInFolders(spine, untested, workedComponent);
  return projects.flatMap((project) => project.components.flatMap(({ componentId, commands }) => {
    const why = noGate(commands, ["test"]);
    if (why === null) return [];
    const worked = [firstWorkedAt(db, project.id, componentId), inFolders.get(keyOf(project.id, componentId)) ?? null, proposals.firstProposedAt(project.id, componentId), noticedAt(db, noChecksKey(project.id, componentId))]
      .filter((at) => at !== null);
    if (!worked.length) return [];
    const proposed = distinctCommands(pending.filter((proposal) => proposal.projectId === project.id && proposal.componentId === componentId));
    const since = spine.projects.testStateSince(project.id, componentId);
    return [{
      projectId: project.id, componentId, why, since, openedAt: Math.max(since, Math.min(...worked)),
      project: project.components.length > 1 ? `${project.name} (${componentId})` : project.name,
      proposed: proposed.map(({ kind, cmd, times }) => ({ kind, command: boundText(cmd.join(" "), NEEDS_YOU_TEXT_CHARS), times })),
    }];
  }));
}

export function checkSetupItem({ projectId, componentId, since, openedAt, why, project, proposed }: CheckSetupFacts): NeedsYouOpen {
  return {
    id: `${CHECK_SETUP_SOURCE}:${projectId}:${componentId}:${why}:${since}`,
    kind: "checks_setup",
    where: null,
    checks: { project, why, proposed },
    link: settingsPath("routing", settingsSpot.project(projectId)),
    createdAt: openedAt,
    mode: "code",
    blocking: true,
    durable: true,
  };
}

export function createCheckSetupSource(deps: {
  /** Null while the routing spine is off. */
  facts(): readonly CheckSetupFacts[] | null;
}): NeedsYouSource {
  return { name: CHECK_SETUP_SOURCE, items: () => deps.facts()?.map(checkSetupItem) ?? null };
}
