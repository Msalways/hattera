// Model routing per team (config.ts teamRoutingOn): a bot whose team does not
// use it is served as while the routing spine is off, beside bots it routes,
// and turning a team off ends nothing already routed. Neutral names (P1-02);
// no server starts here.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { routingSpineEnabled, routingTeamsAfter, teamRoutingOn, type AppConfig } from "../config.ts";
import type { SelectableInstance } from "../default-model-selection.ts";
import type { EngineCapability, RolePolicy } from "../../shared/routing.ts";
import { startRoutingSpine, stopRoutingSpine } from "../testing/spine-with-store.ts";
import { DOING_ASSURANCE } from "./assurance.ts";
import { GENERAL_ROLE } from "./roles.ts";
import { UNKNOWN_HEADROOM } from "./router.ts";
import { RouteRefusedError } from "./session-models.ts";
import { chooseJobModel, chooseLeadTurn, chooseLevelModel, chooseSessionModel, jobLevelOf, levelProblem, planRoomTurn, sessionModelsOf, setSessionModel, spineChoosesTurn, startRoomRun, type SessionRoute } from "./spine.ts";

afterEach(() => stopRoutingSpine());

const ENGINE: SelectableInstance = {
  instanceId: "engine", driverKind: "engine-driver", snapshot: { state: "available", authenticated: true, billing: "subscription" },
  models: { default: "model-a", options: [{ id: "model-a", label: "model-a" }] },
};
const capability: EngineCapability = {
  instanceId: "engine", driverKind: "engine-driver", vendors: null, needsLogin: "account", state: "ready", reason: null, sessionModelSwitch: null,
  effortLevels: null, variants: null, toolScopeSupport: "native-and-mcp", approvalModes: ["ask", "auto", "full"], perCallEnforcement: true, images: true,
  contextWindow: null, agentsMcp: true, oneShot: null, place: "host", provenance: {},
};
const general: RolePolicy = {
  roleId: GENERAL_ROLE, writerClass: "none", version: 1, mayDelegate: false, outputSchema: "submit_result", assurance: DOING_ASSURANCE, diversity: [],
  required: {}, bots: [], botsSource: "none", source: "seed", updatedAt: 1,
};
const OWN = { instanceId: "engine", model: "own-model" };

/** Two teams' bots on one running spine; `off` holds the ones it does not route. */
function running(off: Set<string>) {
  const spine = startRoutingSpine({ dataDir: mkdtempSync(join(tmpdir(), "omb-team-routing-")), appVersion: "9.9.9", routesBot: (botId) => !off.has(botId) });
  spine.pool.sync([ENGINE]);
  const route: SessionRoute = {
    world: () => ({ pool: spine.pool.list([ENGINE]), engines: [capability], models: () => ({ price: { basis: "subscription", source: "provider-listed" }, contextWindow: null, verified: false }), quota: UNKNOWN_HEADROOM, now: 1_800_000_000_000 }),
    roles: () => [general], chiefBotIds: [], waitsForYes: () => false,
  };
  return { spine, route };
}

describe("which bots use model routing", () => {
  const cfg = (everyone: boolean | undefined, teams?: Record<string, "on" | "off">): AppConfig =>
    ({ ...(everyone === undefined ? {} : { features: { routingSpine: everyone } }), ...(teams ? { routing: { teams } } : {}) });

  it("is a team's own choice, else what holds for everyone", () => {
    expect(teamRoutingOn(cfg(false, { Web: "on" }), " Web ")).toBe(true);
    expect(teamRoutingOn(cfg(false, { Web: "on" }), "Security")).toBe(false);
    expect(teamRoutingOn(cfg(true, { Security: "off" }), "Security")).toBe(false);
    expect(teamRoutingOn(cfg(true, { Security: "off" }), "Web")).toBe(true);
    expect(teamRoutingOn(cfg(true, { "": "off" }), undefined)).toBe(false);
    expect(teamRoutingOn(cfg(undefined), "toString")).toBe(false);
  });

  it("starts the spine when anyone uses it, and only then", () => {
    expect(routingSpineEnabled(cfg(false, { Web: "on" }))).toBe(true);
    expect(routingSpineEnabled(cfg(true))).toBe(true);
    expect(routingSpineEnabled(cfg(false, { Web: "off" }))).toBe(false);
    expect(routingSpineEnabled(cfg(undefined))).toBe(false);
  });

  it("follows a team that is renamed, and goes with one that is deleted", () => {
    expect(routingTeamsAfter({ Web: "on", Security: "off" }, "Web", "Shop")).toEqual({ Security: "off", Shop: "on" });
    expect(routingTeamsAfter({ Web: "on", Security: "off" }, "Web", null)).toEqual({ Security: "off" });
    const untouched = { Security: "off" } as const;
    expect(routingTeamsAfter(untouched, "Web", "Shop")).toBe(untouched);
    expect(routingTeamsAfter(undefined, "Web", null)).toBeUndefined();
  });
});

describe("a bot whose team does not use routing", () => {
  it("runs on its own model everywhere, while the other team's bots are routed", () => {
    const { route } = running(new Set(["own"]));
    expect(chooseSessionModel("chat-1", "routed", route)).toMatchObject({ picked: true, selection: { model: "model-a" } });
    expect(chooseJobModel("job-1", "routed", { level: "easy" }, route)).toMatchObject({ picked: true });
    expect(jobLevelOf("job-1", "routed")).toEqual({ said: "easy", counted: "easy" });
    expect(planRoomTurn("room", "routed", OWN, route)).toMatchObject({ selection: { model: "model-a" } });
    expect(spineChoosesTurn("chat-1", "routed", [])).toBe(true);

    expect(chooseSessionModel("chat-2", "own", route)).toBeNull();
    expect(chooseJobModel("job-2", "own", { level: "easy" }, route)).toBeNull();
    expect(jobLevelOf("job-2", "own")).toBeNull();
    const plan = planRoomTurn("room", "own", OWN, route);
    expect(plan).toEqual({ selection: OWN, source: "bot_default" });
    expect(startRoomRun("room", "own", plan, { ownSession: true })).toBeNull();
    expect(spineChoosesTurn("chat-2", "own", [])).toBe(false);
    expect(chooseLeadTurn("chat-2", "own", () => { throw new Error("not asked"); }, ["own"])).toBeNull();
    expect(sessionModelsOf("own", [])).toBeNull();
    expect(setSessionModel("chat-2", "own", OWN, "person")).toBeNull();
    expect(() => chooseLevelModel("own", "easy", "ask", route)).toThrow(RouteRefusedError);
    expect(levelProblem([{ id: "routed", approvalMode: "ask" }, { id: "own", approvalMode: "ask" }], "normal", route)).toBe("levels-off");
  });

  it("goes back to its own model at once when its team is turned off, and to the kept pick when it is on again", () => {
    const off = new Set<string>();
    const { route } = running(off);
    expect(chooseSessionModel("chat", "bot", route)).toMatchObject({ picked: true });
    off.add("bot");
    expect(chooseSessionModel("chat", "bot", route)).toBeNull();
    off.clear();
    expect(chooseSessionModel("chat", "bot", route)).toMatchObject({ picked: false, selection: { model: "model-a" } });
  });

  it("finishes a run it already holds as it was routed", () => {
    const off = new Set<string>();
    const { spine } = running(off);
    spine.delegations.open({ botId: "bot", threadId: "run-thread", requested: { instanceId: "engine", model: "model-a" }, audience: ["owner"], roleId: GENERAL_ROLE,
      requester: { botId: "lead", threadId: "lead-thread" }, request: { title: "Slice", brief: { goal: "Do it.", doneCheck: "it is done" } } });
    off.add("bot");
    expect(spineChoosesTurn("run-thread", "bot", [])).toBe(true);
    expect(spineChoosesTurn("chat", "bot", [])).toBe(false);
  });
});
