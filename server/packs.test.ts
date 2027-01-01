import { describe, expect, it } from "vitest";
import { availableTools, catalogProfileFromEnv } from "./drivers/agents-catalog.ts";
import { isPackId, leadsTeam, PACK_IDS, PACKS, packOfTool, shownPacks } from "./packs.ts";

const EVERYTHING = { OMB_BOT_ID: "a", OMB_OWN_THREAD_CREATION: "1", OMB_SKILL_AUTHORING_ENABLED: "1", OMB_SHARED_COMPUTERS_ENABLED: "1", OMB_VOICE_NOTES: "1", OMB_CHIEF_OF_STAFF: "1", OMB_ROUTING_SPINE: "1", OMB_TASK_THREADS: "1" };
const every = new Set([{}, { OMB_ROOM_TURN: "1" }, { OMB_KNOWLEDGE_TOOLS: "1" }, { OMB_DELEGATED_RUN: "1" }, { OMB_CHIEF_OF_STAFF: "0" }]
  .flatMap((env) => availableTools(catalogProfileFromEnv({ ...EVERYTHING, ...env })).map((tool) => tool.name)));

describe("packs", () => {
  it("hold every tool of Hattera's once: a new one is put in a pack", () => {
    const packed = PACK_IDS.flatMap((id) => PACKS[id].tools);
    expect(new Set(packed).size).toBe(packed.length);
    expect([...every].filter((name) => !packOfTool(name))).toEqual([]);
    // the watcher's one tool is in no list of these
    expect(packed.filter((name) => !every.has(name) && name !== "create_options_card")).toEqual([]);
  });

  it("have rules that speak of their own tools", () => {
    for (const id of PACK_IDS) {
      const { rules } = PACKS[id];
      if (rules) expect(PACKS[id].tools.some((tool) => rules.includes(tool)), id).toBe(true);
    }
  });

  it("know who leads: the chief, the bound lead, or in a team with neither who serves no role", () => {
    const members = [{ id: "ann" }, { id: "bea" }, { id: "cas" }];
    const working = [{ roleId: "builder", bots: ["bea"] }, { roleId: "verifier", bots: ["cas"] }];
    const leads = (of: Omit<Parameters<typeof leadsTeam>[1], "leadRole">) => ["ann", "bea", "cas"].filter((id) => leadsTeam(id, { ...of, leadRole: "lead" }));
    expect(leads({ members, roles: [] })).toEqual([]);
    expect(leads({ members, roles: working })).toEqual(["ann"]);
    expect(leads({ members, roles: [...working, { roleId: "lead", bots: ["cas"] }] })).toEqual(["cas"]);
    expect(leads({ members: [{ id: "ann" }, { id: "bea", chiefOfStaff: true }, { id: "cas" }], roles: working })).toEqual(["bea"]);
    // Another team's lead and roles are not this one's.
    expect(leads({ members, roles: [...working, { roleId: "lead", bots: ["dan"] }] })).toEqual(["ann"]);
    expect(leads({ members, roles: [{ roleId: "builder", bots: ["dan"] }] })).toEqual([]);
  });

  it("are shown by what the bot is", () => {
    expect(shownPacks({})).toEqual(["base", "teammates"]);
    expect(shownPacks({ lead: true })).toEqual(["base", "teammates", "helpers", "runs", "threads"]);
    expect(shownPacks({ keepsRoom: true, localVm: true })).toEqual(["base", "teammates", "rooms", "vm"]);
    expect(isPackId("runs")).toBe(true);
    expect(isPackId("constructor")).toBe(false);
  });
});
