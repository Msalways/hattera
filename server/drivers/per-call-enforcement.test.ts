// P2-23 (owner decision Q11): a writer role's run goes only to an engine
// that enforces permissions per call. Every registered driver either has a
// stated fact (shared/approval-mode.ts perCallEnforcement) or is listed here
// as unknown with the reason, so a new driver cannot reach writer roles, or
// be kept from them, without someone deciding which.
import { expect, it } from "vitest";

import { perCallEnforcement } from "../../shared/approval-mode.ts";
import { BUILT_IN_DRIVERS } from "./builtIn.ts";

/** Drivers whose code does not establish whether the engine asks before
 * each action. Unknown keeps them off writer roles (router `no-enforcement`). */
const UNKNOWN: Readonly<Record<string, string>> = {
  opencodeGo: "the driver sets only OpenCode's external_directory permission; its other permissions are the engine's own defaults",
  kimiAgent: "the driver passes no approval setting; whether Kimi asks before each action is the engine's own default",
  hermesAgent: "the driver passes no approval setting; whether Hermes asks before each action is the engine's own default",
  customAcp: "any ACP agent the person adds; what it asks before is its own",
};

it("every registered driver has a per-call enforcement fact, or says why it is unknown", () => {
  const kinds = BUILT_IN_DRIVERS.map((driver) => driver.driverKind);
  for (const kind of Object.keys(UNKNOWN)) expect(kinds).toContain(kind);
  for (const kind of kinds) {
    if (kind in UNKNOWN) expect(perCallEnforcement(kind), kind).toBeNull();
    else expect(typeof perCallEnforcement(kind), kind).toBe("boolean");
  }
  expect(perCallEnforcement(undefined)).toBeNull();
  expect(perCallEnforcement("a-driver-nobody-registered")).toBeNull();
});
