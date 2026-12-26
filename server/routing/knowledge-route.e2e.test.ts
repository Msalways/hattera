// K-04 done check, end to end on fake engines (CI): with the routing spine
// on, the seeded `knowledge` role previews the router's pick for knowledge
// work and why, the way the lead's route_preview shows any role. The gated
// fake Claude declares a one-shot call that runs any of its models; the
// fake Codex declares none, so each of its entries is excluded as
// `no-one-shot`, never a candidate. The engines route says each engine's
// one-shot fact.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FAKE_CLAUDE, startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const FAKE_CODEX = join(FAKE_CLAUDE, "..", "fake-codex-app-server.ts");

posixOnly("the knowledge role's route on fake engines (K-04)", () => {
  let h: SpineHarness;

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-knowledge-route-",
      seededInstances: 2,
      instances: () => ({
        codex: { driver: "codex", displayName: "Session-only fixture", environment: {}, config: { cli: FAKE_CODEX } },
      }),
    });
  }, 90_000);

  afterAll(async () => {
    await h?.stop();
  });

  it("says which engines can make a one-shot call", async () => {
    const engines = await h.api("GET", "/api/routing/engines");
    expect(engines.status, JSON.stringify(engines.body)).toBe(200);
    const oneShot = Object.fromEntries((engines.body.engines as Array<{ instanceId: string; oneShot: string | null }>).map((engine) => [engine.instanceId, engine.oneShot]));
    expect(oneShot).toMatchObject({ gated: "any-model", codex: null });
  });

  it("previews the knowledge pick as easy work, an engine with no one-shot call excluded with no-one-shot", async () => {
    const pool = (await h.pool()).entries as Array<{ instanceId: string; model: string; usable: boolean }>;
    const gated = pool.find((entry) => entry.instanceId === "gated")!.model;
    // Usable without admission (the levels brief, rule 3), but not for this role.
    const codexEntries = pool.filter((entry) => entry.instanceId === "codex" && entry.usable);
    expect(codexEntries.length).toBeGreaterThan(0);
    const lead = await h.createBot("Knowledge lead", "gated", gated);
    const task = await h.taskOf(lead.id, lead.threadId);
    if (task?.modelRouting === "pending") {
      const pinned = await h.api("PATCH", `/api/bots/${lead.id}/tasks/${lead.threadId}`, { modelSelection: { instanceId: "gated", model: gated } });
      expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
    }
    await h.holdLead(lead, "What would do knowledge work?");
    const preview = await h.proxyCall(lead.threadId, "route_preview", { candidates: true, role: "knowledge" });
    h.release(lead.threadId);
    expect(preview.isError, preview.text).toBe(false);
    const lines = preview.text.split("\n");
    expect(lines[0]).toMatch(/^Role knowledge, easy work\. Candidates, first choice first/);
    expect(lines.some((line) => line.startsWith("1 "))).toBe(true);
    expect(lines.find((line) => line.startsWith("Excluded: "))).toMatch(new RegExp(`[ :]${codexEntries.length} no-one-shot[,.]`));
  }, 120_000);
});
