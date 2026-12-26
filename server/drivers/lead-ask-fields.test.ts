// 1b-04: the lead's ask in a task thread. Only a bot shown the room thread
// tools (the lead, with task threads on) sees coordinate_bots' difficulty,
// selection and reason, and the call sends them to the harness in its
// names.
import { describe, expect, it } from "vitest";

import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";
import { callTool, type ToolCallContext } from "./agents-call.ts";

const coordinateFields = (env: Record<string, string>) =>
  Object.keys((availableTools(catalogProfileFromEnv(env)).find((tool) => tool.name === "coordinate_bots")?.inputSchema.properties ?? {}) as object);

describe("coordinate_bots for a lead's ask (1b-04)", () => {
  it("shows difficulty, selection and reason only to the lead with task threads on", () => {
    expect(coordinateFields({ OMB_ROOM_TURN: "1", OMB_ROUTING_SPINE: "1", OMB_TASK_THREADS: "1" })).toEqual(expect.arrayContaining(["difficulty", "difficulty_reason", "selection", "reason", "bot_ids"]));
    const offProfiles: Array<Record<string, string>> = [{ OMB_ROOM_TURN: "1" }, { OMB_ROOM_TURN: "1", OMB_ROUTING_SPINE: "1" }];
    for (const env of offProfiles) {
      const fields = coordinateFields(env);
      expect(fields).toContain("bot_ids");
      for (const field of ["difficulty", "selection", "reason"]) expect(fields).not.toContain(field);
    }
  });

  it("offers the workspace's levels wherever a level can be said, in the same words for every engine, and explains them once", () => {
    const env = { OMB_ROOM_TURN: "1", OMB_ROUTING_SPINE: "1", OMB_TASK_THREADS: "1", OMB_LEVELS: JSON.stringify({ hard: "touches payments", normal: "the rest" }) };
    const tools = availableTools(catalogProfileFromEnv(env)) as { name: string; inputSchema: { properties: Record<string, any> } }[];
    const of = (name: string) => tools.find((tool) => tool.name === name)!.inputSchema.properties;
    const said = [of("delegate").difficulty, of("route_preview").profile.properties.difficulty, of("coordinate_bots").difficulty];
    for (const difficulty of said) expect(difficulty.enum).toEqual(["hard", "normal"]);
    expect(said[0].description).toBe("Say how hard the work is, not which model you want. Not sure: normal.\n- normal: the rest\n- hard: touches payments");
    expect(said.slice(1).map((difficulty) => difficulty.description)).toEqual(["As delegate's difficulty.", "Task threads only. As delegate's difficulty."]);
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
    await callTool("coordinate_bots", { bot_ids: ["b"], message: "Weigh in", difficulty: "hard", difficulty_reason: "two parts meet", reason: "small", selection: { id: "k3f9a" } }, ctx);
    await callTool("coordinate_bots", { bot_ids: ["b"], message: "Weigh in" }, ctx);
    expect(calls.map((call) => call.body)).toEqual([
      { botIds: ["b"], message: "Weigh in", difficulty: "hard", difficultyReason: "two parts meet", reason: "small", selection: { id: "k3f9a" } },
      { botIds: ["b"], message: "Weigh in" },
    ]);
  });
});
