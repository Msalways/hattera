// Needs you for the owner's workspaces (P2-21): the owner notices the outbox
// delivered (server/workspaces/notices.ts), one item each, for a week. The
// item's id is the outbox row's, so the owner's read state sticks across
// restarts; each informs (not blocking), and seen, it leaves the list. The
// runtime's `notify_owner` handler marks this source changed.
import { settingsPath, settingsSpot } from "../../shared/app-paths.ts";
import { boundText } from "../live/tool-events.ts";
import type { DeliveredNotice } from "../workspaces/notices.ts";
import type { NeedsYouOpen, NeedsYouSource } from "./index.ts";
import { NEEDS_YOU_TEXT_CHARS } from "./sources.ts";

export const WORKSPACES_SOURCE = "workspaces";
/** How long a delivered notice stays listed. */
export const WORKSPACE_NOTICE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

export function workspaceNoticeItem(delivered: DeliveredNotice): NeedsYouOpen {
  const { notice } = delivered;
  return {
    id: `${WORKSPACES_SOURCE}:${delivered.id}`,
    kind: "workspace_notice",
    where: null,
    workspace: { topic: notice.topic, workspaceId: notice.workspaceId, message: boundText(notice.message, NEEDS_YOU_TEXT_CHARS) },
    // A notice about a project's check commands opens Projects, where they
    // are edited and proposals are approved; one about reviews waiting,
    // Model routing, where roles are bound and the pool is; the others,
    // workspace cleanup.
    link: notice.topic === "review_waiting" ? settingsPath("routing")
      : settingsPath("routing", notice.topic === "no_checks" || notice.topic === "checks_proposed" ? settingsSpot.projects : settingsSpot.workspaces),
    createdAt: delivered.createdAt,
    mode: "code",
    blocking: false,
    durable: true,
  };
}

export function createWorkspaceNoticeSource(deps: {
  /** Notices delivered since `since`, or null while the routing spine is off. */
  delivered(since: number): readonly DeliveredNotice[] | null;
  now?: () => number;
}): NeedsYouSource {
  return {
    name: WORKSPACES_SOURCE,
    items() {
      const since = (deps.now ?? Date.now)() - WORKSPACE_NOTICE_DAYS * DAY_MS;
      return deps.delivered(since)?.map(workspaceNoticeItem) ?? null;
    },
  };
}
