// "Approve for me everywhere" (SV-11): what the switch moves, what it leaves,
// and when it refuses. The server wiring is server/approve-for-me.e2e.test.ts.
import { describe, expect, it } from "vitest";

import type { ApprovalMode } from "../shared/approval-mode.ts";
import { createApproveForMe, planApproveForMe, type ApproveForMeSettings, type BotLevels, type RoomLevels } from "./approve-for-me.ts";

const bot = (id: string, mode: ApprovalMode, extra: Partial<BotLevels> = {}): BotLevels =>
  ({ id, name: id, mode, threadModes: [], driverKind: "claudeAgent", local: false, confirming: false, ...extra });
const room = (id: string, mode: ApprovalMode | undefined, extra: Partial<RoomLevels> = {}): RoomLevels =>
  ({ id, name: id, mode, memberLocal: false, confirming: false, ...extra });

function harness(bots: BotLevels[], rooms: RoomLevels[], template?: ApprovalMode) {
  let settings: ApproveForMeSettings = { on: false, localAcknowledged: false, templateRaised: false };
  let templateLevel = template;
  const raisedBots: string[] = [];
  const raisedRooms: string[] = [];
  const service = createApproveForMe({
    bots: () => bots,
    rooms: () => rooms,
    settings: () => settings,
    saveSettings: (next) => { settings = next; },
    raiseBot: (id) => { raisedBots.push(id); },
    raiseRoom: (id) => { raisedRooms.push(id); },
    templateLevel: () => templateLevel,
    setTemplateLevel: (mode) => { templateLevel = mode; },
  });
  return { service, raisedBots, raisedRooms, template: () => templateLevel, settings: () => settings };
}

describe("planApproveForMe", () => {
  it("moves Ask and Auto-accept edits, leaves Full access and Custom, and names engines without a reviewer", () => {
    const plan = planApproveForMe({
      bots: [
        bot("ask", "ask"), bot("edits", "edits"), bot("full", "full"), bot("custom", "custom", { driverKind: "codex" }),
        bot("auto", "auto"), bot("autoAskThread", "auto", { threadModes: ["ask"] }),
        bot("gemini", "ask", { driverKind: "geminiAgent" }), bot("antigravity", "ask", { driverKind: "antigravityAgent" }),
        bot("pending", "ask", { confirming: true }),
      ],
      rooms: [room("rAsk", "ask"), room("rEdits", "edits"), room("rFull", "full"), room("rCustom", "custom"), room("rAuto", "auto"), room("rNone", undefined)],
      localAcknowledged: false,
    });
    expect(Object.fromEntries(plan.bots.map((entry) => [entry.id, entry.outcome]))).toEqual({
      ask: "moved", edits: "moved", full: "higher", custom: "higher", auto: "already", autoAskThread: "moved",
      gemini: "no-engine", antigravity: "no-engine", pending: "confirming",
    });
    expect(Object.fromEntries(plan.rooms.map((entry) => [entry.id, entry.outcome]))).toEqual({
      rAsk: "moved", rEdits: "moved", rFull: "higher", rCustom: "higher", rAuto: "already", rNone: "own-levels",
    });
    expect(plan.needsLocalWarning).toBe(false);
  });

  it("asks for the local warning only when something on this computer would move", () => {
    const local = (localAcknowledged: boolean, mode: ApprovalMode) =>
      planApproveForMe({ bots: [bot("here", mode, { local: true })], rooms: [], localAcknowledged }).needsLocalWarning;
    expect(local(false, "ask")).toBe(true);
    expect(local(true, "ask")).toBe(false);
    expect(local(false, "full")).toBe(false);
    expect(planApproveForMe({ bots: [], rooms: [room("r", "edits", { memberLocal: true })], localAcknowledged: false }).needsLocalWarning).toBe(true);
  });
});

describe("the switch", () => {
  it("moves what it may, raises the new-bot template, and keeps the defaults until turned off", () => {
    const h = harness([bot("a", "ask"), bot("f", "full"), bot("g", "ask", { driverKind: "geminiAgent" })], [room("r", "edits"), room("rf", "full")]);
    const on = h.service.set({ on: true, acknowledgeLocalAuto: undefined, widenRefused: false });
    expect(on.ok).toBe(true);
    expect(h.raisedBots).toEqual(["a"]);
    expect(h.raisedRooms).toEqual(["r"]);
    expect(h.template()).toBe("auto");
    expect(h.service.newRoomLevel({ memberLocal: false, byAdmin: true })).toBe("auto");

    // Off lowers nothing: only the defaults stop.
    const off = h.service.set({ on: false, acknowledgeLocalAuto: undefined, widenRefused: false });
    expect(off.ok && off.status.on).toBe(false);
    expect(h.template()).toBeUndefined();
    expect(h.service.newRoomLevel({ memberLocal: false, byAdmin: true })).toBeUndefined();
    expect(h.raisedBots).toEqual(["a"]);
  });

  it("leaves a template the person set to Approve for me when turned off", () => {
    const h = harness([], [], "auto");
    h.service.set({ on: true, acknowledgeLocalAuto: undefined, widenRefused: false });
    h.service.set({ on: false, acknowledgeLocalAuto: undefined, widenRefused: false });
    expect(h.template()).toBe("auto");
  });

  it("refuses as a whole without the local warning, and without a person while a bot works", () => {
    const h = harness([bot("a", "ask"), bot("here", "ask", { local: true })], []);
    const refused = h.service.set({ on: true, acknowledgeLocalAuto: undefined, widenRefused: false });
    expect(refused).toMatchObject({ ok: false, status: 400 });
    expect(h.raisedBots).toEqual([]);
    expect(h.settings().on).toBe(false);
    expect(h.service.set({ on: true, acknowledgeLocalAuto: true, widenRefused: true, workingBots: ["Pip"] }))
      .toMatchObject({ ok: false, status: 409, code: "widen_needs_person", workingBots: ["Pip"], error: expect.stringMatching(/^Pip is working/) });
    expect(h.raisedBots).toEqual([]);

    expect(h.service.set({ on: true, acknowledgeLocalAuto: true, widenRefused: false }).ok).toBe(true);
    expect(h.raisedBots).toEqual(["a", "here"]);
    expect(h.service.newRoomLevel({ memberLocal: true, byAdmin: true })).toBe("auto");
  });

  it("starts no room on Approve for me that a member made, a direct message, or a local room without the warning", () => {
    const h = harness([], []);
    h.service.set({ on: true, acknowledgeLocalAuto: undefined, widenRefused: false });
    expect(h.service.newRoomLevel({ memberLocal: false, byAdmin: false })).toBeUndefined();
    expect(h.service.newRoomLevel({ dm: true, memberLocal: false, byAdmin: true })).toBeUndefined();
    expect(h.service.newRoomLevel({ memberLocal: true, byAdmin: true })).toBeUndefined();
  });

  it("rejects a body that is not a switch", () => {
    const h = harness([], []);
    expect(h.service.set({ on: "yes", acknowledgeLocalAuto: undefined, widenRefused: false })).toMatchObject({ ok: false, status: 400 });
    expect(h.service.set({ on: true, acknowledgeLocalAuto: "yes", widenRefused: false })).toMatchObject({ ok: false, status: 400 });
  });
});
