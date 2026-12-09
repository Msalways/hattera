// Contracts for room (group) routes and thread routes the UI calls most:
// PATCH /api/groups/:groupId and POST /api/threads/:threadId/respond.
import { z } from "zod";
import type { GroupDefaultResponder, WireGroup } from "../wire.ts";
import { recordWith, route } from "./contract.ts";

/** Fields of PATCH /api/groups/:groupId. A session that is not an
 * administrator may change only name, bulletin, unread, pinnedMessageId,
 * section and turnTimeoutMinutes (server/request-auth.ts). */
export interface GroupPatchRequest {
  name?: string;
  bulletin?: string;
  unread?: boolean;
  memberIds?: string[];
  defaultResponder?: GroupDefaultResponder;
  /** Direct-message channels only. */
  turnTimeoutMinutes?: number;
  /** Rooms only, and only until the room's folder is pinned. */
  cwd?: string;
  pinnedMessageId?: string | null;
  section?: string | null;
  resetAudience?: true;
}

/** Body of POST /api/threads/:threadId/respond: the person's answer to a
 * card (an approval, a question, a request). */
export interface RespondRequest {
  requestId: string;
  behavior: "allow" | "deny" | "answer";
  message?: string;
  reviewedSha256?: string;
  /** Each flag counts only when true; false is the same as absent. */
  always?: boolean;
  rememberCommand?: boolean;
  dismiss?: boolean;
}

/** What answering did. Some cards add more: a profile or model request may
 * still be settling, a late answer may be queued. */
export interface RespondResponse {
  ok: true;
  outcome: "allowed-once" | "rejected" | "answered" | "unavailable";
  alreadySettled?: boolean;
  dismissed?: true;
  late?: true;
  queued?: true;
  settlementPending?: true;
  message?: string;
}

const respond: z.ZodType<RespondResponse> = z.object({
  ok: z.literal(true),
  outcome: z.enum(["allowed-once", "rejected", "answered", "unavailable"]),
  alreadySettled: z.boolean().optional(),
  dismissed: z.literal(true).optional(),
  late: z.literal(true).optional(),
  queued: z.literal(true).optional(),
  settlementPending: z.literal(true).optional(),
  message: z.string().optional(),
});

export const roomRoutes = {
  patchGroup: route<GroupPatchRequest>()("PATCH", "/api/groups/:groupId", z.object({ group: recordWith<WireGroup>("a room", ["id", "name", "memberIds"]) })),
  respond: route<RespondRequest>()("POST", "/api/threads/:threadId/respond", respond),
} as const;
