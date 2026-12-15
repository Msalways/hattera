import { describe, expect, it, vi } from "vitest";

import { roomMemberApprovalMode, supportsApprovalMode, type ApprovalMode } from "../shared/approval-mode.ts";
import { requiredScope } from "./request-auth.ts";
import {
  checkRoomApprovalChange,
  createRoomTrustedApproval,
  memberApprovals,
  roomApprovalMode,
  roomTurnLevel,
} from "./room-approval.ts";
import { createRoomTurnLevels } from "./room-turn-level.ts";
import type { GroupRecord } from "./store.ts";

const engine = (driverKind: string) => (mode: ApprovalMode) => supportsApprovalMode(driverKind, mode);

describe("a member's level in a room with a level", () => {
  it("is the room's when the engine has it", () => {
    expect(roomMemberApprovalMode("auto", engine("claudeAgent"))).toEqual({ mode: "auto", stepDown: null });
    expect(roomMemberApprovalMode("edits", engine("claudeAgent"))).toEqual({ mode: "edits", stepDown: null });
    expect(roomMemberApprovalMode("full", engine("codex"))).toEqual({ mode: "full", stepDown: null });
  });

  it("steps down to the next level the engine has, and says why", () => {
    expect(roomMemberApprovalMode("edits", engine("codex"))).toEqual({ mode: "ask", stepDown: "no-edits" });
    expect(roomMemberApprovalMode("edits", engine("opencodeGo"))).toEqual({ mode: "ask", stepDown: "no-edits" });
    expect(roomMemberApprovalMode("full", engine("someEngineWithoutFull"))).toEqual({ mode: "auto", stepDown: "no-full" });
    // Custom is one engine's own settings, not a rung: anything else asks.
    expect(roomMemberApprovalMode("custom", engine("claudeAgent"))).toEqual({ mode: "ask", stepDown: "no-custom" });
  });

  it("is listed per member on the room, empty-handed without a room level", () => {
    const supportsFor = (botId: string) => engine(botId === "scout" ? "opencodeGo" : "claudeAgent");
    expect(memberApprovals({ memberIds: ["ada", "scout"] }, supportsFor)).toBeUndefined();
    expect(memberApprovals({ memberIds: ["ada", "scout"], approvalMode: "edits" }, supportsFor)).toEqual([
      { botId: "ada", mode: "edits", stepDown: null },
      { botId: "scout", mode: "ask", stepDown: "no-edits" },
    ]);
    // A Full grant still on its way runs, and reads, as Ask.
    expect(memberApprovals({ memberIds: ["ada"], approvalMode: "full",
      approvalGrant: { requestId: "r", mode: "full", phase: "confirmed" } }, supportsFor)).toEqual([{ botId: "ada", mode: "ask", stepDown: null }]);
  });
});

describe("the level a room turn is sent with", () => {
  const base = { guestDriven: false, supports: engine("claudeAgent"), peerInitiated: false };

  it("is today's level in a room without one (own, or a Chief's delegated level)", () => {
    const today = vi.fn(() => "full" as const);
    expect(roomTurnLevel({ ...base, roomMode: undefined, withoutRoomLevel: today })).toBe("full");
    expect(today).toHaveBeenCalledOnce();
  });

  it("is the room's level in a room with one, never the member's own or a Chief's", () => {
    // The member's own level (or a Chief's Full) is not read at all: the
    // room's level is both the floor and the ceiling there.
    const today = vi.fn(() => "full" as const);
    expect(roomTurnLevel({ ...base, roomMode: "auto", withoutRoomLevel: today })).toBe("auto");
    expect(roomTurnLevel({ ...base, roomMode: "ask", withoutRoomLevel: today })).toBe("ask");
    expect(today).not.toHaveBeenCalled();
  });

  it("asks on a turn a Cloud guest drives, whatever the room's level", () => {
    expect(roomTurnLevel({ ...base, guestDriven: true, roomMode: "full", withoutRoomLevel: () => "full" })).toBe("ask");
  });

  it("runs a hand-off turn in a Custom room as Approve for me, as any peer-started Custom turn", () => {
    expect(roomTurnLevel({ ...base, supports: engine("codex"), roomMode: "custom", peerInitiated: true, withoutRoomLevel: () => "ask" })).toBe("auto");
    expect(roomTurnLevel({ ...base, supports: engine("codex"), roomMode: "custom", withoutRoomLevel: () => "ask" })).toBe("custom");
  });

  it("takes a change from the next turn: a running turn keeps the level it was sent with", () => {
    const levels = createRoomTurnLevels();
    const room: Pick<GroupRecord, "approvalMode" | "approvalGrant"> = {};
    const release = levels.dispatched("room-1", "ada", roomTurnLevel({ ...base, roomMode: roomApprovalMode(room), withoutRoomLevel: () => "ask" }));
    room.approvalMode = "auto";
    expect(levels.forRequest("room-1", "ada", () => "auto")).toBe("ask");
    release();
    expect(roomTurnLevel({ ...base, roomMode: roomApprovalMode(room), withoutRoomLevel: () => "ask" })).toBe("auto");
  });
});

describe("setting a room's level over HTTP", () => {
  const ok = { group: {}, acknowledgeLocalAuto: undefined, working: false, memberOnThisComputer: false, widenRefused: false, provesPerson: true };

  it("sets Ask, Auto-accept edits and Approve for me, and clears the level", () => {
    for (const next of ["ask", "edits", "auto"] as const) expect(checkRoomApprovalChange({ ...ok, next })).toEqual({ ok: true, mode: next });
    expect(checkRoomApprovalChange({ ...ok, group: { approvalMode: "auto" }, next: null })).toEqual({ ok: true, mode: undefined });
  });

  it("never sets Full access or Custom, and never leaves Custom", () => {
    for (const next of ["full", "custom"]) expect(checkRoomApprovalChange({ ...ok, next })).toMatchObject({ ok: false, status: 403 });
    expect(checkRoomApprovalChange({ ...ok, group: { approvalMode: "custom" }, next: "ask" })).toMatchObject({ ok: false, status: 403 });
  });

  it("lowers Full only while the room is idle", () => {
    expect(checkRoomApprovalChange({ ...ok, group: { approvalMode: "full" }, next: "ask" })).toEqual({ ok: true, mode: "ask" });
    expect(checkRoomApprovalChange({ ...ok, group: { approvalMode: "full" }, working: true, next: "ask" })).toMatchObject({ ok: false, status: 409 });
  });

  it("widens only for a person: never from a bot's shell while bots work", () => {
    expect(checkRoomApprovalChange({ ...ok, widenRefused: true, next: "auto" })).toMatchObject({ ok: false, status: 409 });
    expect(checkRoomApprovalChange({ ...ok, working: true, provesPerson: false, next: "auto" })).toMatchObject({ ok: false, status: 409 });
    // The refusal names who is working and how to sign this browser in.
    const named = checkRoomApprovalChange({ ...ok, working: true, provesPerson: false, workingBots: ["Lumen"], next: "auto" });
    expect(named).toMatchObject({ ok: false, status: 409, code: "widen_needs_person", workingBots: ["Lumen"] });
    expect(!named.ok && named.error).toMatch(/^Lumen is working, and this browser is not signed in/);
    // Lowering stays open.
    expect(checkRoomApprovalChange({ ...ok, group: { approvalMode: "auto" }, widenRefused: true, next: "ask" })).toEqual({ ok: true, mode: "ask" });
  });

  it("needs the warning confirmed for Approve for me while a member works on this computer", () => {
    expect(checkRoomApprovalChange({ ...ok, memberOnThisComputer: true, next: "auto" })).toMatchObject({ ok: false, status: 400 });
    expect(checkRoomApprovalChange({ ...ok, memberOnThisComputer: true, acknowledgeLocalAuto: true, next: "auto" })).toEqual({ ok: true, mode: "auto" });
  });

  it("refuses a direct-message channel, an unknown level and a pending grant", () => {
    expect(checkRoomApprovalChange({ ...ok, group: { dm: true }, next: "auto" })).toMatchObject({ ok: false, status: 400 });
    expect(checkRoomApprovalChange({ ...ok, next: "everything" })).toMatchObject({ ok: false, status: 400 });
    expect(checkRoomApprovalChange({ ...ok, group: { approvalMode: "full", approvalGrant: { requestId: "r", mode: "full", phase: "prepared" } }, next: "ask" }))
      .toMatchObject({ ok: false, status: 409 });
  });

  it("is an admin route: a client session may not reach it", () => {
    expect(requiredScope("PATCH", "/api/groups/room-1/approval-mode")).toBe("admin");
  });
});

describe("Full access for a room over the desktop's private channel", () => {
  function fixture(working = false) {
    const groups = new Map<string, GroupRecord>([["room-1", {
      id: "room-1", threadId: "t", name: "Room", memberIds: ["ada"], defaultResponder: { kind: "everyone" },
      bulletin: "", unread: false, createdAt: 0,
    } as GroupRecord]]);
    const posted: Record<string, unknown>[] = [];
    const state = { working };
    const stopRoom = vi.fn(async () => {});
    const handle = createRoomTrustedApproval({
      group: (id) => groups.get(id),
      patchGroup: (id, patch) => {
        const group = groups.get(id);
        if (!group) return null;
        Object.assign(group, patch);
        for (const key of ["approvalMode", "approvalGrant"] as const) if (patch[key] === undefined) delete group[key];
        return group;
      },
      working: () => state.working,
      memberOnThisComputer: () => false,
      stopRoom,
      post: (message) => posted.push(message),
    });
    const room = () => groups.get("room-1")!;
    return { handle, posted, room, state, stopRoom };
  }
  const send = (handle: (message: Record<string, unknown>) => boolean, type: string, mode = "full", requestId = "req-1") =>
    handle({ type, requestId, groupId: "room-1", mode });

  it("goes live only after every phase, and runs as Ask until then", () => {
    const { handle, posted, room } = fixture();
    expect(send(handle, "approval-trusted-mode-set")).toBe(true);
    expect(posted.at(-1)).toMatchObject({ type: "approval-trusted-mode-result", ok: true, group: { id: "room-1", approvalMode: "full" } });
    for (const phase of ["confirm", "activate", "finalize"]) {
      expect(roomApprovalMode(room())).toBe("ask");
      send(handle, `approval-trusted-mode-${phase}`);
      expect(posted.at(-1)).toMatchObject({ type: `approval-trusted-mode-${phase}-result`, ok: true });
    }
    expect(roomApprovalMode(room())).toBe("ask");
    send(handle, "approval-trusted-mode-commit");
    expect(posted.at(-1)).toMatchObject({ type: "approval-trusted-mode-commit-result", ok: true, group: { approvalMode: "full" } });
    expect(roomApprovalMode(room())).toBe("full");
    expect(room().approvalGrant).toBeUndefined();
  });

  it("revokes to Ask on a phase out of order or a mismatched mode", () => {
    for (const wrong of [["approval-trusted-mode-activate", "full"], ["approval-trusted-mode-confirm", "custom"]] as const) {
      const { handle, posted, room } = fixture();
      send(handle, "approval-trusted-mode-set");
      send(handle, wrong[0], wrong[1]);
      expect(posted.at(-1)).toMatchObject({ ok: false });
      expect(room().approvalMode).toBe("ask");
      expect(room().approvalGrant).toBeUndefined();
    }
  });

  it("refuses to start or finish while the room works, revoking a grant in flight", () => {
    const busy = fixture(true);
    send(busy.handle, "approval-trusted-mode-set");
    expect(busy.posted.at(-1)).toMatchObject({ ok: false });
    expect(busy.room().approvalMode).toBeUndefined();

    const { handle, posted, room, state } = fixture();
    send(handle, "approval-trusted-mode-set");
    send(handle, "approval-trusted-mode-confirm");
    state.working = true;
    send(handle, "approval-trusted-mode-activate");
    expect(posted.at(-1)).toMatchObject({ ok: false });
    expect(roomApprovalMode(room())).toBe("ask");
  });

  it("ignores a stale request id without touching a newer grant", () => {
    const { handle, posted, room } = fixture();
    send(handle, "approval-trusted-mode-set");
    send(handle, "approval-trusted-mode-confirm", "full", "older");
    expect(posted.at(-1)).toMatchObject({ ok: false });
    expect(room().approvalGrant).toMatchObject({ requestId: "req-1", phase: "prepared" });
  });

  it("always takes Ask, and stops a room turn that was running at Full", async () => {
    const { handle, posted, room, state, stopRoom } = fixture();
    for (const phase of ["set", "confirm", "activate", "finalize", "commit"]) send(handle, `approval-trusted-mode-${phase}`);
    state.working = true;
    send(handle, "approval-trusted-mode-set", "ask", "req-2");
    expect(roomApprovalMode(room())).toBe("ask");
    await vi.waitFor(() => expect(posted.at(-1)).toMatchObject({ type: "approval-trusted-mode-result", ok: true, group: { approvalMode: "ask" } }));
    expect(stopRoom).toHaveBeenCalledWith("room-1");
  });

  it("leaves a bot's message to the bot handler", () => {
    const { handle } = fixture();
    expect(handle({ type: "approval-trusted-mode-set", requestId: "r", botId: "ada", mode: "full" })).toBe(false);
  });
});
