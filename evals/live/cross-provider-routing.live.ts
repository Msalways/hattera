// S1 routing, live: the cross-provider scenarios of
// server/routing/cross-provider-routing.e2e.test.ts against the owner's real
// engines. OPT-IN ONLY: it runs when HATTERA_LIVE_ROUTING=1, through its own
// config (pnpm eval:live-routing). The file name is outside every test
// glob, so `pnpm test`, CI and the evals suite never load it.
//
// What it uses: an isolated Hattera (a throwaway data folder; never
// ~/.hattera and never a running Hattera), a fake lead (no model, no cost),
// and three real worker engines:
//   - Claude, signed in, reading the owner's real sign-in (HOME is the
//     owner's for that engine only);
//   - Codex, signed in the same way;
//   - OpenCode, anonymous: its data and config folders are throwaway ones,
//     so it sees no login and no config of the owner's, and only its free
//     models run. Nothing is written to the owner's OpenCode files.
//
// Scenarios: (a) a mechanical brief runs on the normal level's first
// entries, OpenCode's free models;
// (b) a hard builder brief routes to the hard level, on a model whose
// engine enforces permissions per call; (c) at least one paid OpenCode model
// is excluded with needs-auth; (d) each run's RouteDecision names the model
// the engine reported running.
//
// The owner's choices it makes inside the throwaway Hattera: every offered
// model admitted (the unknown-price ones at standard), the Claude models put
// in hard, OpenCode's free ones first in normal, and the mechanical role marked a reader (a writer role never
// runs on OpenCode, whose per-call enforcement is unknown, P2-23).
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startSpineHarness, type SpineHarness } from "../../server/testing/spine-harness.ts";

export const LIVE_ROUTING_FLAG = "HATTERA_LIVE_ROUTING";

/** Printed before anything starts: what the run is expected to spend. */
export const EXPECTED_USAGE = [
  "Live cross-provider routing eval: expected token use before it starts.",
  "  (a) one mechanical run on a free OpenCode model: about 15k input and 1k output tokens, no charge.",
  "  (b) one builder run on a hard-level Claude model: about 30k input and 2k output tokens, counted against your Claude plan's window.",
  "  Codex: listed and routed against, but no run is expected on it (about 0 tokens).",
  "  The lead is a fake engine: 0 tokens. Total: about 50k tokens, two short worker turns.",
].join("\n");

const live = process.env[LIVE_ROUTING_FLAG] === "1";
const idsIn = (text: string) => ({ runId: /\[run id: ([\w-]+)\]/.exec(text)?.[1] ?? "" });
const brief = (goal: string) => ({ goal, scope_in: "notes.txt in your working folder", scope_out: "everything else", files: ["notes.txt"], done_check: "notes.txt holds the one line asked for" });

describe.skipIf(!live)("live cross-provider routing (opt-in: HATTERA_LIVE_ROUTING=1)", () => {
  let h: SpineHarness;
  const decisionOf = (runId: string) => h.query(`SELECT r.status, r.actual_model, r.actual_source, d.chosen_instance_id, d.chosen_model, d.chosen_tier, d.excluded_json
    FROM runs r JOIN route_decisions d ON d.id = r.route_decision_id WHERE r.id = ?`, runId)[0];

  beforeAll(async () => {
    console.log(EXPECTED_USAGE);
    // The config passes the owner's home in; the shared setup replaced HOME.
    const realHome = process.env.HATTERA_LIVE_REAL_HOME;
    if (!realHome) throw new Error("Run this through its config: HATTERA_LIVE_ROUTING=1 pnpm eval:live-routing");
    const anonymous = mkdtempSync(join(tmpdir(), "omb-live-opencode-"));
    for (const folder of ["data", "config", "cache"]) mkdirSync(join(anonymous, folder), { recursive: true });
    h = await startSpineHarness({
      prefix: "omb-live-routing-",
      seededInstances: 4,
      instances: () => ({
        claude: { driver: "claudeAgent", displayName: "Claude (your sign-in)", environment: { HOME: realHome, USERPROFILE: realHome }, config: { cli: "claude" } },
        codex: { driver: "codex", displayName: "Codex (your sign-in)", environment: { HOME: realHome, USERPROFILE: realHome }, config: { cli: "codex" } },
        opencode: { driver: "opencodeGo", displayName: "OpenCode (anonymous)", config: { cli: "opencode" }, environment: {
          HOME: anonymous, USERPROFILE: anonymous, XDG_DATA_HOME: join(anonymous, "data"), XDG_CONFIG_HOME: join(anonymous, "config"), XDG_CACHE_HOME: join(anonymous, "cache"), OPENCODE_API_KEY: "",
        } },
      }),
    });
    const { entries } = (await h.pool()) as { entries: { instanceId: string; model: string; variant: string; auth: { value: string } | null }[] };
    const keys = (of: (entry: (typeof entries)[number]) => boolean) => entries.filter(of).map(({ instanceId, model, variant }) => ({ instanceId, model, variant }));
    const free = (entry: (typeof entries)[number]) => entry.instanceId === "opencode" && entry.auth?.value !== "missing";
    const groups = { extra_hard: [], hard: keys((entry) => entry.instanceId === "claude"), normal: [...keys(free), ...keys((entry) => entry.instanceId !== "claude" && !free(entry))], easy: [], very_easy: [] };
    expect((await h.api("PATCH", "/api/routing/pool", { groups })).status).toBe(200);
    expect((await h.api("PATCH", "/api/routing/roles", { roles: [{ roleId: "mechanical", writerClass: "reader" }] })).status).toBe(200);
  }, 600_000);

  afterAll(async () => {
    await h?.stop();
  });

  async function delegate(name: string, args: Record<string, unknown>) {
    const gated = (await h.pool()).entries.find((entry: any) => entry.instanceId === "gated").model;
    const lead = await h.createBot(`Lead ${name}`, "gated", gated);
    // The lead's own chat stays on the fake lead engine (no tokens).
    if ((await h.taskOf(lead.id, lead.threadId))?.modelRouting === "pending") {
      expect((await h.api("PATCH", `/api/bots/${lead.id}/tasks/${lead.threadId}`, { modelSelection: { instanceId: "gated", model: gated } })).status).toBe(200);
    }
    const worker = await h.createBot(`Worker ${name}`, "gated", gated);
    await h.holdLead(lead, `Delegate the ${name} slice.`);
    const sent = await h.proxyCall(lead.threadId, "delegate", { bot_id: worker.id, ...args });
    expect(sent.isError, sent.text).toBe(false);
    h.release(lead.threadId);
    return idsIn(sent.text).runId;
  }

  it("(a, c, d) mechanical work: a free model; a paid OpenCode model without a key is excluded with needs-auth; the decision matches the engine's model", async () => {
    const runId = await delegate("mechanical", { role: "mechanical", title: "Note", brief: brief("Write the single line `routing ok` to notes.txt.") });
    await expect.poll(() => decisionOf(runId)?.status, { timeout: 600_000, interval: 2_000 }).toMatch(/succeeded|failed/);
    const row = decisionOf(runId);
    const free = (await h.pool()).entries.find((entry: any) => entry.instanceId === row.chosen_instance_id && entry.model === row.chosen_model);
    expect(free.instanceId).toBe("opencode");
    expect(free.auth?.value).not.toBe("missing");
    const excluded = JSON.parse(row.excluded_json) as { key: { instanceId: string }; code: string }[];
    expect(excluded.some((item) => item.key.instanceId === "opencode" && item.code === "needs-auth")).toBe(true);
    expect(row).toMatchObject({ status: "succeeded", actual_source: "engine_reported" });
    expect(row.actual_model).toBe(row.chosen_model);
  }, 900_000);

  it("(b, d) a hard builder brief: a model of the hard level on an engine that enforces permissions per call", async () => {
    const runId = await delegate("builder", { role: "builder", difficulty: "hard", difficulty_reason: "the eval says so", title: "Note", brief: brief("Write the single line `hard ok` to notes.txt.") });
    await expect.poll(() => decisionOf(runId)?.status, { timeout: 600_000, interval: 2_000 }).toMatch(/succeeded|failed/);
    const row = decisionOf(runId);
    expect(row).toMatchObject({ chosen_tier: "hard", status: "succeeded", actual_source: "engine_reported" });
    const engines = (await h.api("GET", "/api/routing/engines")).body.engines as { instanceId: string; perCallEnforcement: boolean | null }[];
    expect(engines.find((engine) => engine.instanceId === row.chosen_instance_id)?.perCallEnforcement).toBe(true);
    expect(row.actual_model).toBe(row.chosen_model);
  }, 900_000);
});

describe.skipIf(live)("live cross-provider routing (skipped)", () => {
  it(`runs only with ${LIVE_ROUTING_FLAG}=1`, () => {
    console.log(`Skipped: set ${LIVE_ROUTING_FLAG}=1 to run the live cross-provider routing eval. ${EXPECTED_USAGE.split("\n")[0]}`);
  });
});
