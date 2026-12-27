// Prove that a built copy of a connection's helper process (server/connections/
// child.ts) starts on its own, takes its settings over the private channel,
// makes a call to an app, and stops when told. For smoke-packaged-server.mjs,
// which gives it the copy it staged away from the repository; the app is a
// few lines on loopback. Starts no Hattera server.
import { fork } from "node:child_process";
import { createServer } from "node:http";

const KEY = "Bearer packaged-helper-fixture-key";

/** What came of it: `{ ok: true }`, or `error` with what the helper wrote. */
export async function probeConnectionHelper(entry, cwd) {
  const app = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.headers.authorization !== KEY) return res.writeHead(401).end();
      const { id, method } = JSON.parse(body || "{}");
      if (id === undefined) return res.writeHead(202).end();
      const result = method === "initialize"
        ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "packaged-fixture", version: "1" } }
        : { content: [{ type: "text", text: "packaged call answered" }] };
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    });
  });
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  // As supervisor.ts forks it, without the owner's environment.
  const child = fork(entry, [], { cwd, execArgv: [], env: { PATH: process.env.PATH, ELECTRON_RUN_AS_NODE: "1" }, serialization: "advanced", stdio: ["ignore", "pipe", "pipe", "ipc"] });
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const gone = new Promise((resolve) => {
    child.once("error", (error) => resolve({ error: String(error) }));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  /** The next message of this type, or how the helper ended before it. */
  const heard = (type) => Promise.race([gone, new Promise((resolve) => {
    child.on("message", (message) => { if (message.type === type || message.type === "failed") resolve(message); });
  })]);
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  try {
    const ready = await heard("ready");
    if (ready.type !== "ready") return { error: "it did not start", ready, output };
    const answered = heard("result");
    child.send({ type: "settings", spec: { type: "http", url: `http://127.0.0.1:${app.address().port}/mcp`, headers: { Authorization: KEY } } });
    child.send({ type: "request", id: 1, session: "packaged", method: "tools/call", params: '{"name":"probe","arguments":{}}' });
    const answer = await answered;
    if (!String(answer.result).includes("packaged call answered")) return { error: "it did not make the call", answer, output };
    child.send({ type: "shutdown" });
    const exit = await gone;
    return exit.code === 0 ? { ok: true } : { error: "it did not stop when told", exit, output };
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    app.closeAllConnections();
    await new Promise((resolve) => app.close(resolve));
  }
}
