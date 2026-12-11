// What a frame becomes on a stream that is not the owner's (UI-06). The SSE
// fan-out (server/runtime.ts broadcast) keeps two copies of every frame: the
// whole one for admin streams, and this one for every other session, live and
// on replay. A member whose bots are restricted is then narrowed further from
// this copy (bot-visibility.ts frameForMember), never from the whole one.
import { presenceForPeer, type Presence } from "../../shared/api/presence.ts";

/** The payload for a non-admin stream: the same object when nothing is
 * owner-only, a trimmed copy when part is, null when none of it may go. */
export function clientPayload(payload: Record<string, unknown>): Record<string, unknown> | null {
  switch (payload.kind) {
    case "presence.changed":
      return { ...payload, presence: presenceForPeer(payload.presence as Presence) };
    case "health.changed":
      return null;
    default:
      return payload;
  }
}
