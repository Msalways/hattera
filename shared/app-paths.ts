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
