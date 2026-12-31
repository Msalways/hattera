// The tools that wait until one is needed (more-tools.ts): what a turn is shown
// in their place, and that every one of them still runs, through the real
// proxy a driver spawns. No engine, server or keychain: the harness is a stub.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { waitForExit } from "../testing/cleanup.ts";
import { childEnv } from "../testing/hattera-env.ts";
import { availableTools, catalogProfileFromEnv } from "./agents-catalog.ts";
import { listedTools, MORE_TOOLS, openTool, WHEN_NEEDED } from "./more-tools.ts";

type Listed = { name: string; description: string; inputSchema: { properties: Record<string, { enum?: string[] }>; required?: string[] } };
/** A lead's direct chat with everything on, and an ordinary bot's. */
const LEAD = { OMB_BOT_ID: "bot-a", OMB_ROOM_TURN: "1", OMB_OWN_THREAD_CREATION: "1", OMB_SKILL_AUTHORING_ENABLED: "1", OMB_CHIEF_OF_STAFF: "1", OMB_ROUTING_SPINE: "1", OMB_TASK_THREADS: "1" };
const BOT = { ...LEAD, OMB_CHIEF_OF_STAFF: "0", OMB_ROUTING_SPINE: "0", OMB_TASK_THREADS: "0" };
const DIRECT = { ...LEAD, OMB_ROOM_TURN: "0" };
const toolsOf = (env: Record<string, string>) => availableTools(catalogProfileFromEnv(env)) as unknown as Listed[];
const names = (tools: readonly { name: string }[]) => tools.map((tool) => tool.name);
const size = (tools: unknown) => JSON.stringify(tools).length;

describe("the tools that wait until one is needed", () => {
  it("are named in the one tool shown in their place, and nothing else changes", () => {
    for (const env of [LEAD, BOT, DIRECT]) {
      const all = toolsOf(env);
      const listed = listedTools(all) as Listed[];
      const waiting = names(all).filter((name) => Object.hasOwn(WHEN_NEEDED, name));
      expect(waiting.length).toBeGreaterThan(5);
      expect(listed.slice(0, -1)).toEqual(all.filter((tool) => !waiting.includes(tool.name)));
      const opener = listed.at(-1)!;
      expect(opener.name).toBe(MORE_TOOLS);
      expect(opener.inputSchema.properties.name!.enum).toEqual(waiting);
      for (const name of waiting) expect(opener.description).toContain(`${name} (${WHEN_NEEDED[name]})`);
      // A bot is never told of a tool it does not have.
      for (const name of Object.keys(WHEN_NEEDED).filter((known) => !waiting.includes(known))) expect(JSON.stringify(opener)).not.toContain(name);
    }
  });

  it("are a third of a lead's list and more of an ordinary bot's", () => {
    expect(size(listedTools(toolsOf(LEAD)))).toBeLessThan(size(toolsOf(LEAD)) * 0.7);
    expect(size(listedTools(toolsOf(BOT)))).toBeLessThan(size(toolsOf(BOT)) * 0.6);
  });

  it("are never what a bot works, hands over or remembers with", () => {
    const shown = new Set([LEAD, BOT, DIRECT].flatMap((env) => names(listedTools(toolsOf(env)))));
    for (const name of ["delegate", "coordinate_bots", "send_to_bot", "list_bots", "list_room_targets", "ask_bot", "delegate_bot", "check_delegation", "wait_delegation", "start_thread", "stop_thread",
      "integrate", "request_review", "run_checks", "get_run", "list_runs", "post_to_room", "manage_room", "create_room_thread", "session_search", "session_read", "memory_update", "memory_log",
      "propose_team_memory", "tool_result_read", "attach_file", "select_computer", "vm_exec"]) {
      expect(shown, name).toContain(name);
    }
    // A teammate that does one piece of work has three tools and no opener.
    const worker = toolsOf({ ...LEAD, OMB_DELEGATED_RUN: "1" });
    expect(listedTools(worker)).toBe(worker);
  });

  it("are all tools there are: a renamed one does not stay behind here", () => {
    const every = new Set([LEAD, BOT, DIRECT].flatMap((env) => names(toolsOf(env))));
    expect(Object.keys(WHEN_NEEDED).filter((name) => !every.has(name))).toEqual([]);
  });

  it("wait for no bot whose tools its owner chose, and for none on text from outside", () => {
    const runtime = readFileSync(fileURLToPath(new URL("../runtime.ts", import.meta.url)), "utf8");
    expect(runtime.match(/OMB_MORE_TOOLS/g)).toHaveLength(1);
    expect(runtime).toContain('...(!turn.outsideText && !store.bot(botId)?.toolScope ? { OMB_MORE_TOOLS: "1" } : {}),');
  });

  it("are not run when something they need is missing, and the answer says what", () => {
    const all = toolsOf(LEAD);
    expect(openTool(all, { name: "propose_profile" })).toMatchObject({ isError: false, answer: expect.stringContaining('"inputSchema"') });
    expect(openTool(all, { name: "add_mcp_server", arguments: {} })).toMatchObject({ isError: true, answer: expect.stringContaining("Nothing was run: add_mcp_server also needs name") });
    expect(openTool(all, { name: "add_mcp_server", arguments: "not json" })).toMatchObject({ isError: true });
    // Some engines hand a free object over as its text.
    expect(openTool(all, { name: "list_routines", arguments: "{}" })).toEqual({ run: { name: "list_routines", arguments: {} } });
    for (const name of ["delegate", "no_such_tool", undefined]) expect(openTool(all, { name, arguments: {} })).toMatchObject({ isError: true, answer: expect.stringContaining("propose_routine") });
    // Another bot's tool is no way in.
    expect(openTool(toolsOf(BOT), { name: "create_bot", arguments: { name: "x" } })).toMatchObject({ isError: true });
  });
});

describe("through the proxy", () => {
  const asked: Array<{ method: string; path: string; body: Record<string, unknown> | null }> = [];
  const children: ChildProcess[] = [];
  let stub: Server;

  beforeAll(async () => {
    stub = createServer((req, res) => {
      let text = "";
      req.on("data", (part) => { text += part; });
      req.on("end", () => {
        const path = new URL(req.url!, "http://stub").pathname;
        asked.push({ method: req.method!, path, body: text ? JSON.parse(text) as Record<string, unknown> : null });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(req.method === "GET" ? { now: "2026-08-28T10:30:00.000Z", timeZone: "Asia/Kolkata", routines: [{ id: "routine-1", name: "Morning brief", enabled: true }] }
          : { requestId: "request-1", summary: "Name → Kiwi" }));
      });
    });
    await new Promise<void>((resolve) => stub.listen(0, "127.0.0.1", resolve));
  });
  afterAll(async () => {
    for (const child of children) await waitForExit(child, { signal: "SIGTERM" });
    await new Promise<void>((resolve) => stub.close(() => resolve()));
  });

  function open(env: Record<string, string>) {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./agents-proxy.ts", import.meta.url))], {
      env: { ...childEnv(), OMB_HARNESS_URL: `http://127.0.0.1:${(stub.address() as { port: number }).port}`, OMB_THREAD_ID: "t", OMB_COMMS_TOKEN: "token", OMB_TURN_DEPTH: "0", ...env },
      stdio: ["pipe", "pipe", "inherit"],
    });
    children.push(child);
    const waiting = new Map<number, (answer: any) => void>();
    let rest = "";
    child.stdout!.on("data", (part) => {
      rest += part;
      for (let end = rest.indexOf("\n"); end !== -1; end = rest.indexOf("\n")) {
        const answer = JSON.parse(rest.slice(0, end)) as { id: number };
        rest = rest.slice(end + 1);
        waiting.get(answer.id)?.(answer);
      }
    });
    let id = 0;
    const rpc = (method: string, params: unknown) => new Promise<any>((resolve) => {
      waiting.set(++id, resolve);
      child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
    return { list: async () => (await rpc("tools/list", {})).result.tools as Listed[], call: (name: string, args: unknown) => rpc("tools/call", { name, arguments: args }) };
  }

  it("a tool that waits is read, then run just as when it is called by its own name", async () => {
    const at = open({ ...LEAD, OMB_MORE_TOOLS: "1" });
    expect(await at.list()).toEqual(listedTools(toolsOf(LEAD)));

    const about = await at.call(MORE_TOOLS, { name: "propose_profile" });
    expect(about.result.isError).toBe(false);
    expect(about.result.content[0].text).toContain(JSON.stringify(toolsOf(LEAD).find((tool) => tool.name === "propose_profile")!.inputSchema));
    expect(asked).toEqual([]);

    const through = await at.call(MORE_TOOLS, { name: "propose_profile", arguments: { name: "Kiwi", reason: "The user asked" } });
    const first = asked.splice(0);
    const direct = await at.call("propose_profile", { name: "Kiwi", reason: "The user asked" });
    expect(first).toEqual([expect.objectContaining({ method: "POST", path: "/api/internal/profile-requests", body: expect.objectContaining({ changes: { name: "Kiwi" }, reason: "The user asked" }) })]);
    expect(asked.splice(0)).toEqual(first);
    expect(through.result).toEqual(direct.result);

    expect((await at.call(MORE_TOOLS, { name: "list_routines", arguments: {} })).result.content[0].text).toContain("Morning brief");
    asked.length = 0;
  });

  it("two bots are shown the same bytes, so an engine's cache serves both", async () => {
    const [one, two] = await Promise.all(["bot-a", "bot-b"].map((id) => open({ ...LEAD, OMB_BOT_ID: id, OMB_MORE_TOOLS: "1" }).list()));
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
  });

  it("without the switch the whole list is shown, and there is no way round it", async () => {
    const at = open(BOT);
    expect(await at.list()).toEqual(toolsOf(BOT));
    expect((await at.call(MORE_TOOLS, { name: "propose_profile", arguments: { name: "Kiwi" } })).error).toMatchObject({ message: "Unknown tool: more_tools" });
    expect(asked).toEqual([]);
  });
});
