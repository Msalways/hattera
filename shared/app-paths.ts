// The app's addresses for a bot's or a room's conversation, written once for
// the router (src/lib/router/routes.ts) and for the server, which hands the
// client deep links it can open as they are (UI-07 needs-you items).

const segment = encodeURIComponent;

/** /bot/:botId, or /bot/:botId/thread/:threadId. */
export function botPath(botId: string, threadId?: string): string {
  return `/bot/${segment(botId)}${threadId === undefined ? "" : `/thread/${segment(threadId)}`}`;
}

/** /room/:roomId, or /room/:roomId/thread/:threadId. */
export function roomPath(roomId: string, threadId?: string): string {
  return `/room/${segment(roomId)}${threadId === undefined ? "" : `/thread/${segment(threadId)}`}`;
}

export const ROUTINES_PATH = "/routines";

/** Settings over whatever view is open, on one section, and on one spot in
 * it when `spot` names one: /?settings=<section>#<spot>. The spot is an
 * element id the section renders (settingsSpot below). */
export function settingsPath(section: string, spot?: string): string {
  return `/?settings=${segment(section)}${spot === undefined ? "" : `#${segment(spot)}`}`;
}

/** Spots in Settings that Needs you items link to. */
export const settingsSpot = {
  /** One engine's row in Permission checks. */
  enforcement: (instanceId: string) => `routing-enforcement-${instanceId}`,
  /** A model's first entry on the Models screen (sign-in and price are per
   * model, whatever the variant). */
  poolModel: (instanceId: string, model: string) => `routing-pool-${instanceId}/${model}`,
  /** Memory to review, under About me in Settings, General (knowledge K-14). */
  knowledgeReview: "knowledge-review",
  /** One run in Model routing, Runs (a result or a failed run with no
   * conversation to open). */
  run: (runId: string) => `routing-run-${runId}`,
  /** The routing spine's health notice in Model routing (P2-01). */
  routingHealth: "routing-health",
  /** The top of the Models screen: what chats start on, and what to do when
   * nothing can run (a turn the router could not route links here). */
  poolSetup: "routing-pool-setup",
  /** Workspace cleanup, under Model routing (P2-21). */
  workspaces: "routing-workspaces",
  /** Projects, under Model routing: a component's check commands and the
   * commands teammates proposed for it. */
  projects: "routing-projects",
  /** One project's row there. */
  project: (projectId: string) => `routing-project-${projectId}`,
} as const;
