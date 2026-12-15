// A room's own permission level (SV-08).
//
// Without it each member ran a room turn at its own bot level, so a member on
// "Ask for approval" asked about every file it read in the room and the room
// had no control for it. A room level is set once, by an admin, and applies
// to every member turn in that room from the next turn on.
//
// The rule, in one place:
// - A room with no level: nothing changes. Each member runs at its own level,
//   raised by a Chief of Staff's delegated level as before (delegatedLevel).
// - A room with a level: every member turn in it runs at the room's level,
//   stepped down to the next level the member's engine implements
//   (roomMemberApprovalMode). The member's own level and a Chief's delegated
//   level do not apply there, in either direction. The person chose a level
//   for this room, so nothing else raises a turn above it, and the room is
//   what removes the friction a Chief's level used to remove. This is the
//   safest rule that still lets the owner set "Approve for me" once.
// - A turn a Cloud guest drives always asks (cloudGuestDriven), whatever the
//   room's level.
// - Full access and Custom on a room are trusted grants, as on a bot: only
//   the desktop's private channel can make them, through the same prepare,
//   confirm, activate, finalize and commit phases, and until the last one
//   the room runs as Ask. HTTP can only set Ask, Auto-accept edits and
//   Approve for me, can never leave Custom, and widening still has to prove
//   a person asked (widenRefused).
// - A change applies from the next turn: the level a turn was sent with is
//   recorded when it is dispatched (room-turn-level.ts) and its permission
//   requests are judged at that level.
//
// Routing (P2-23) is untouched: this decides the level a member's room turn
// runs at, never which engine a delegated writer run may use.
import {
  APPROVAL_MODES,
  isApprovalMode,
  roomMemberApprovalMode,
  type ApprovalMode,
} from "../shared/approval-mode.ts";
import type { RoomMemberApproval } from "../shared/wire.ts";
import { approvalModeForOrigin } from "./auto-approve.ts";
import { widenNeedsPerson, type WidenRefusal } from "./request-auth.ts";
import type { GroupRecord } from "./store.ts";

type Supports = (mode: ApprovalMode) => boolean;

/** The level a room's members run at now, or undefined when the room has
 * none. A Full or Custom grant still on its way runs as Ask. */
export function roomApprovalMode(group: Pick<GroupRecord, "approvalMode" | "approvalGrant">): ApprovalMode | undefined {
  if (group.approvalGrant) return "ask";
  return isApprovalMode(group.approvalMode) ? group.approvalMode : undefined;
}

/** One member's level in a room that has one, and why when it is lower. A
 * turn a teammate's hand-off started on Custom runs as Approve for me, as
 * any peer-started Custom turn does (approvalModeForOrigin). */
export function roomMemberLevel(roomMode: ApprovalMode, supports: Supports, peerInitiated = false): Omit<RoomMemberApproval, "botId"> {
  const stepped = roomMemberApprovalMode(roomMode, supports);
  return { mode: approvalModeForOrigin(stepped.mode, { peerInitiated }), stepDown: stepped.stepDown };
}

/** The level one member's room turn is sent with. */
export function roomTurnLevel(input: {
  /** roomApprovalMode of the room the turn runs in. */
  roomMode: ApprovalMode | undefined;
  guestDriven: boolean;
  /** Whether the member's engine for this turn implements a level. */
  supports: Supports;
  peerInitiated: boolean;
  /** Today's rule for a room without a level: the member's own level, or a
   * Chief's delegated level. Read only when the room has none. */
  withoutRoomLevel: () => ApprovalMode;
}): ApprovalMode {
  if (input.guestDriven) return "ask";
  if (input.roomMode === undefined) return input.withoutRoomLevel();
  return roomMemberLevel(input.roomMode, input.supports, input.peerInitiated).mode;
}

/** Each member's level for the room's wire shape; empty without a level. */
export function memberApprovals(group: Pick<GroupRecord, "approvalMode" | "approvalGrant" | "memberIds">, supportsFor: (botId: string) => Supports): RoomMemberApproval[] | undefined {
  const mode = roomApprovalMode(group);
  if (mode === undefined) return undefined;
  return group.memberIds.map((botId) => ({ botId, ...roomMemberLevel(mode, supportsFor(botId)) }));
}

const RANK: Record<ApprovalMode, number> = { ask: 0, edits: 1, auto: 2, full: 3, custom: 4 };

export type RoomApprovalRefusal = { status: number; error: string } & Partial<Omit<WidenRefusal, "error">>;

/** Whether an HTTP request may set a room's level (null to clear it), the
 * room twin of the thread PATCH rules. Auth that is the caller's to judge
 * (admin scope, Cloud owner) is checked before this. */
export function checkRoomApprovalChange(input: {
  group: Pick<GroupRecord, "dm" | "approvalMode" | "approvalGrant">;
  next: unknown;
  acknowledgeLocalAuto: unknown;
  working: boolean;
  /** Any member works on this computer (computer "local"). */
  memberOnThisComputer: boolean;
  /** widenRefused: a widening the request cannot prove a person made. */
  widenRefused: boolean;
  /** The request proves a person made it (provesPerson). */
  provesPerson: boolean;
  /** Who is working, named in a widening's refusal. */
  workingBots?: readonly string[];
}): { ok: true; mode: ApprovalMode | undefined } | ({ ok: false } & RoomApprovalRefusal) {
  const refuse = (status: number, error: string) => ({ ok: false as const, status, error });
  if (input.group.dm) return refuse(400, "direct-message channels do not have a permission level");
  if (input.next !== null && !isApprovalMode(input.next)) return refuse(400, `mode must be one of ${APPROVAL_MODES.join(", ")}, or null`);
  if (input.acknowledgeLocalAuto !== undefined && typeof input.acknowledgeLocalAuto !== "boolean") return refuse(400, "acknowledgeLocalAuto must be a boolean");
  const next = input.next === null ? undefined : input.next;
  if (input.group.approvalGrant) return refuse(409, "The room's permission level is still being confirmed");
  const current = input.group.approvalMode ?? undefined;
  if (next === current) return { ok: true, mode: next };
  // Full and Custom are made, and Custom is left, only through the desktop's
  // private channel. HTTP is reachable from a bot's own shell.
  if (next === "full" || next === "custom") return refuse(403, "Full access and Custom for a room need Hattera on this computer");
  if (current === "custom") return refuse(403, "Leaving Custom for a room needs Hattera on this computer");
  // A turn sent at Full keeps it until it ends; the change waits for a stop.
  if (current === "full" && input.working) return refuse(409, "Stop the room's turn before changing its permission level");
  // Clearing the level lets each member run at its own, which may be higher.
  const widens = next === undefined || current === undefined || RANK[next] > RANK[current];
  if (widens && (input.widenRefused || (input.working && !input.provesPerson))) {
    return { ok: false, status: 409, ...widenNeedsPerson(input.workingBots ?? []) };
  }
  if (next === "auto" && input.memberOnThisComputer && input.acknowledgeLocalAuto !== true) {
    return refuse(400, "Auto mode on this computer requires confirming the warning first (acknowledgeLocalAuto)");
  }
  return { ok: true, mode: next };
}

type RoomGrant = NonNullable<GroupRecord["approvalGrant"]>;

export interface RoomTrustedApprovalDeps {
  group: (groupId: string) => GroupRecord | undefined;
  patchGroup: (groupId: string, patch: Pick<GroupRecord, "approvalMode" | "approvalGrant">) => GroupRecord | null;
  working: (group: GroupRecord) => boolean;
  memberOnThisComputer: (group: GroupRecord) => boolean;
  /** Stops every turn in the room (an elevated level revoked while one runs). */
  stopRoom: (groupId: string) => Promise<void>;
  post: (message: Record<string, unknown>) => void;
}

const REQUEST_ID = /^[A-Za-z0-9_-]{1,80}$/;
const GROUP_ID = /^[\w-]{1,128}$/;

/** The room's half of handleDesktopTrustedApprovalMessage: the same message
 * types and phases as a bot's, addressed by `groupId`. Returns false for a
 * message that is not a room's. */
export function createRoomTrustedApproval(deps: RoomTrustedApprovalDeps) {
  const wire = (group: GroupRecord) => ({ id: group.id, approvalMode: group.approvalMode ?? null });
  const revoke = (group: GroupRecord) => deps.patchGroup(group.id, { approvalMode: "ask", approvalGrant: undefined });
  const advance = (group: GroupRecord, grant: RoomGrant) => {
    deps.patchGroup(group.id, { approvalMode: group.approvalMode, approvalGrant: grant });
  };
  const PHASES: Record<string, { from: RoomGrant["phase"]; to: RoomGrant["phase"] | null; result: string; idle: boolean }> = {
    "approval-trusted-mode-confirm": { from: "prepared", to: "confirmed", result: "approval-trusted-mode-confirm-result", idle: false },
    "approval-trusted-mode-activate": { from: "confirmed", to: "activated", result: "approval-trusted-mode-activate-result", idle: true },
    "approval-trusted-mode-finalize": { from: "activated", to: "committed", result: "approval-trusted-mode-finalize-result", idle: true },
    "approval-trusted-mode-commit": { from: "committed", to: null, result: "approval-trusted-mode-commit-result", idle: true },
  };

  return function handle(message: Record<string, unknown>): boolean {
    if (!("groupId" in message)) return false;
    const requestId = typeof message.requestId === "string" && REQUEST_ID.test(message.requestId) ? message.requestId : null;
    const groupId = typeof message.groupId === "string" && GROUP_ID.test(message.groupId) ? message.groupId : null;
    const type = typeof message.type === "string" ? message.type : "";
    const phase = PHASES[type];
    if (phase) {
      if (!requestId) return true;
      const mode = message.mode === "full" || message.mode === "custom" ? message.mode : null;
      const group = groupId ? deps.group(groupId) : undefined;
      const grant = group?.approvalGrant;
      const answer = (ok: boolean, error?: string) => deps.post({
        type: phase.result, requestId, ok,
        ...(error ? { error } : {}),
        ...(ok && phase.to === null && group ? { group: wire(deps.group(group.id) ?? group) } : {}),
      });
      if (!group || !grant || grant.requestId !== requestId) {
        answer(false, "The approval change no longer matches this room");
        return true;
      }
      // A matching journal whose other fields disagree is ambiguous: revoke
      // this request only, to Ask, as a bot's is.
      if (!mode || grant.mode !== mode || grant.phase !== phase.from || group.approvalMode !== mode) {
        revoke(group);
        answer(false, "The approval change no longer matches this room");
        return true;
      }
      if (phase.idle && deps.working(group)) {
        revoke(group);
        answer(false, "Stop the room's turn before changing its permission level");
        return true;
      }
      if (phase.to) advance(group, { ...grant, phase: phase.to });
      else deps.patchGroup(group.id, { approvalMode: mode, approvalGrant: undefined });
      answer(true);
      return true;
    }
    if (type !== "approval-trusted-mode-set") return false;
    if (!requestId) return true;
    const respond = (result: { ok: boolean; group?: GroupRecord; error?: string }) => deps.post({
      type: "approval-trusted-mode-result",
      requestId,
      ok: result.ok,
      ...(result.group ? { group: wire(result.group) } : {}),
      ...(result.error ? { error: result.error } : {}),
    });
    const group = groupId ? deps.group(groupId) : undefined;
    if (!group || group.dm) {
      respond({ ok: false, error: "No such room" });
      return true;
    }
    const mode = isApprovalMode(message.mode) ? message.mode : null;
    if (!mode) {
      respond({ ok: false, error: "The approval mode is invalid" });
      return true;
    }
    const current = group.approvalMode ?? undefined;
    const elevated = (value: ApprovalMode | undefined) => value === "full" || value === "custom";
    // Ask always lands: it is how Electron revokes a request whose answer was
    // lost. An elevated level, or a pending grant, revoked under a running
    // turn stops that turn, since it was sent at the old level.
    if (mode === "ask") {
      const wasElevated = elevated(current) || Boolean(group.approvalGrant);
      const updated = deps.patchGroup(group.id, { approvalMode: "ask", approvalGrant: undefined })!;
      if (wasElevated && deps.working(group)) {
        void deps.stopRoom(group.id).then(
          () => respond({ ok: true, group: deps.group(group.id) ?? updated }),
          () => respond({ ok: false, error: "The room was set to Ask, but its running turn could not be stopped" }),
        );
      } else respond({ ok: true, group: updated });
      return true;
    }
    if (group.approvalGrant) {
      respond({ ok: false, error: "The room's permission level is still being confirmed" });
      return true;
    }
    if (deps.working(group) && (elevated(mode) || elevated(current))) {
      respond({ ok: false, error: "Stop the room's turn before changing its permission level" });
      return true;
    }
    if (mode === "auto" && current !== "auto" && deps.memberOnThisComputer(group) && message.acknowledgeLocalAuto !== true) {
      respond({ ok: false, error: "Auto mode on this computer requires confirming the warning" });
      return true;
    }
    // Full and Custom are saved inert: the room runs as Ask until the commit.
    const updated = deps.patchGroup(group.id, {
      approvalMode: mode,
      approvalGrant: elevated(mode) ? { requestId, mode: mode as RoomGrant["mode"], phase: "prepared" } : undefined,
    })!;
    respond({ ok: true, group: updated });
    return true;
  };
}
