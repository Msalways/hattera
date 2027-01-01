// 1b-02: the lead's room thread tools are mounted only when the harness says
// so (OMB_TASK_THREADS with the routing spine), never to an external runtime
// or a delegated worker; each call sends the harness the request it takes
// and turns its answer into one short line.
import { describe, expect, it } from "vitest";

import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";
import type { ToolCallContext } from "./agents-call.ts";
import { callTool } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";
import { ROOM_THREAD_TOOLS } from "./room-thread-tools.ts";

const NAMES = ROOM_THREAD_TOOLS.map((tool) => tool.name);
const names = (env: Record<string, string>) => availableTools(catalogProfileFromEnv(env)).map((tool) => tool.name);

describe("room thread tools in the catalog (1b-02)", () => {
  it("are not mounted while task threads are off", () => {
    expect(NAMES).toEqual(["create_room_thread", "update_task_card", "close_room_thread", "close_discussion"]);
    const offProfiles: Array<Record<string, string>> = [{ OMB_ROOM_TURN: "1" }, { OMB_ROOM_TURN: "1", OMB_ROUTING_SPINE: "1" }, { OMB_ROOM_TURN: "1", OMB_TASK_THREADS: "1" }];
    for (const env of offProfiles) {
      expect(names(env).filter((name) => NAMES.includes(name))).toEqual([]);
    }
  });

  it("are mounted in room and direct turns with the flag and the spine, never to an external runtime or a worker", () => {
    expect(names({ OMB_ROOM_TURN: "1", OMB_ROUTING_SPINE: "1", OMB_TASK_THREADS: "1" })).toEqual(expect.arrayContaining(NAMES));
    expect(names({ OMB_ROUTING_SPINE: "1", OMB_TASK_THREADS: "1" })).toEqual(expect.arrayContaining(NAMES));
    expect(names({ OMB_EXTERNAL_RUNTIME: "1", OMB_ROUTING_SPINE: "1", OMB_TASK_THREADS: "1" }).filter((name) => NAMES.includes(name))).toEqual([]);
    expect(names({ OMB_DELEGATED_RUN: "1", OMB_ROUTING_SPINE: "1", OMB_TASK_THREADS: "1" })).toEqual(["run_helpers", "submit_result", "propose_checks", "run_checks"]);
  });
});

function context(reply: (path: string, body: any) => { ok: boolean; status: number; body: Json }) {
  const calls: Array<{ path: string; body: any }> = [];
  const ctx: ToolCallContext = {
    botId: "bot-lead", threadId: "thread-a", depth: 0, externalRuntime: false, coordinating: true, sharedComputers: false,
    client: {
      api: async () => { throw new Error("unused"); },
      apiResponse: async (path, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        calls.push({ path, body });
        return reply(path, body);
      },
    },
  };
  return { ctx, calls };
}

describe("room thread tool calls (1b-02)", () => {
  it("create_room_thread sends the card in the harness's names and answers in one line", async () => {
    const { ctx, calls } = context(() => ({ ok: true, status: 201, body: { threadId: "thread-new", title: "Export", kind: "task" } }));
    const result = await callTool("create_room_thread", { kind: "task", title: "Export", card: { brief: "b", done_check: "d", open_questions: ["q"] } }, ctx);
    expect(calls).toEqual([{ path: "/api/internal/room-threads", body: { kind: "task", title: "Export", card: { brief: "b", doneCheck: "d", openQuestions: ["q"] } } }]);
    expect(result).toEqual({ text: "Opened task thread #Export [thread id: thread-new]. No turn started; ask teammates there when it needs them." });
  });

  it("passes a refusal on as an error, and needs a thread id for the other two", async () => {
    const { ctx } = context(() => ({ ok: false, status: 403, body: { error: "Only the room's lead can." } }));
    expect(await callTool("update_task_card", { thread_id: "thread-x", card: { brief: "b" } }, ctx)).toEqual({ text: "Couldn't update that card: Only the room's lead can.", isError: true });
    expect(await callTool("close_room_thread", {}, ctx)).toEqual({ text: "close_room_thread needs the thread_id create_room_thread returned.", isError: true });
  });

  it("close_room_thread sends the note to the thread's close route", async () => {
    const { ctx, calls } = context(() => ({ ok: true, status: 200, body: { threadId: "thread-x", title: "Export", status: "closed" } }));
    expect((await callTool("close_room_thread", { thread_id: "thread-x", note: "shipped" }, ctx)).text).toMatch(/^Closed #Export\./);
    expect(calls).toEqual([{ path: "/api/internal/room-threads/thread-x/close", body: { note: "shipped" } }]);
  });

  it("close_discussion sends the outcome and text to the thread's discussion route (1b-05)", async () => {
    const { ctx, calls } = context(() => ({ ok: true, status: 200, body: { threadId: "thread-x", title: "Formats", outcome: "decided", status: "decided" } }));
    expect((await callTool("close_discussion", { thread_id: "thread-x", outcome: "decided", text: "CSV first." }, ctx)).text)
      .toBe("Decision posted in #Formats and kept. The next ask there opens a new discussion.");
    expect(calls).toEqual([{ path: "/api/internal/room-threads/thread-x/discussion", body: { outcome: "decided", text: "CSV first." } }]);
    const asked = context(() => ({ ok: true, status: 200, body: { threadId: "thread-x", title: "Formats", outcome: "ask_owner", status: "waiting_owner" } }));
    expect((await callTool("close_discussion", { thread_id: "thread-x", outcome: "ask_owner", text: "CSV or JSON?" }, asked.ctx)).text).toMatch(/^Question posted in #Formats; the person is notified\./);
    const refused = context(() => ({ ok: false, status: 409, body: { error: "This thread is closed." } }));
    expect(await callTool("close_discussion", { thread_id: "thread-x", outcome: "decided", text: "x" }, refused.ctx)).toEqual({ text: "Couldn't close that discussion: This thread is closed.", isError: true });
  });
});
