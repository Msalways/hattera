// The tools that wait until one is needed (more-tools.ts): what a turn is shown
// in their place, and that every one of them still runs, through the real
// proxy a driver spawns. No engine, server or keychain: the harness is a stub.
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { waitForExit } from "../testing/cleanup.ts";
import { childEnv } from "../testing/hattera-env.ts";
import { PACKS, packOfTool, ROUTINE_PROMPT, shownPacks, type PackReader } from "../packs.ts";
import { availableTools, catalogProfileFromEnv, shownFrom } from "./agents-catalog.ts";
import { listedTools as list, MORE_TOOLS, openTool as openIn } from "./more-tools.ts";

type Listed = { name: string; description: string; inputSchema: { properties: Record<string, { enum?: string[] }>; required?: string[] } };
const packs = (bot: PackReader) => ({ OMB_SHOWN_PACKS: shownPacks(bot).join(",") });
/** A lead's direct chat with everything on, and an ordinary bot's. */
const LEAD = { OMB_BOT_ID: "bot-a", OMB_ROOM_TURN: "1", OMB_OWN_THREAD_CREATION: "1", OMB_SKILL_AUTHORING_ENABLED: "1", OMB_CHIEF_OF_STAFF: "1", OMB_ROUTING_SPINE: "1", OMB_TASK_THREADS: "1", ...packs({ lead: true }) };
const BOT = { ...LEAD, OMB_CHIEF_OF_STAFF: "0", OMB_TASK_THREADS: "0", ...packs({}) };
const DIRECT = { ...LEAD, OMB_ROOM_TURN: "0" };
const toolsOf = (env: Record<string, string>) => availableTools(catalogProfileFromEnv(env)) as unknown as Listed[];
const shownTo = (env: Record<string, string>) => shownFrom(catalogProfileFromEnv(env));
const listed = (env: Record<string, string>) => list(toolsOf(env), shownTo(env)) as Listed[];
const openTool = (env: Record<string, string>, args: unknown) => openIn(toolsOf(env), shownTo(env), args);
const names = (tools: readonly { name: string }[]) => tools.map((tool) => tool.name);
const size = (tools: unknown) => JSON.stringify(tools).length;

describe("the menu", () => {
  it("names by pack what is not shown from the start, and nothing else changes", () => {
    for (const env of [LEAD, BOT, DIRECT]) {
      const all = toolsOf(env);
      const shown = shownTo(env).packs!;
      const waiting = all.filter((tool) => !shown.has(packOfTool(tool.name)!)).map((tool) => tool.name);
      expect(waiting.length).toBeGreaterThan(5);
      expect(listed(env).slice(0, -1)).toEqual(all.filter((tool) => !waiting.includes(tool.name)));
      const menu = listed(env).at(-1)!;
      expect(menu.name).toBe(MORE_TOOLS);
      const said = menu.description.split("\n").filter((line) => line.startsWith("- ")).flatMap((line) => line.slice(line.lastIndexOf(": ") + 2).split(", "));
      expect(said.sort()).toEqual([...waiting].sort());
    }
    // A bot is never told of a tool it does not have.
    expect(listed(BOT).at(-1)!.description).not.toContain("create_bot");
    expect(listed(LEAD).at(-1)!.description).toContain(`- ${PACKS.routines.about}: list_routines, propose_routine, propose_routine_action`);
  });

  it("keeps an ordinary bot's list small, and a lead's to what it leads with", () => {
    expect(size(listed(BOT))).toBeLessThan(18_500);
    expect(size(listed(LEAD))).toBeLessThan(47_000);
    expect(size(listed(BOT))).toBeLessThan(size(toolsOf(BOT)) * 0.35);
  });

  it("holds nothing a bot answers, remembers or asks a teammate with", () => {
    for (const env of [LEAD, BOT, DIRECT]) {
      const shown = names(listed(env));
      for (const name of ["session_search", "session_read", "memory_update", "tool_result_read", "attach_file", "select_computer", "list_bots", "start_thread"]) expect(shown, name).toContain(name);
      expect(shown).toContain(env === DIRECT ? "ask_bot" : "coordinate_bots");
    }
    for (const name of ["delegate", "route_preview", "list_runs", "get_run", "run_checks", "integrate", "request_review", "create_room_thread", "stop_thread"]) expect(names(listed(LEAD)), name).toContain(name);
    expect(names(listed(BOT))).not.toContain("delegate");
    // A teammate that does one piece of work has three tools and no menu.
    const worker = { ...LEAD, OMB_DELEGATED_RUN: "1" };
    expect(names(listed(worker))).toEqual(names(toolsOf(worker)));
  });

  it("is not there without packs, nor on text from outside", () => {
    const { OMB_SHOWN_PACKS: _packs, ...bare } = LEAD;
    expect(names(listed(bare))).toEqual(names(toolsOf(bare)));
    expect(names(listed({ ...bare, OMB_OUTSIDE_TEXT: "1" }))).not.toContain(MORE_TOOLS);
  });

  it("leaves out what the owner did not choose, and shows what they chose by name", () => {
    const only = { ...BOT, OMB_TOOL_SELECTION: JSON.stringify({ allow: ["mcp:agents:session_search", "mcp:agents:list_routines"] }) };
    expect(names(listed(only))).toEqual(["session_search", "list_routines"]);
    const less = { ...BOT, OMB_TOOL_SELECTION: JSON.stringify({ deny: ["mcp:agents:propose_routine"] }) };
    expect(listed(less).at(-1)!.description).toContain("list_routines, propose_routine_action");
    expect(openTool(less, { name: "propose_routine", arguments: {} })).toMatchObject({ isError: true });
    // One that cannot be read allows nothing.
    expect(listed({ ...BOT, OMB_TOOL_SELECTION: "{" })).toEqual([]);
  });

  it("answers with what a tool takes and its rules, and says what is missing", () => {
    expect(openTool(LEAD, { name: "propose_routine" })).toMatchObject({ isError: false, answer: expect.stringContaining('"inputSchema"') });
    expect(openTool(LEAD, { name: "propose_routine" })).toMatchObject({ answer: expect.stringContaining(ROUTINE_PROMPT) });
    expect(openTool(LEAD, { name: "add_mcp_server", arguments: {} })).toMatchObject({ isError: true, answer: expect.stringContaining("Nothing was run: add_mcp_server also needs name") });
    expect(openTool(LEAD, { name: "add_mcp_server", arguments: "not json" })).toMatchObject({ isError: true });
    // Some engines hand a free object over as its text.
    expect(openTool(LEAD, { name: "list_routines", arguments: "{}" })).toEqual({ run: { name: "list_routines", arguments: {} } });
    for (const name of ["delegate", "no_such_tool", undefined]) expect(openTool(LEAD, { name, arguments: {} })).toMatchObject({ isError: true, answer: expect.stringContaining("propose_routine") });
    // Another bot's tool is no way in.
    expect(openTool(BOT, { name: "create_bot", arguments: { name: "x" } })).toMatchObject({ isError: true });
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
    const at = open({ ...LEAD });
    expect(await at.list()).toEqual(listed(LEAD));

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
    const [one, two] = await Promise.all(["bot-a", "bot-b"].map((id) => open({ ...LEAD, OMB_BOT_ID: id }).list()));
    expect(JSON.stringify(one)).toBe(JSON.stringify(two));
  });

  it("without packs the whole list is shown, and there is no menu to call", async () => {
    const { OMB_SHOWN_PACKS: _packs, ...bare } = BOT;
    const at = open(bare);
    expect(await at.list()).toEqual(toolsOf(bare));
    expect((await at.call(MORE_TOOLS, { name: "propose_profile", arguments: { name: "Kiwi" } })).error).toMatchObject({ message: "Unknown tool: more_tools" });
    expect(asked).toEqual([]);
  });
});
