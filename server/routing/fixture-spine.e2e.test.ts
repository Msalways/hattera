// Phase 1 follow-up: the fixture launcher can turn the routing spine on, so
// the owner can try phase 1 hands-on on an isolated fixture. A launched
// fixture with the flag serves the spine's routes; one without it does not.
import { describe, expect, it } from "vitest";

import { launchVerificationServer } from "../../scripts/control-hattera.ts";
import type { PoolResponse, RolesResponse } from "../../shared/routing.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("the fixture launcher's routing spine flag", () => {
  it("serves the model pool and roles with the spine on", async () => {
    const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, undefined, ["codex", "opencode"], undefined, { routingSpine: true, enforcementAutoCheck: false });
    try {
      const get = (path: string) => fetch(fixture.info.url + path, { headers: { origin: fixture.info.url }, signal: AbortSignal.timeout(10_000) });
      await expect.poll(async () => {
        const res = await get("/api/routing/pool");
        if (res.status !== 200) return `${res.status} ${await res.text()}`;
        return new Set(((await res.json()) as PoolResponse).entries.map((entry) => entry.instanceId)).size;
      }, { timeout: 20_000 }).toBe(3);
      const roles = await get("/api/routing/roles");
      expect(roles.status).toBe(200);
      expect(((await roles.json()) as RolesResponse).roles.length).toBeGreaterThan(0);
      const runs = await get("/api/routing/runs");
      expect(runs.status).toBe(200);
      expect(await runs.json()).toEqual({ runs: [] });
      const config = await (await get("/api/config")).json() as { features?: { routingSpine?: boolean } };
      expect(config.features?.routingSpine).toBe(true);
    } finally {
      await fixture.close();
    }
  }, 60_000);

  it("leaves the spine off without the flag", async () => {
    const fixture = await launchVerificationServer({});
    try {
      const res = await fetch(fixture.info.url + "/api/routing/pool", { headers: { origin: fixture.info.url }, signal: AbortSignal.timeout(10_000) });
      expect(res.status).toBe(409);
    } finally {
      await fixture.close();
    }
  }, 60_000);
});
