import { expect, it } from "vitest";

import { goalStepBlocked, goalStepMayPass, roomSetupFailure } from "./room-setup-failure.ts";
import { placeUnavailable } from "./surface.ts";
import { CheckedEngine, MoneyYesMissingError, type TurnEngine } from "./turn-engine-check.ts";

const signedOut: TurnEngine = { instanceId: "one", driverKind: "fixture", displayName: "Fixture One", enabled: true,
  snapshot: { state: "available", authenticated: false }, models: { default: "model-a", options: [] } };

it("ends a member's turn on a signed-out engine with its sign-in row, once, and lets the next member answer", async () => {
  // What runGroupMemberTurn does: the check throws, its catch reads this.
  const error = await CheckedEngine.pass({ adapter: { sendTurn: () => { throw new Error("sent"); } }, model: "model-a",
    lastRead: () => ({ engine: signedOut, read: true }), readAgain: async () => {}, current: () => true, missingYes: () => null }).catch((thrown: unknown) => thrown);
  const failure = roomSetupFailure(error);
  expect(failure).toMatchObject({ outcome: "engine_not_ready", roundGoesOn: true, stopReason: failure.message,
    tool: { ok: false, setup: true, name: expect.stringContaining("error: Fixture One is signed out.") } });
  expect(goalStepMayPass(failure.outcome)).toBe(false);
  expect(goalStepBlocked(failure.outcome)).toBe(true);
});

it("keeps the other setup failures as they were", () => {
  expect(roomSetupFailure(new Error("no VM"))).toMatchObject({ outcome: "dispatch_failed", roundGoesOn: false, tool: { name: "error: no VM" } });
  expect(roomSetupFailure(new Error("no VM"))).not.toHaveProperty("stopReason");
  expect(roomSetupFailure(Object.assign(new Error("limit"), { code: "spend_cap" }))).toMatchObject({ outcome: "spend_capped", stopReason: "limit", roundGoesOn: false });
  expect(roomSetupFailure(Object.assign(new Error("tools"), { code: "tool_scope" }))).toMatchObject({ outcome: "dispatch_failed", roundGoesOn: true });
  // Tried once more, the member's step goes to a model that may run.
  expect(roomSetupFailure(new MoneyYesMissingError("no yes"))).toMatchObject({ outcome: "dispatch_failed", roundGoesOn: true, tool: { name: "error: no yes" } });
  const place = placeUnavailable("vm", { state: "vm-cannot", params: { bot: "Ada", model: "Plain" }, source: "room" });
  expect(roomSetupFailure(place).tool.place).toEqual(place.row);
  expect(["provider_failed", "dispatch_failed", "stalled", "timed_out"].every(goalStepMayPass)).toBe(true);
  expect([undefined, "settled", "spend_capped", "busy", "parked"].some(goalStepMayPass)).toBe(false);
});
