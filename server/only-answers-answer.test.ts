// Every client that starts a process and talks JSON-RPC with it numbers its own
// calls, and so does the other side. Both count from 1, so the other side's
// request often has the id of a call that is still open. It is not its answer.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { BrowserRuntime } from "./browser-runtime.ts";
import { fetchHermesAcpModels } from "./drivers/acp/hermes.ts";
import { AntigravityAcpClient } from "./drivers/antigravity-acp.ts";
import { OFFICIAL_CODEX_PROVIDER, readCodexModelCatalog } from "./drivers/codex-catalog.ts";
import { codexAccountRequest } from "./drivers/codex-identity.ts";
import { StdioMcp } from "./drivers/pi-mcp-extension.ts";
import { probeMcpServer } from "./mcp-probe.ts";
import { removeTempDir } from "./testing/cleanup.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** A process that asks something under the id of each call before it answers
 * that call with `results[method]`. */
function askingPeer(results: Record<string, unknown>): { command: string; home: string; env: Record<string, string> } {
  const home = mkdtempSync(join(tmpdir(), "omb-asking-peer-"));
  cleanups.push(() => removeTempDir(home));
  const command = join(home, "peer.cjs");
  writeFileSync(command, `#!/usr/bin/env node
const results = ${JSON.stringify(results)};
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined || method === undefined) return;
  send({ id, method: "peer/asks", params: {} });
  send({ id, result: results[method] });
});
`, { mode: 0o755 });
  return { command, home, env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex") } };
}

const TOOLS = { tools: [{ name: "read_notes", description: "Read saved notes", inputSchema: { type: "object" } }] };

// The peer is started through its shebang line, which Windows does not read.
describe.skipIf(process.platform === "win32")("a request of the other side is no answer to an open call", () => {
  it("in the MCP client of the Pi extension", async () => {
    const peer = askingPeer({ initialize: {}, "tools/list": TOOLS, "tools/call": { content: [{ type: "text", text: "the notes" }] } });
    const client = new StdioMcp({ command: peer.command, env: peer.env });
    cleanups.push(() => client.dispose());
    await client.init();
    expect(await client.listTools()).toMatchObject([{ name: "read_notes" }]);
    expect((await client.callTool("read_notes", {})).content).toEqual([{ type: "text", text: "the notes" }]);
  });

  it("in the Test button of an MCP server", async () => {
    const peer = askingPeer({ initialize: { protocolVersion: "2025-06-18" }, "tools/list": TOOLS });
    expect(await probeMcpServer({ command: peer.command, args: [], env: peer.env, enabled: false }, 5_000))
      .toEqual({ ok: true, tools: [{ name: "read_notes", description: "Read saved notes" }] });
  });

  it("in the browser runtime", async () => {
    const peer = askingPeer({ initialize: { protocolVersion: "2024-11-05" }, "tools/list": TOOLS });
    const runtime = new BrowserRuntime({ requestTimeoutMs: 5_000 });
    cleanups.push(() => runtime.closeAll());
    const listed = await runtime.agentRpc("profile", { command: peer.command, args: [], env: peer.env }, "tools/list", {}) as { tools: Array<{ name: string }> };
    expect(listed.tools.map((tool) => tool.name)).toContain("read_notes");
  });

  it("in the model list and the account of an app server", async () => {
    const peer = askingPeer({
      initialize: { userAgent: "fixture" },
      "model/list": { data: [{ id: "listed-model", displayName: "Listed", isDefault: true }] },
      "account/usage/read": { summary: { lifetimeTokens: 7 } },
    });
    expect(await readCodexModelCatalog(peer.env, async () => { throw new Error("nothing to fetch"); }, peer.command)).toMatchObject({
      default: "listed-model", options: [{ id: "listed-model", label: "Listed", vendor: OFFICIAL_CODEX_PROVIDER }],
    });
    expect(await codexAccountRequest(peer.command, peer.env, "account/usage/read")).toEqual({ summary: { lifetimeTokens: 7 } });
  });

  it("in the ACP clients that only ask a question", async () => {
    const peer = askingPeer({
      initialize: { protocolVersion: 1 },
      "session/new": { models: { availableModels: [{ modelId: "listed-model", name: "Listed" }] } },
    });
    expect(await fetchHermesAcpModels(peer.command, peer.env)).toMatchObject([{ id: "listed-model", label: "Listed" }]);
    const client = new AntigravityAcpClient(
      { executablePath: peer.command, harnessPath: peer.command, source: "managed", version: "1" },
      { environment: peer.env } as ConstructorParameters<typeof AntigravityAcpClient>[1], peer.home,
    );
    cleanups.push(() => client.close());
    expect(await client.initialize(5_000)).toEqual({ protocolVersion: 1 });
  });
});
