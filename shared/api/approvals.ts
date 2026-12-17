// "Approve for me everywhere" (SV-11): one Settings switch, admin only.
//
// GET /api/approvals/approve-for-me says whether it is on and what turning
// it on would do now. PUT turns it on or off. On: every bot and room on Ask
// or Auto-accept edits moves to Approve for me (a bot whose engine has no
// automatic review stays and says so); Full access and Custom are left as
// they are; new bots and new rooms start on Approve for me. Off: nothing is
// lowered, only those defaults stop.
import { z } from "zod";
import { APPROVAL_MODES, type ApprovalMode } from "../approval-mode.ts";
import { route } from "./contract.ts";

/** What the switch does, or did, to one bot or room.
 * - moved: from Ask or Auto-accept edits to Approve for me
 * - already: nothing on Ask or Auto-accept edits left to move
 * - higher: on Full access or Custom, left as it is
 * - no-engine: its engine has no automatic review, so it stays
 * - confirming: a Full access or Custom change is still being confirmed
 * - own-levels: a room with no level of its own; each bot runs at its own */
export const APPROVE_FOR_ME_OUTCOMES = ["moved", "already", "higher", "no-engine", "confirming", "own-levels"] as const;
export type ApproveForMeOutcome = (typeof APPROVE_FOR_ME_OUTCOMES)[number];

export interface ApproveForMeEntry {
  id: string;
  name: string;
  /** The level before the switch (a room with no level has none). */
  from: ApprovalMode | null;
  outcome: ApproveForMeOutcome;
  /** It works on this computer: moving it needs the local warning confirmed. */
  local: boolean;
}

export interface ApproveForMeStatus {
  on: boolean;
  /** What turning the switch on does now (when on: what it did to anything
   * still left to move). */
  bots: ApproveForMeEntry[];
  rooms: ApproveForMeEntry[];
  /** Something that would move works on this computer, and the person has
   * not confirmed the warning for this switch yet. */
  needsLocalWarning: boolean;
}

export interface ApproveForMeRequest {
  on: boolean;
  /** The person saw the warning for bots working on this computer. */
  acknowledgeLocalAuto?: boolean;
}

const entry: z.ZodType<ApproveForMeEntry> = z.object({
  id: z.string(),
  name: z.string(),
  from: z.enum(APPROVAL_MODES).nullable(),
  outcome: z.enum(APPROVE_FOR_ME_OUTCOMES),
  local: z.boolean(),
});

const status: z.ZodType<ApproveForMeStatus> = z.object({
  on: z.boolean(),
  bots: z.array(entry),
  rooms: z.array(entry),
  needsLocalWarning: z.boolean(),
});

// "Apply all in this turn" and "Skip all" (SV-06): the owner answers the
// open file-edit approvals of one turn at once, from the turn's edit card or
// the Needs you tray. The client names the cards it showed when the owner
// clicked, and only those are answered: a card the turn raises after the
// click is never answered by it. Each card is answered the same way as
// POST /api/threads/:threadId/respond, one after the other, with the same
// rules for who may answer.

/** At most this many cards in one answer. */
export const TURN_ANSWER_MAX_CARDS = 100;

/** Why a card the client named was not answered:
 * - settled: it was answered, dismissed or expired already
 * - other-turn: it belongs to another turn
 * - not-edit: it is not a file-edit approval (a command, a send, a question)
 * - missing: no card in this conversation has that request id
 * - refused: the caller may not answer it (the reason is in `message`) */
export const TURN_ANSWER_SKIPS = ["settled", "other-turn", "not-edit", "missing", "refused"] as const;
export type TurnAnswerSkip = (typeof TURN_ANSWER_SKIPS)[number];

export interface TurnAnswerRequest {
  turnId: string;
  /** allow: Apply all in this turn. deny: Skip all. */
  behavior: "allow" | "deny";
  /** The request ids of the edit cards the owner saw open when they clicked. */
  requestIds: string[];
}

export interface TurnAnswerResponse {
  /** Each card answered, in the order given, with what the engine did. */
  answered: Array<{ requestId: string; outcome: "allowed-once" | "rejected" | "answered" | "unavailable" }>;
  skipped: Array<{ requestId: string; reason: TurnAnswerSkip; message?: string }>;
}

const turnAnswer: z.ZodType<TurnAnswerResponse> = z.object({
  answered: z.array(z.object({
    requestId: z.string(),
    outcome: z.enum(["allowed-once", "rejected", "answered", "unavailable"]),
  })),
  skipped: z.array(z.object({
    requestId: z.string(),
    reason: z.enum(TURN_ANSWER_SKIPS),
    message: z.string().optional(),
  })),
});

export const approvalRoutes = {
  /** Apply all in this turn, or Skip all (SV-06). */
  answerTurn: route<TurnAnswerRequest>()("POST", "/api/threads/:threadId/answer-turn", turnAnswer),
  approveForMe: route()("GET", "/api/approvals/approve-for-me", status),
  setApproveForMe: route<ApproveForMeRequest>()("PUT", "/api/approvals/approve-for-me", status),
} as const;
