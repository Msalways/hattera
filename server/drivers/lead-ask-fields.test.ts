// What coordinate_bots takes beside its message. Every bot says how hard a
// job is while routing chooses the models; only a bot shown the room thread
// tools (1b-04: the lead, with task threads on) also sees selection and
// reason. The call sends them to the harness in its names.
import { describe, expect, it } from "vitest";

import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";
import { callTool, type ToolCallContext } from "./agents-call.ts";

const coordinateFields = (env: Record<string, string>) =>
  Object.keys((availableTools(catalogProfileFromEnv(env)).find((tool) => tool.name === "coordinate_bots")?.inputSchema.properties ?? {}) as object);

describe("manage_room for the bot that keeps a room", () => {
  const manage = (env: Record<string, string>) => availableTools(catalogProfileFromEnv({ OMB_ROOM_TURN: "1", ...env })).find((tool) => tool.name === "manage_room");

  it("is the bulletin alone unless it is a Chief, and is not shown to the other bots", () => {
    expect(manage({})).toBeUndefined();
    const keeper = manage({ OMB_ROOM_KEEPER: "1" })!;
    expect(Object.keys(keeper.inputSchema.properties)).toEqual(["room_id", "action", "bulletin"]);
    expect((keeper.inputSchema.properties as Record<string, { enum?: string[] }>).action!.enum).toEqual(["set_bulletin"]);
    expect(manage({ OMB_ROOM_KEEPER: "1", OMB_CHIEF_OF_STAFF: "1" })).toEqual(manage({ OMB_CHIEF_OF_STAFF: "1" }));
    // Nothing else of a Chief's comes with it.
    const names = (env: Record<string, string>) => availableTools(catalogProfileFromEnv({ OMB_ROOM_TURN: "1", ...env })).map((tool) => tool.name);
    expect(names({ OMB_ROOM_KEEPER: "1" }).filter((name) => !names({}).includes(name))).toEqual(["manage_room"]);
  });
});

describe("coordinate_bots for a lead's ask (1b-04)", () => {
  it("asks how hard a job is while routing is on, and shows selection and reason only to the lead with task threads on", () => {
    expect(coordinateFields({ OMB_ROOM_TURN: "1", OMB_ROUTING_SPINE: "1", OMB_TASK_THREADS: "1" })).toEqual(expect.arrayContaining(["difficulty", "difficulty_reason", "selection", "reason", "bot_ids"]));
    const off = coordinateFields({ OMB_ROOM_TURN: "1" });
    const routed = coordinateFields({ OMB_ROOM_TURN: "1", OMB_ROUTING_SPINE: "1" });
    for (const fields of [off, routed]) {
      expect(fields).toEqual(expect.arrayContaining(["bot_ids", "thread_id", "job"]));
      for (const field of ["selection", "reason", "risk"]) expect(fields).not.toContain(field);
    }
    expect(routed).toEqual(expect.arrayContaining(["difficulty", "difficulty_reason"]));
    expect(off).not.toContain("difficulty");
  });

  it("offers the workspace's levels wherever a level can be said, in the same words for every engine, and explains them once", () => {
    const env = { OMB_ROOM_TURN: "1", OMB_ROUTING_SPINE: "1", OMB_TASK_THREADS: "1", OMB_LEVELS: JSON.stringify({ hard: "touches payments", normal: "the rest" }) };
    const tools = availableTools(catalogProfileFromEnv(env)) as { name: string; inputSchema: { properties: Record<string, any> } }[];
    const of = (name: string) => tools.find((tool) => tool.name === name)!.inputSchema.properties;
    const said = [of("delegate").difficulty, of("route_preview").profile.properties.difficulty, of("coordinate_bots").difficulty];
    for (const difficulty of said) expect(difficulty.enum).toEqual(["hard", "normal"]);
    expect(said[0].description).toBe("Judge by what can go wrong: small is not easy. Name no model. Not sure: normal.\n- normal: the rest\n- hard: touches payments");
    expect(said.slice(1).map((difficulty) => difficulty.description)).toEqual(["As delegate's difficulty.", "As delegate's difficulty."]);
    // Without them: every level.
    const { OMB_LEVELS: _levels, ...plain } = env;
    expect((availableTools(catalogProfileFromEnv(plain)).find((tool) => tool.name === "delegate")!.inputSchema.properties as Record<string, any>).difficulty.enum).toEqual(["extra_hard", "hard", "normal", "easy", "very_easy"]);
  });

  it("sends them in the harness's names", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ctx: ToolCallContext = {
      botId: "bot-lead", threadId: "thread-a", depth: 0, externalRuntime: false, coordinating: true, sharedComputers: false,
      client: {
        api: async (path, init) => {
          calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined });
          return { receipts: [] };
        },
        apiResponse: async () => { throw new Error("unused"); },
      },
    };
    await callTool("coordinate_bots", { bot_ids: ["b"], message: "Weigh in", decisions: [], difficulty: "hard", difficulty_reason: "two parts meet", reason: "small", selection: { id: "k3f9a" } }, ctx);
    await callTool("coordinate_bots", { bot_ids: ["b"], message: "Weigh in", decisions: [] }, ctx);
    expect(calls.map((call) => call.body)).toEqual([
      { botIds: ["b"], message: "Weigh in", decisions: [], difficulty: "hard", difficultyReason: "two parts meet", reason: "small", selection: { id: "k3f9a" } },
      { botIds: ["b"], message: "Weigh in", decisions: [] },
    ]);
  });
});
