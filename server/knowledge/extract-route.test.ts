// K-04 acceptance tests: the router picks the model that does knowledge
// work, over a real hattera.db in a temporary data folder (the seeded
// `knowledge` role of 0050, the pool, route decisions). Engines are plain
// records with neutral names, except one: an owner's own OpenAI-compatible
// provider, a real driver instance talking to an HTTP fixture on this
// computer, so the model id is seen arriving in the request body. No test
// calls a real model or leaves this computer.
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ProviderAdapter, ProviderInstance, TextGenerationOptions } from "../contracts.ts";
import type { SelectableInstance } from "../default-model-selection.ts";
import { OpenAICompatDriver } from "../drivers/openai-compat.ts";
import { openHdb, type Hdb } from "../hdb/open.ts";
import { candidateId, routerWorld } from "../routing/lead-routing.ts";
import { noMatchFacts } from "../routing/match-record.ts";
import { createModelChangeLedger } from "../routing/model-changes.ts";
import { createPoolStore } from "../routing/pool.ts";
import { createRouteDecisionStore } from "../routing/route-decisions.ts";
import { UNKNOWN_HEADROOM } from "../routing/router.ts";
import { createRoleStore } from "../routing/roles.ts";
import type { ModelPrice } from "../../shared/routing.ts";
import { KNOWLEDGE_ROLE, KnowledgeNoModelError, knowledgeText, previewKnowledgeRoute, routeKnowledge, type KnowledgeRouteDeps, type KnowledgeUsage, type OneShotEngine } from "./extract-route.ts";

const opened: Hdb[] = [];
const servers: Server[] = [];
const instances: ProviderInstance[] = [];
afterEach(async () => {
  for (const instance of instances.splice(0)) await instance.dispose();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
  for (const hdb of opened.splice(0)) hdb.close();
});

const FREE: ModelPrice = { basis: "free", source: "provider-listed" };
const PAID: ModelPrice = { basis: "metered", usdPerMTok: { input: 1, output: 2 }, source: "provider-listed" };
const SUBSCRIPTION: ModelPrice = { basis: "subscription", source: "provider-listed" };

/** A plain engine: one model at a price, a one-shot call or none, and every
 * prompt it receives. */
interface Fake {
  selectable: SelectableInstance;
  declared: ProviderAdapter["capabilities"];
  engine: OneShotEngine;
  prompts: Array<{ prompt: string; model: string | undefined; reasoning?: string }>;
}

function fake(instanceId: string, model: string, price: ModelPrice, options: { oneShot?: boolean } = {}): Fake {
  const prompts: Fake["prompts"] = [];
  const oneShot = options.oneShot !== false;
  const generateText = async (prompt: string, call?: TextGenerationOptions) => {
    prompts.push({ prompt, model: call?.model, ...(call?.reasoning ? { reasoning: call.reasoning } : {}) });
    call?.onUsage?.({ model: call.model ?? model, input: 10, output: 5 });
    return `facts from ${instanceId}`;
  };
  return {
    selectable: { instanceId, driverKind: `${instanceId}-driver`, snapshot: { state: "available", authenticated: true, billing: "subscription" }, models: { default: model, options: [{ id: model, label: model, price }] } },
    declared: { sessionModelSwitch: "unsupported", login: "none", ...(oneShot ? { oneShot: "any-model" as const } : {}) },
    engine: { instanceId, driverKind: `${instanceId}-driver`, ...(oneShot ? { generateText } : {}) },
    prompts,
  };
}

interface Setup {
  hdb: Hdb;
  deps: KnowledgeRouteDeps;
  booked: KnowledgeUsage[];
  decisions: () => Array<{ role_id: string; chosen_instance_id: string; chosen_model: string }>;
}

/** A hattera.db with every engine's model admitted at the tier given. */
async function setup(engines: Array<{ selectable: SelectableInstance; declared: ProviderAdapter["capabilities"]; engine: OneShotEngine; tier: string }>,
  options: { refusedAtCall?: string; disallowed?: string } = {}): Promise<Setup> {
  const hdb = openHdb({ dataDir: mkdtempSync(join(tmpdir(), "omb-knowledge-route-")), appVersion: "9.9.9" });
  opened.push(hdb);
  const roles = createRoleStore(hdb, createModelChangeLedger(hdb));
  const pool = createPoolStore(hdb, Date.now, { tiersNamedElsewhere: () => roles.tiersInUse() });
  const selectables = engines.map((engine) => engine.selectable);
  pool.sync(selectables);
  pool.patch({ entries: engines.map(({ selectable, tier }) => ({ instanceId: selectable.instanceId, model: selectable.models.default, tier, status: "in_pool" as const })) });
  const decisions = createRouteDecisionStore(hdb);
  const booked: KnowledgeUsage[] = [];
  const policyRefusal = (instanceId: string) => (instanceId === options.disallowed ? "your organisation does not allow this engine" : undefined);
  const deps: KnowledgeRouteDeps = {
    world: async () => routerWorld({
      engines: selectables,
      declared: (instanceId) => engines.find((engine) => engine.selectable.instanceId === instanceId)?.declared ?? null,
      context: { refusal: (instance) => policyRefusal(instance.instanceId) },
      pool: pool.list(selectables),
      runs: [], matchFacts: noMatchFacts,
      quota: UNKNOWN_HEADROOM,
      now: Date.now(),
    }),
    roles: () => roles.list({ chiefBotIds: [] }),
    decisions,
    instance: (instanceId) => engines.find((engine) => engine.selectable.instanceId === instanceId)?.engine,
    refusal: (instance) => (instance.instanceId === options.refusedAtCall ? "your organisation no longer allows this engine" : policyRefusal(instance.instanceId)),
    guard: () => {},
    book: (usage) => booked.push(usage),
  };
  const rows = () => hdb.db.prepare("SELECT role_id, chosen_instance_id, chosen_model FROM route_decisions ORDER BY id").all() as unknown as ReturnType<Setup["decisions"]>;
  return { hdb, deps, booked, decisions: rows };
}

const at = (engine: Fake, tier: string) => ({ ...engine, tier });

describe("the knowledge role (hattera.db 0050)", () => {
  it("is seeded at the pool's lowest tier, on every tier, doing no code work, needing a one-shot call", async () => {
    const { deps } = await setup([]);
    expect(deps.roles().find((role) => role.roleId === KNOWLEDGE_ROLE)).toMatchObject({
      defaultTier: "economy", allowedTiers: ["economy", "standard", "premium"], highRiskTiers: [], diversity: [], writerClass: "none",
      required: { oneShot: true }, bots: [], source: "seed",
    });
  });
});

describe("the router picks the knowledge model (K-04)", () => {
  it("a free lowest-tier entry over a paid lowest-tier one and a middle-tier one; the call names its model and books usage with the job id", async () => {
    const paid = fake("acct-paid", "paid-low", PAID);
    const free = fake("acct-free", "free-low", FREE);
    const middle = fake("acct-mid", "mid", SUBSCRIPTION);
    const { deps, booked, decisions } = await setup([at(paid, "economy"), at(free, "economy"), at(middle, "standard")]);
    const { text, decision } = await knowledgeText(deps, { jobId: "job-1", prompt: "extract facts" });
    expect(text).toBe("facts from acct-free");
    // Knowledge calls ask for no extended thinking: their reply is a short JSON list.
    expect(free.prompts).toEqual([{ prompt: "extract facts", model: "free-low", reasoning: "off" }]);
    expect([...paid.prompts, ...middle.prompts]).toEqual([]);
    expect(decision).toMatchObject({ roleId: KNOWLEDGE_ROLE, chosenBy: "router-top", profile: { complexity: "low" }, chosen: { instanceId: "acct-free", model: "free-low", tier: "economy" } });
    expect(decisions()).toEqual([{ role_id: KNOWLEDGE_ROLE, chosen_instance_id: "acct-free", chosen_model: "free-low" }]);
    expect(booked).toEqual([{ model: "free-low", input: 10, output: 5, jobId: "job-1", routeDecisionId: decision.id, instanceId: "acct-free", driverKind: "acct-free-driver", paid: false }]);
  });

  it("with no free entry ready, the cheapest paid one (owner default 10)", async () => {
    const paid = fake("acct-paid", "paid-low", PAID);
    const middle = fake("acct-mid", "mid", SUBSCRIPTION);
    const { deps } = await setup([at(paid, "economy"), at(middle, "standard")]);
    const { decision } = await knowledgeText(deps, { jobId: "job-2", prompt: "extract" });
    expect(decision.chosen).toMatchObject({ instanceId: "acct-paid", model: "paid-low" });
    expect(paid.prompts).toHaveLength(1);
  });

  it("excludes an engine with no one-shot call as no-one-shot, even a free one, and never sends it text", async () => {
    const sessionOnly = fake("acct-session", "session-low", FREE, { oneShot: false });
    const paid = fake("acct-paid", "paid-low", PAID);
    const { deps } = await setup([at(sessionOnly, "economy"), at(paid, "economy")]);
    const decided = routeKnowledge(await deps.world(), deps.roles());
    expect(decided).toMatchObject({ ok: true, decision: { chosen: { instanceId: "acct-paid" } } });
    if (!decided.ok) throw new Error(decided.error);
    expect(decided.decision.excluded).toEqual([expect.objectContaining({ key: { instanceId: "acct-session", model: "session-low", variant: "" }, code: "no-one-shot" })]);
    // The owner's edit of the role cannot take the need away: the call has no other form.
    const edited = deps.roles().map((role) => (role.roleId === KNOWLEDGE_ROLE ? { ...role, required: {} } : role));
    expect(routeKnowledge(await deps.world(), edited)).toMatchObject({ ok: true, decision: { chosen: { instanceId: "acct-paid" } } });
    await knowledgeText(deps, { jobId: "job-3", prompt: "extract" });
    expect(sessionOnly.prompts).toEqual([]);
  });

  it("does not use the conversation's own engine when another entry ranks higher", async () => {
    // The bot's own engine: a middle-tier subscription, what v1 upkeep calls.
    const botOwn = fake("acct-bot", "bot-model", SUBSCRIPTION);
    const cheap = fake("acct-cheap", "cheap-low", SUBSCRIPTION);
    const { deps } = await setup([at(botOwn, "standard"), at(cheap, "economy")]);
    const { decision } = await knowledgeText(deps, { jobId: "job-4", prompt: "extract" });
    expect(decision.chosen.instanceId).toBe("acct-cheap");
    expect(botOwn.prompts).toEqual([]);
  });

  it("a disallowed engine never receives text: excluded by the router, and refused at the call if it became disallowed after the pick", async () => {
    const banned = fake("acct-banned", "banned-low", FREE);
    const paid = fake("acct-paid", "paid-low", PAID);
    const first = await setup([at(banned, "economy"), at(paid, "economy")], { disallowed: "acct-banned" });
    const { decision } = await knowledgeText(first.deps, { jobId: "job-5", prompt: "extract" });
    expect(decision.chosen.instanceId).toBe("acct-paid");
    expect(decision.excluded).toEqual([expect.objectContaining({ key: expect.objectContaining({ instanceId: "acct-banned" }), code: "not-ready" })]);
    const second = await setup([at(banned, "economy"), at(paid, "economy")], { refusedAtCall: "acct-banned" });
    await expect(knowledgeText(second.deps, { jobId: "job-6", prompt: "extract" })).rejects.toThrow(/not allowed: your organisation no longer allows this engine/);
    await expect(knowledgeText(second.deps, { jobId: "job-7", prompt: "extract" })).rejects.toBeInstanceOf(KnowledgeNoModelError);
    expect(banned.prompts).toEqual([]);
    // Nothing ran, so nothing is recorded.
    expect(second.decisions()).toEqual([]);
  });

  it("a paid call that reports no usage still counts: a conservative estimate from the prompt and reply, marked estimated", async () => {
    const paid = fake("acct-paid", "paid-low", PAID);
    paid.engine.generateText = async (prompt: string) => { paid.prompts.push({ prompt, model: undefined }); return "x".repeat(30); };
    const { deps, booked } = await setup([at(paid, "economy")]);
    const seen: KnowledgeUsage[] = [];
    await knowledgeText(deps, { jobId: "job-e", prompt: "p".repeat(301), onUsage: (usage) => seen.push(usage) });
    expect(booked).toEqual([expect.objectContaining({ input: 101, output: 10, paid: true, estimated: true, jobId: "job-e" })]);
    expect(seen).toEqual(booked);
    // A call that fails after it was sent books its prompt as well.
    paid.engine.generateText = async () => { throw new Error("connection reset"); };
    await expect(knowledgeText(deps, { jobId: "job-f", prompt: "p".repeat(30) })).rejects.toThrow(/connection reset/);
    expect(booked.at(-1)).toMatchObject({ input: 10, output: 0, estimated: true, jobId: "job-f" });
    // A count the engine left out is estimated too, never zero.
    paid.engine.generateText = async (_prompt: string, call?: TextGenerationOptions) => { call?.onUsage?.({ model: "paid-low", output: 4 }); return "ok"; };
    await knowledgeText(deps, { jobId: "job-g", prompt: "p".repeat(9) });
    expect(booked.at(-1)).toMatchObject({ input: 3, output: 4, estimated: true });
  });

  it("stops before sending anything when the workspace may not spend", async () => {
    const free = fake("acct-free", "free-low", FREE);
    const { deps, decisions } = await setup([at(free, "economy")]);
    const capped = { ...deps, guard: () => { throw new Error("this workspace has reached its monthly spend limit"); } };
    await expect(knowledgeText(capped, { jobId: "job-7", prompt: "extract" })).rejects.toThrow(/spend limit/);
    expect(free.prompts).toEqual([]);
    expect(decisions()).toEqual([]);
  });

  it("says why when nothing can serve, and sends nothing", async () => {
    const sessionOnly = fake("acct-session", "session-low", FREE, { oneShot: false });
    const { deps } = await setup([at(sessionOnly, "economy")]);
    await expect(knowledgeText(deps, { jobId: "job-8", prompt: "extract" })).rejects.toThrow(/no model can do knowledge work now: .*no-one-shot/);
    // Typed, so a conflict check can leave its pairs open for the owner instead of failing the job.
    await expect(knowledgeText(deps, { jobId: "job-9", prompt: "extract" })).rejects.toBeInstanceOf(KnowledgeNoModelError);
  });

  it("picks an owner's own OpenAI-compatible provider on this computer, free, and its model id arrives in the request body", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const server = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk) => { raw += chunk; });
      request.on("end", () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        bodies.push(body);
        if (body.stream) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end('data: {"choices":[{"index":0,"delta":{"content":"local facts"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "local facts" }, finish_reason: "stop" }] }));
      });
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const own = await OpenAICompatDriver.create({
      instanceId: "own-local", displayName: "Local box", enabled: true, environment: { HATTERA_PROVIDER_KEY: "" },
      config: OpenAICompatDriver.decodeConfig({
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKeyEnv: "HATTERA_PROVIDER_KEY", provider: "", auth: { scheme: "none" },
        listModels: false, ownerModels: [{ id: "local-small", price: { input: 0, output: 0 } }, { id: "local-big" }],
      }),
    });
    instances.push(own);
    expect(own.adapter.capabilities.oneShot).toBe("any-model");
    const ownSelectable: SelectableInstance = { instanceId: own.instanceId, driverKind: own.driverKind, snapshot: await own.snapshot(), models: own.models };
    const paid = fake("acct-paid", "paid-low", PAID);
    const middle = fake("acct-mid", "mid", SUBSCRIPTION);
    const { deps } = await setup([
      { selectable: ownSelectable, declared: own.adapter.capabilities, engine: own, tier: "economy" },
      at(paid, "economy"), at(middle, "standard"),
    ]);
    const { text, decision } = await knowledgeText(deps, { jobId: "job-9", prompt: "extract facts" });
    expect(text).toBe("local facts");
    expect(decision.chosen).toMatchObject({ instanceId: "own-local", model: "local-small" });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ model: "local-small" });
    expect([...paid.prompts, ...middle.prompts]).toEqual([]);
  });

  it("previews the pick and its reasons for the knowledge role, as the lead's route preview does", async () => {
    const paid = fake("acct-paid", "paid-low", PAID);
    const free = fake("acct-free", "free-low", FREE);
    const sessionOnly = fake("acct-session", "session-low", FREE, { oneShot: false });
    const { deps } = await setup([at(paid, "economy"), at(free, "economy"), at(sessionOnly, "economy")]);
    const preview = previewKnowledgeRoute(await deps.world(), deps.roles());
    const lines = preview.split("\n");
    expect(lines[0]).toMatch(/^Role knowledge, default tier economy \(low complexity\)\./);
    // The free entry ranks first, the paid one second; the one with no one-shot call is excluded.
    expect(lines).toContain(`1 ${candidateId({ instanceId: "acct-free", model: "free-low", variant: "" })} free ctx? img? tools? think? quota? A`);
    expect(lines.some((line) => line.startsWith(`2 ${candidateId({ instanceId: "acct-paid", model: "paid-low", variant: "" })} $1/$2 `))).toBe(true);
    expect(lines).toContain("Excluded: 1 no-one-shot.");
  });
});
