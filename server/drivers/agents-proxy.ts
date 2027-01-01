// The "agents" MCP server — spawned inside a bot's agent process (via the
// "agents" integration). Exposes the teammate, room, routine, memory and
// skill tools, each routed back through the harness so the harness stays the
// single owner of turns, permissions, and recursion limits.
//
// Speaks raw JSON-RPC 2.0 over stdio (no MCP SDK — house style, matches
// permission-proxy). All state comes from env, injected by the harness when
// it builds the integration (catalogProfileFromEnv and
// toolCallContextFromEnv read it). The main ones:
//   OMB_HARNESS_URL  base URL of the harness (http://127.0.0.1:8799)
//   OMB_BOT_ID       the calling bot's id (excluded from list_bots; sender)
//   OMB_COMMS_TOKEN  shared secret for the localhost-only internal endpoints
//   OMB_TURN_DEPTH   this turn's comms depth (the harness refuses recursion)
//   OMB_EXTERNAL_RUNTIME  "1" for a standing process: peer tools and polling only
//   OMB_CHIEF_OF_STAFF    "1" for a Chief of Staff, the only bot shown the Chief-only tools
//
// This file is the stdio front end only. What the tools are and which a turn
// sees: agents-catalog.ts. Which of them wait until one is needed:
// more-tools.ts. What a call does: agents-call.ts. How the harness is reached:
// agents-client.ts. The harness spawns THIS file as its own process
// (server/proxy-paths.ts), and scripts/bundle-server.mjs inlines the others
// into it, so a packaged build still ships one agents-proxy.js.
import readline from "node:readline";

import { availableTools, catalogProfileFromEnv, shownFrom } from "./agents-catalog.ts";
import { callTool, capResult, toolCallContextFromEnv } from "./agents-call.ts";
import type { Json } from "./agents-client.ts";
import { listedTools, MORE_TOOLS, openTool } from "./more-tools.ts";
import { ENDS_TURN_META } from "../routing/hand-in.ts";

const PROFILE = catalogProfileFromEnv(process.env);
const AVAILABLE_TOOLS = availableTools(PROFILE);
const SHOWN = shownFrom(PROFILE);
const LISTED_TOOLS = listedTools(AVAILABLE_TOOLS, SHOWN);
const OPENS_MORE = LISTED_TOOLS.some((tool) => tool.name === MORE_TOOLS);
// A warm engine keeps this process across its turns; the harness keeps
// every per-turn limit, so nothing here counts.
const CONTEXT = toolCallContextFromEnv(process.env);

const send = (msg: Json) => process.stdout.write(JSON.stringify(msg) + "\n");
const ok = (id: unknown, result: unknown) => send({ jsonrpc: "2.0", id, result });
const rpcErr = (id: unknown, code: number, message: string) => send({ jsonrpc: "2.0", id, error: { code, message } });
const textResult = (id: unknown, text: string, isError = false, endsTurn = false) =>
  ok(id, { content: [{ type: "text", text }], isError, ...(endsTurn ? { _meta: { [ENDS_TURN_META]: true } } : {}) });

async function handle(msg: Json) {
  const id = msg.id;
  const method = msg.method as string | undefined;
  if (!method) return;
  const params = (msg.params ?? {}) as Json;
  switch (method) {
    case "initialize":
      ok(id, {
        protocolVersion: (params.protocolVersion as string) ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "openmausbot-agents", version: "0.1.0" },
      });
      return;
    case "notifications/initialized":
    case "notifications/cancelled":
      return;
    case "ping":
      ok(id, {});
      return;
    case "tools/list":
      ok(id, { tools: LISTED_TOOLS });
      return;
    case "tools/call": {
      let name = params.name as string;
      let args = (params.arguments ?? {}) as Json;
      if (name === MORE_TOOLS && OPENS_MORE) {
        const opened = openTool(AVAILABLE_TOOLS, SHOWN, args);
        if ("answer" in opened) return textResult(id, opened.answer, opened.isError);
        ({ name, arguments: args } = opened.run);
      }
      if (!AVAILABLE_TOOLS.some((t) => t.name === name)) return rpcErr(id, -32602, `Unknown tool: ${name}`);
      try {
        const { text, isError, passthrough, endsTurn } = await callTool(name, args, CONTEXT);
        if (passthrough) ok(id, passthrough);
        else textResult(id, name === "tool_result_read" ? text : await capResult(text, CONTEXT), isError, endsTurn);
      } catch (e) {
        textResult(id, await capResult((e as Error).message, CONTEXT), true);
      }
      return;
    }
    default:
      if (id !== undefined) rpcErr(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  let msg: Json;
  try {
    msg = JSON.parse(t) as Json;
  } catch {
    return;
  }
  void handle(msg).catch((e) => {
    if (msg.id !== undefined) rpcErr(msg.id, -32603, (e as Error).message);
  });
});
rl.on("close", () => process.exit(0));
