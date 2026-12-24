// Some machines run a security scanner that holds the first open of a newly
// written file until it has judged the content. A file named mcp.json that
// carries an authorization header can be held for seconds (seen: 1 to 11 s),
// and a process waiting in that open does not end on SIGTERM either. Every
// turn's engine opens such a file at launch, so a suite that waits for an
// engine then fails for a reason nothing in its output names. This measures
// the hold, so a failure can say it.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** How long the first read of a new MCP config under `dir` takes, in
 * milliseconds, counted up to `capMs`. */
export async function newMcpConfigHoldMs(dir: string, capMs = 5_000): Promise<number> {
  const folder = mkdtempSync(join(dir, "hold-"));
  const file = join(folder, "mcp.json");
  // The name and header a turn's connected-apps entry has, and never the same
  // twice: a scanner remembers its verdict on content it has seen.
  writeFileSync(file, JSON.stringify({ mcpServers: { composio: { command: "node", args: [], env: {
    OMB_CONNECTOR_UPSTREAM_HEADERS: JSON.stringify({ authorization: `Bearer ${randomUUID()}` }),
  } } } }));
  const started = performance.now();
  let cap: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([readFile(file), new Promise((resolve) => { cap = setTimeout(resolve, capMs); })]);
    return Math.round(performance.now() - started);
  } finally {
    clearTimeout(cap);
    rmSync(folder, { recursive: true, force: true });
  }
}
