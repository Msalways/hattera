// Needs you for components with no check command: one item per component
// whose work Hattera cannot check, in place of one per proposal and one per
// unchecked merge. It names the distinct commands workers proposed
// (propose_checks) and links to the project in Settings, where the owner
// approves, dismisses or writes them.
//
// The item is derived, never written, so it cannot be spent, expire or be
// missed after a restart, and what an earlier version stored folds into it.
// It is there while the component has no check command and work was done
// there: a worker proposed commands (whatever the owner decided since), or
// `integrate` merged unchecked (its `no_checks` notice). A component nobody
// worked in raises nothing. It waits on the owner, so it blocks: Later puts
// it aside, and only a check command, or removing the project, ends it.
//
// The runtime marks this source changed when either notice is delivered and
// when the owner decides a proposal, edits a component or removes a project.
import type { NeedsYouCheckSetup } from "../../shared/api/needs-you.ts";
import { settingsPath, settingsSpot } from "../../shared/app-paths.ts";
import { boundText } from "../live/tool-events.ts";
import type { RoutingSpine } from "../routing/spine.ts";
import { createCheckProposals, distinctCommands } from "../workspaces/check-proposals.ts";
import { noChecksKey } from "../workspaces/integrate.ts";
import { noticedAt } from "../workspaces/notices.ts";
import type { NeedsYouOpen, NeedsYouSource } from "./index.ts";
import { NEEDS_YOU_TEXT_CHARS } from "./sources.ts";

export const CHECK_SETUP_SOURCE = "checks";

export interface CheckSetupFacts extends NeedsYouCheckSetup {
  projectId: string;
  componentId: string;
  /** When work was first known to run there. */
  since: number;
}

/** The components the owner has to give a check command, from hattera.db. */
export function checkSetupFacts(spine: { hdb: Pick<RoutingSpine["hdb"], "db">; projects: RoutingSpine["projects"] }): CheckSetupFacts[] {
  const proposals = createCheckProposals({ db: spine.hdb.db, projects: spine.projects });
  const pending = proposals.pending();
  return spine.projects.list().flatMap((project) => project.components.flatMap(({ componentId, commands }) => {
    if (commands.length) return [];
    const known = [proposals.firstProposedAt(project.id, componentId), noticedAt(spine.hdb.db, noChecksKey(project.id, componentId))].filter((at) => at !== null);
    if (!known.length) return [];
    const proposed = distinctCommands(pending.filter((proposal) => proposal.projectId === project.id && proposal.componentId === componentId));
    return [{
      projectId: project.id, componentId, since: Math.min(...known),
      project: project.components.length > 1 ? `${project.name} (${componentId})` : project.name,
      proposed: proposed.map(({ cmd, times }) => ({ command: boundText(cmd.join(" "), NEEDS_YOU_TEXT_CHARS), times })),
    }];
  }));
}

export function checkSetupItem({ projectId, componentId, since, project, proposed }: CheckSetupFacts): NeedsYouOpen {
  return {
    id: `${CHECK_SETUP_SOURCE}:${projectId}:${componentId}`,
    kind: "checks_setup",
    where: null,
    checks: { project, proposed },
    link: settingsPath("routing", settingsSpot.project(projectId)),
    createdAt: since,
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
