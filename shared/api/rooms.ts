// Contracts for room (group) routes and thread routes the UI calls most:
// PATCH /api/groups/:groupId and POST /api/threads/:threadId/respond.
import { z } from "zod";
import { APPROVAL_MODES, type ApprovalMode } from "../approval-mode.ts";
import type { ShowsIn } from "../shows-in.ts";
import type { GroupDefaultResponder, RoomMemberApproval, WireGroup } from "../wire.ts";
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
  /** SV-10, admin only: personal, code, or both (null is both too). */
  showsIn?: ShowsIn | null;
  resetAudience?: true;
}

/** Body of POST /api/threads/:threadId/respond: the person's answer to a
 * card (an approval, a question, a request). */
export interface RespondRequest {
  requestId: string;
  behavior: "allow" | "deny" | "answer";
  message?: string;
  /** With a denial: the person's own words, sent to the bot as the reason
   * and kept on the card. */
  note?: string;
  reviewedSha256?: string;
  /** Each flag counts only when true; false is the same as absent. */
  always?: boolean;
  /** The lasting yes the person picked, by its id on the card. */
  lastingId?: string;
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

/** Body of PATCH /api/groups/:groupId/approval-mode (SV-08), admin only.
 * Null clears the room's level: each member runs at its own again. Full
 * access and Custom are refused here; only the desktop's private channel
 * sets them. */
export interface RoomApprovalModeRequest {
  mode: ApprovalMode | null;
  /** Approve for me while a member works on this computer: the person saw
   * the warning. */
  acknowledgeLocalAuto?: boolean;
}

const approvalMode = z.enum(APPROVAL_MODES);

export const roomMemberApprovalSchema: z.ZodType<RoomMemberApproval> = z.object({
  botId: z.string(),
  mode: approvalMode,
  stepDown: z.enum(["no-edits", "no-full", "no-custom"]).nullable(),
});

/** A room as this route answers it: the shape check every room route uses,
 * plus the two SV-08 fields checked field by field. */
const roomWithApproval = recordWith<WireGroup>("a room", ["id", "name", "memberIds"]).and(z.object({
  approvalMode: approvalMode.nullable(),
  memberApproval: z.array(roomMemberApprovalSchema),
})) as z.ZodType<WireGroup & { approvalMode: ApprovalMode | null; memberApproval: RoomMemberApproval[] }>;

export const roomRoutes = {
  /** SV-12, admin only: whether the room's lead reviews its members' risky
   * requests under Approve for me. */
  setLeadReview: route<{ on: boolean }>()("PATCH", "/api/groups/:groupId/lead-review", z.object({ group: recordWith<WireGroup>("a room", ["id", "name", "memberIds"]) })),
  setApprovalMode: route<RoomApprovalModeRequest>()("PATCH", "/api/groups/:groupId/approval-mode", z.object({ group: roomWithApproval })),
  patchGroup: route<GroupPatchRequest>()("PATCH", "/api/groups/:groupId", z.object({ group: recordWith<WireGroup>("a room", ["id", "name", "memberIds"]) })),
  respond: route<RespondRequest>()("POST", "/api/threads/:threadId/respond", respond),
} as const;
