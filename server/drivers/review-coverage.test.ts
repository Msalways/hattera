// Lead review (SV-12) works whatever engine the lead runs on: every
// registered driver's instance implements the isolated, tool-free review
// call (reviewPermission, review-call.ts), or is listed below with the reason
// it cannot. A new driver that has neither fails here, so no engine can
// silently leave its leads unable to review.
import { afterEach, beforeEach, expect, it } from "vitest";

import { ensureDirs } from "../config.ts";
import type { ProviderInstance } from "../contracts.ts";
import { BUILT_IN_DRIVERS } from "./builtIn.ts";
import { toolFreeText } from "./review-call.ts";

/** Engines that cannot meet the review's properties (isolated, tool-free,
 * prompt never in argv, never able to act), each with why. Empty: every
 * engine family meets them today (Claude: a tool-free `claude -p`; Codex: an
 * ephemeral read-only thread with no environment; pi: Hattera's extension
 * with a no-tools scope; the ACP family: a fresh session refusing every
 * request; the API chat family: a request with no tools). A lead on an
 * engine listed here still gets a review on another engine (reviewers.ts). */
const CANNOT_REVIEW: Readonly<Record<string, string>> = {};

const created: ProviderInstance[] = [];
beforeEach(() => { ensureDirs(); });
afterEach(async () => {
  for (const instance of created.splice(0)) await instance.dispose();
});

it("every registered engine can run a lead's review, or says why it cannot", async () => {
  for (const kind of Object.keys(CANNOT_REVIEW)) expect(BUILT_IN_DRIVERS.map((driver) => driver.driverKind)).toContain(kind);
  for (const driver of BUILT_IN_DRIVERS) {
    const instance = await driver.create({
      instanceId: `review-coverage-${driver.driverKind}`, displayName: "Review coverage", environment: {}, enabled: true,
      // As the registry does: create() takes a decoded config.
      config: driver.decodeConfig(driver.driverKind === "customAcp" ? { cli: "echo" } : {}),
    });
    created.push(instance);
    if (driver.driverKind in CANNOT_REVIEW) expect(instance.reviewPermission, driver.driverKind).toBeUndefined();
    else expect(typeof instance.reviewPermission, driver.driverKind).toBe("function");
    // The summary of a long conversation (summaryProviderOf in runtime.ts).
    expect(typeof toolFreeText(instance), `${driver.driverKind} cannot write a summary`).toBe("function");
  }
});
