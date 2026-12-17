// A test copy of Hattera never reads the owner's macOS keychain (CI only).
//
// The spine harness boots the real server with a temporary HOME, a fake
// `security` first on its PATH (macOS), and a Claude engine with no
// .credentials.json: exactly the state in which the owner's real server falls
// back to the login keychain. The plan-usage and awareness routes read that
// allowance; the copy must answer "sign in again" without running `security`.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { startSpineHarness, type SpineHarness } from "./testing/spine-harness.ts";

let h: SpineHarness;

beforeAll(async () => {
  h = await startSpineHarness({ prefix: "omb-test-copy-keychain-", seededInstances: 0, instances: () => ({}) });
}, 60_000);

afterAll(async () => {
  // stop() also fails the suite if the server ever ran `security`.
  await h?.stop();
});

describe("a test copy and the macOS keychain", () => {
  it("reads Claude plan usage as a missing credential and never runs `security`", async () => {
    // /api/plan-usage answers at once from its cache (a fresh server's rows
    // are placeholders: ok, "unavailable") and reads the accounts in the
    // background, saying so with `refreshing`. The first call starts that
    // read; the row to judge is the one served once it has finished.
    const claude = await vi.waitFor(async () => {
      const usage = await h.api("GET", "/api/plan-usage?refresh=1");
      expect(usage.status).toBe(200);
      expect(usage.body.refreshing).toBe(false);
      return usage.body.providers.find((row: { id: string }) => row.id === "gated");
    }, { timeout: 15_000, interval: 100 });
    // Rows carry the allowance capability id ("claude"), not the driver
    // kind (planAccountsFromInstances; plan-usage.test.ts maps them the same).
    expect(claude).toMatchObject({ driver: "claude", ok: false, reporting: { status: "sign-in-required" } });

    const awareness = await h.api("GET", "/api/awareness?refresh=1");
    expect(awareness.status).toBe(200);

    expect(h.securityCalls()).toEqual([]);
  });
});
