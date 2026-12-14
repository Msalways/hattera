// S1 routing, end to end on fake engines: the same scenarios as the opt-in
// live eval (evals/live/cross-provider-routing.live.ts), on the real harness
// with the routing spine on. A signed-in account engine (fake Claude, the
// owner's premium tier), a second one (fake Codex, standard) and an OpenCode
// whose catalog mixes a free model, a priced model whose provider has a key,
// and a priced model whose provider has none. Both OpenCode catalog shapes
// run: OpenCode 1's `models --verbose` listing with prices, and OpenCode 2's
// ACP session list, where only the `-free` suffix says a model is free.
//
// (a) a low-complexity mechanical brief routes to the free model;
// (b) a high-complexity builder brief routes to a premium candidate on an
//     engine that enforces permissions per call;
// (c) the keyless priced model is excluded with needs-auth, the keyed one is not;
// (d) each run's recorded RouteDecision names the model the engine reported.
//
// The mechanical role writes code by default, and OpenCode's per-call
// enforcement is unknown (P2-23), so a writer run never reaches it. Here the
// owner marks the mechanical role a reader (formatting, docs), which is the
// only way a free model serves it today.
//
// Same POSIX gating as the other fake-engine e2e tests (shebang scripts).
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FAKE_ACP, FAKE_CLAUDE, startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { candidateId } from "./lead-routing.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const FAKE_CODEX = join(FAKE_CLAUDE, "..", "fake-codex-app-server.ts");

const SHAPES = {
  // OpenCode 1: the ACP probe lists nothing, so the catalog is `models
  // --verbose`, whose prices say which model is free (cost 0/0).
  v1: { free: "zen/small", priced: "zen/priced", keyless: "other/keyless",
    env: { FAKE_ACP_PROBE_LISTS_NOTHING: "1", FAKE_ACP_MODEL_COSTS: JSON.stringify({ "zen/small": { input: 0, output: 0 }, "zen/priced": { input: 3, output: 15 }, "other/keyless": { input: 1, output: 2 } }) } },
  // OpenCode 2: the session's own list, no prices; `-free` marks the free one.
  v2: { free: "zen/small-free", priced: "zen/priced", keyless: "other/keyless", env: { FAKE_ACP_MODELS_LIST: "v2" } },
} as const;

const brief = (goal: string) => ({ goal, scope_in: "README.md", scope_out: "everything else", files: ["README.md"], done_check: "the file reads well" });
const idsIn = (text: string) => ({ threadId: /\[thread id: ([\w-]+)\]/.exec(text)?.[1] ?? "", runId: /\[run id: ([\w-]+)\]/.exec(text)?.[1] ?? "" });

for (const [shape, catalog] of Object.entries(SHAPES)) {
  posixOnly(`cross-provider routing on fake engines, OpenCode ${shape} catalog (S1)`, () => {
    let h: SpineHarness;
    const decisionOf = (runId: string) => h.query(`SELECT r.status, r.actual_model, r.actual_source, r.requested_json, d.chosen_instance_id, d.chosen_model, d.chosen_tier,
      d.profile_json, d.excluded_json FROM runs r JOIN route_decisions d ON d.id = r.route_decision_id WHERE r.id = ?`, runId)[0];

    beforeAll(async () => {
      h = await startSpineHarness({
        prefix: `omb-cross-provider-${shape}-`,
        seededInstances: 4,
        instances: (home) => {
          // OpenCode's own login store: a key for the `zen` provider only.
          const data = join(home, "opencode-data");
          mkdirSync(join(data, "opencode"), { recursive: true });
          writeFileSync(join(data, "opencode", "auth.json"), JSON.stringify({ zen: { type: "api", key: "fixture-key" } }));
          return {
            claude: { driver: "claudeAgent", displayName: "Signed-in fixture A", environment: {}, config: { cli: FAKE_CLAUDE } },
            codex: { driver: "codex", displayName: "Signed-in fixture B", environment: {}, config: { cli: FAKE_CODEX } },
            opencode: { driver: "opencodeGo", displayName: "Mixed fixture", config: { cli: FAKE_ACP },
              environment: { FAKE_ACP_MODELS: [catalog.free, catalog.priced, catalog.keyless].join(","), XDG_DATA_HOME: data, OPENCODE_API_KEY: "", ...catalog.env } },
          };
        },
      });
      // The owner: the signed-in account A's models are premium; the
      // mechanical role does no code writing in this team.
      const claude = (await h.pool()).entries.filter((entry: any) => entry.instanceId === "claude");
      const tiered = await h.api("PATCH", "/api/routing/pool", { entries: claude.map((entry: any) => ({ instanceId: "claude", model: entry.model, tier: "premium" })) });
      expect(tiered.status, JSON.stringify(tiered.body)).toBe(200);
      const roles = await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "mechanical", writerClass: "reader" }] });
      expect(roles.status, JSON.stringify(roles.body)).toBe(200);
    }, 90_000);

    /** A lead on the gated fixture, its own chat pinned there: the router
     * would otherwise pick its direct chat's model among the workers'. */
    const gatedLead = async (name: string, gated: string) => {
      const lead = await h.createBot(name, "gated", gated);
      const task = await h.taskOf(lead.id, lead.threadId);
      if (task?.modelRouting === "pending") {
        const pinned = await h.api("PATCH", `/api/bots/${lead.id}/tasks/${lead.threadId}`, { modelSelection: { instanceId: "gated", model: gated } });
        expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
      }
      return lead;
    };

    afterAll(async () => {
      await h?.stop();
    });

    it("lists the free model in the pool on its own, the priced ones only once admitted, and says which needs a key", async () => {
      const entries = (await h.pool()).entries.filter((entry: any) => entry.instanceId === "opencode");
      const of = (model: string) => entries.find((entry: any) => entry.model === model);
      expect(of(catalog.free)).toMatchObject({ status: "in_pool", tier: "economy", tierBasis: "free", auth: "none" });
      expect(of(catalog.priced)).toMatchObject({ status: "in_pool", auth: "present" });
      expect(of(catalog.keyless)).toMatchObject({ status: "in_pool", auth: "missing" });
      // Admitted by the owner (the harness's Admit all): priced at the
      // tier its price suggests on OpenCode 1, at the owner's tier when the
      // price is unknown on OpenCode 2.
      expect(of(catalog.priced)).toMatchObject(shape === "v1" ? { tierBasis: "price" } : { tierSource: "owner", tier: "standard" });
    });

    it("(a, c, d) a low-complexity mechanical brief runs on the free model; the keyless model is excluded with needs-auth; the decision names the model the engine ran", async () => {
      const gated = (await h.pool()).entries.find((entry: any) => entry.instanceId === "gated").model;
      const lead = await gatedLead(`Lead ${shape} a`, gated);
      const worker = await h.createBot(`Worker ${shape} a`, "gated", gated);
      await h.holdLead(lead, "Tidy the readme.");
      const preview = await h.proxyCall(lead.threadId, "route_preview", { role: "mechanical", profile: { complexity: "low" } });
      expect(preview.isError, preview.text).toBe(false);
      const free = candidateId({ instanceId: "opencode", model: catalog.free, variant: "" });
      expect(preview.text.split("\n")).toContain(preview.text.split("\n").find((line) => line.startsWith(`1 ${free} free `)));
      expect(preview.text).toMatch(/Excluded: .*1 needs-auth/);
      expect(preview.text).not.toContain(catalog.keyless);
      const sent = await h.proxyCall(lead.threadId, "delegate", { bot_id: worker.id, role: "mechanical", complexity: "low", title: "Tidy", brief: brief("Tidy the readme.") });
      expect(sent.isError, sent.text).toBe(false);
      h.release(lead.threadId);
      const { runId } = idsIn(sent.text);
      await expect.poll(() => decisionOf(runId)?.status, { timeout: 30_000 }).toBe("succeeded");
      const row = decisionOf(runId);
      expect(row).toMatchObject({ chosen_instance_id: "opencode", chosen_model: catalog.free, chosen_tier: "economy", actual_source: "engine_reported" });
      expect(JSON.parse(row.profile_json)).toEqual({ complexity: "low" });
      expect(row.actual_model).toBe(row.chosen_model);
      expect(JSON.parse(row.requested_json)).toMatchObject({ instanceId: row.chosen_instance_id, model: row.chosen_model });
      const excluded = JSON.parse(row.excluded_json) as { key: { instanceId: string; model: string }; code: string }[];
      expect(excluded.filter((item) => item.key.instanceId === "opencode").map((item) => [item.key.model, item.code])).toEqual([[catalog.keyless, "needs-auth"]]);
    }, 120_000);

    it("(b, d) a high-complexity builder brief runs on a premium candidate whose engine enforces permissions per call", async () => {
      const gated = (await h.pool()).entries.find((entry: any) => entry.instanceId === "gated").model;
      const lead = await gatedLead(`Lead ${shape} b`, gated);
      const worker = await h.createBot(`Worker ${shape} b`, "gated", gated);
      await h.holdLead(lead, "Rework the scheduler.");
      const sent = await h.proxyCall(lead.threadId, "delegate", { bot_id: worker.id, role: "builder", complexity: "high", title: "Scheduler", brief: brief("Rework the scheduler.") });
      expect(sent.isError, sent.text).toBe(false);
      h.release(lead.threadId);
      const { runId } = idsIn(sent.text);
      await expect.poll(() => decisionOf(runId)?.status, { timeout: 30_000 }).toBe("succeeded");
      const row = decisionOf(runId);
      expect(row).toMatchObject({ chosen_instance_id: "claude", chosen_tier: "premium", actual_source: "engine_reported" });
      expect(row.actual_model).toBe(row.chosen_model);
      const engines = (await h.api("GET", "/api/routing/engines")).body.engines as { instanceId: string; perCallEnforcement: boolean | null }[];
      expect(engines.find((engine) => engine.instanceId === "claude")?.perCallEnforcement).toBe(true);
      // The builder writes: OpenCode (enforcement unknown) is never its candidate.
      const excluded = JSON.parse(row.excluded_json) as { key: { instanceId: string; model: string }; code: string }[];
      expect(Object.fromEntries(excluded.filter((item) => item.key.instanceId === "opencode").map((item) => [item.key.model, item.code]))).toEqual({
        [catalog.free]: "no-enforcement", [catalog.priced]: "no-enforcement", [catalog.keyless]: "needs-auth",
      });
    }, 120_000);
  });
}
