// "Approve for me everywhere" (SV-11): one Settings switch that moves every
// bot and room on Ask or Auto-accept edits to Approve for me, and makes it
// the level new bots and new rooms start on.
//
// The rules, in one place:
// - Only Ask and Auto-accept edits move. Full access and Custom are higher
//   and are left as they are; the switch never touches the trusted desktop
//   path that makes them.
// - A bot moves where its engine has an automatic reviewer
//   (hasNativeAutoReview). On any other engine Approve for me behaves as Ask,
//   or (Antigravity) is offered only as full access, so the bot stays and
//   the report says why.
// - A bot's own default moves, and each of its conversations with a level of
//   its own on Ask or Auto-accept edits moves with it.
// - A room with a level of its own on Ask or Auto-accept edits moves. A room
//   with none keeps each bot's own level (which may be higher, through a
//   Chief), so it is left alone.
// - Anything working on this computer moves only once the person has
//   confirmed the local warning (acknowledgeLocalAuto), as for one bot. The
//   switch refuses as a whole without it, so nothing moves half way.
// - Turning it on is a widening: the caller must prove a person asked
//   (widenRefused), as the bot and room level routes do. Turning it off
//   lowers nothing: it only stops new bots and rooms starting on Approve for
//   me. Any one bot or room can still be lowered afterwards.
// - Cloud guests' turns still ask (cloudGuestDriven is applied per turn,
//   whatever the level), and a bot's own questions always reach a person.
import { hasNativeAutoReview, type ApprovalMode } from "../shared/approval-mode.ts";
import type { ApproveForMeEntry, ApproveForMeOutcome, ApproveForMeStatus } from "../shared/api/approvals.ts";
import { widenNeedsPerson, type WidenRefusal } from "./request-auth.ts";

/** A bot as the switch reads it. */
export interface BotLevels {
  id: string;
  name: string;
  /** The bot's own default level. */
  mode: ApprovalMode;
  /** Levels of its conversations that have one of their own. */
  threadModes: readonly ApprovalMode[];
  driverKind: string | undefined;
  local: boolean;
  /** A Full access or Custom grant is still on its way. */
  confirming: boolean;
}

/** A room (not a direct message) as the switch reads it. */
export interface RoomLevels {
  id: string;
  name: string;
  mode: ApprovalMode | undefined;
  memberLocal: boolean;
  confirming: boolean;
}

const movable = (mode: ApprovalMode) => mode === "ask" || mode === "edits";

/** Whether an engine can run Approve for me as its name says. */
export function engineOffersApproveForMe(driverKind: string | undefined): boolean {
  return hasNativeAutoReview(driverKind);
}

export function planBot(bot: BotLevels): ApproveForMeOutcome {
  if (bot.confirming) return "confirming";
  if (bot.mode === "full" || bot.mode === "custom") return "higher";
  if (!movable(bot.mode) && !bot.threadModes.some(movable)) return "already";
  if (!engineOffersApproveForMe(bot.driverKind)) return "no-engine";
  return "moved";
}

export function planRoom(room: RoomLevels): ApproveForMeOutcome {
  if (room.confirming) return "confirming";
  if (room.mode === undefined) return "own-levels";
  if (room.mode === "full" || room.mode === "custom") return "higher";
  return movable(room.mode) ? "moved" : "already";
}

export function planApproveForMe(input: { bots: readonly BotLevels[]; rooms: readonly RoomLevels[]; localAcknowledged: boolean }): Omit<ApproveForMeStatus, "on"> {
  const bots = input.bots.map((bot): ApproveForMeEntry => ({ id: bot.id, name: bot.name, from: bot.mode, outcome: planBot(bot), local: bot.local }));
  const rooms = input.rooms.map((room): ApproveForMeEntry => ({ id: room.id, name: room.name, from: room.mode ?? null, outcome: planRoom(room), local: room.memberLocal }));
  const localMoves = [...bots, ...rooms].some((entry) => entry.outcome === "moved" && entry.local);
  return { bots, rooms, needsLocalWarning: localMoves && !input.localAcknowledged };
}

export interface ApproveForMeSettings {
  on: boolean;
  /** The person confirmed the local warning for this switch. */
  localAcknowledged: boolean;
  /** The switch, not the person, put Approve for me in the new-bot
   * template: turning it off takes that back out. */
  templateRaised: boolean;
}

export interface ApproveForMeDeps {
  bots(): BotLevels[];
  rooms(): RoomLevels[];
  settings(): ApproveForMeSettings;
  saveSettings(settings: ApproveForMeSettings): void;
  /** Move one bot's default and its conversations on Ask or Auto-accept
   * edits to Approve for me, in one durable write. */
  raiseBot(botId: string): void;
  raiseRoom(groupId: string): void;
  /** The level new bots start on in the new-bot template, or undefined. */
  templateLevel(): ApprovalMode | undefined;
  setTemplateLevel(mode: ApprovalMode | undefined): void;
}

export type ApproveForMeRefusal = { status: number; error: string } & Partial<Omit<WidenRefusal, "error">>;

export function createApproveForMe(deps: ApproveForMeDeps) {
  const status = (): ApproveForMeStatus => {
    const settings = deps.settings();
    return { on: settings.on, ...planApproveForMe({ bots: deps.bots(), rooms: deps.rooms(), localAcknowledged: settings.localAcknowledged }) };
  };

  return {
    status,
    on: () => deps.settings().on,
    /** Turn the switch on or off. `widenRefused`: the request cannot prove
     * a person made it while a bot works. */
    set(input: { on: unknown; acknowledgeLocalAuto: unknown; widenRefused: boolean; workingBots?: readonly string[] }): { ok: true; status: ApproveForMeStatus } | ({ ok: false } & ApproveForMeRefusal) {
      if (typeof input.on !== "boolean") return { ok: false, status: 400, error: "on must be true or false" };
      if (input.acknowledgeLocalAuto !== undefined && typeof input.acknowledgeLocalAuto !== "boolean") {
        return { ok: false, status: 400, error: "acknowledgeLocalAuto must be true or false" };
      }
      const settings = deps.settings();
      if (!input.on) {
        if (settings.templateRaised && deps.templateLevel() === "auto") deps.setTemplateLevel(undefined);
        deps.saveSettings({ ...settings, on: false, templateRaised: false });
        return { ok: true, status: status() };
      }
      if (input.widenRefused) return { ok: false, status: 409, ...widenNeedsPerson(input.workingBots ?? []) };
      const acknowledged = settings.localAcknowledged || input.acknowledgeLocalAuto === true;
      const plan = planApproveForMe({ bots: deps.bots(), rooms: deps.rooms(), localAcknowledged: acknowledged });
      if (plan.needsLocalWarning) {
        return { ok: false, status: 400, error: "Approve for me on this computer requires confirming the warning first (acknowledgeLocalAuto)" };
      }
      for (const bot of plan.bots) if (bot.outcome === "moved") deps.raiseBot(bot.id);
      for (const room of plan.rooms) if (room.outcome === "moved") deps.raiseRoom(room.id);
      const template = deps.templateLevel();
      const raiseTemplate = template === undefined || movable(template);
      if (raiseTemplate) deps.setTemplateLevel("auto");
      deps.saveSettings({ on: true, localAcknowledged: acknowledged, templateRaised: settings.templateRaised || raiseTemplate });
      return { ok: true, status: status() };
    },
    /** The level a room an admin just made starts on, or undefined to keep
     * today's (each bot's own). Only while the switch is on, and on this
     * computer only once the warning was confirmed. */
    newRoomLevel(room: { dm?: boolean; memberLocal: boolean; byAdmin: boolean }): ApprovalMode | undefined {
      const settings = deps.settings();
      if (!settings.on || room.dm || !room.byAdmin) return undefined;
      if (room.memberLocal && !settings.localAcknowledged) return undefined;
      return "auto";
    },
  };
}

export type ApproveForMe = ReturnType<typeof createApproveForMe>;
