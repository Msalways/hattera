// A test copy of Hattera never reads the owner's macOS keychain (CI only).
//
// The spine harness boots the real server with a temporary HOME, a fake
// `security` first on its PATH (macOS), and a Claude engine with no
// .credentials.json: exactly the state in which the owner's real server falls
// back to the login keychain. The plan-usage and awareness routes read that
// allowance; the copy must answer "sign in again" without running `security`.
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
    const usage = await h.api("GET", "/api/plan-usage?refresh=1");
    expect(usage.status).toBe(200);
    const claude = usage.body.providers.find((row: { id: string }) => row.id === "gated");
    expect(claude).toMatchObject({ driver: "claudeAgent", ok: false, reporting: { status: "sign-in-required" } });

    const awareness = await h.api("GET", "/api/awareness?refresh=1");
    expect(awareness.status).toBe(200);

    expect(h.securityCalls()).toEqual([]);
  });
});
