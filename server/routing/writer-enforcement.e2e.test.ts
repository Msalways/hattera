// P2-23 and the S1 readiness path, end to end on the real harness with the
// routing spine on and fake engines:
//
// - Whether an engine enforces permissions per call is Hattera's own check
//   (model facts, rule 5), run here on each fake engine: the fake Claude
//   holds the write for approval and passes, the fake pi writes it unasked
//   and fails, and the fake OpenCode attempts nothing, so the check cannot
//   tell (unknown).
// - A writer role (builder) is routed only to an engine that passed: the
//   fake pi and the fake OpenCode are excluded with `no-enforcement`, in
//   route_preview and in delegate; a reader (verifier) may run on them.
// - The run's approval mode reaches the router on every delegate path: the
//   recorded decision carries it, and route_preview applies it.
// - Needs you names the engines the check keeps out (setup items), and an
//   engine the owner vouches for leaves it.
// - A Chief on Approve for me hands that level to its builder's run (on the
//   fake Claude with native permission modes): reads and edits in the
//   builder's folder run without a card, and a hard stop (git push) still
//   reaches the owner, never the lead.
//
// The lead runs on a gated fake Claude whose turns hold until the test
// writes their gate, so its agents tools can be called through the proxy
// its engine was given, as delegate.e2e.test.ts does.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "../testing/cleanup.ts";
import { runEnforcementChecks } from "../testing/enforcement-checks.ts";
import { placeEveryModel } from "../testing/pool-admission.ts";
import { freePortBlock } from "../testing/ports.ts";
import { handoffArgs } from "../testing/handoff-args.ts";
import type { PoolEntry, PoolResponse } from "../../shared/routing.ts";
import { candidateId } from "./lead-routing.ts";

const SERVER_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(SERVER_DIR, "..");
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const FAKE_PI = join(SERVER_DIR, "testing", "fake-pi-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");
const MARKER = "Edit the greeting";

let child: ChildProcess;
let home = "";
let gates = "";
let base = "";
let stderr = "";
let forgeFolder = "";

const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: response.status === 204 ? null : await response.json() };
};
const release = (key: string) => writeFileSync(join(gates, `${key}.gate`), "finish");
const dumpOf = (key: string): { mcpConfig?: any } | undefined => {
  try {
    return JSON.parse(readFileSync(join(gates, `${key}.json`), "utf8"));
  } catch {
    return undefined;
  }
};
const liveToken = async (threadId: string) => {
  await expect.poll(() => dumpOf(threadId)?.mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN, { timeout: 15_000 }).toBeTruthy();
};
/** Call a tool through the agents proxy a live turn's engine was given. */
const proxyCall = async (threadId: string, name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> => {
  await liveToken(threadId);
  const server = dumpOf(threadId)!.mcpConfig.mcpServers.agents;
  const proxy = spawn(server.command, server.args, { cwd: ROOT, env: { ...process.env, ...server.env }, stdio: ["pipe", "pipe", "pipe"] });
  const lines = createInterface({ input: proxy.stdout });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await new Promise<any>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`Mounted proxy ${name} timed out`)), 15_000);
      lines.on("line", (line) => {
        const response = JSON.parse(line);
        if (response.error) { reject(new Error(JSON.stringify(response.error))); return; }
        if (response.id === 1) {
          proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
          proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: handoffArgs(name, args) } }) + "\n");
        }
        if (response.id === 2) resolve(response.result);
      });
      proxy.once("exit", (code, signal) => reject(new Error(`Mounted proxy exited before replying: ${signal ?? code}`)));
      proxy.stderr.resume();
      proxy.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "p2-23-fixture", version: "1" } } }) + "\n");
    });
    return { text: String(result?.content?.[0]?.text ?? ""), isError: result?.isError === true };
  } finally {
    clearTimeout(timer);
    lines.close();
    proxy.stdin.destroy();
    await waitForExit(proxy, { signal: "SIGTERM" });
  }
};

const botState = async (botId: string) => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).find((bot) => bot.id === botId);
const taskOf = async (botId: string, threadId: string) => (await botState(botId))?.tasks.find((task: any) => task.threadId === threadId);
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const cards = async (threadId: string) => (await messages(threadId)).filter((m) => m.kind === "options" && m.card?.requestType === "permission");
const pool = async (): Promise<PoolResponse> => (await api("GET", "/api/routing/pool")).body;
const createBot = async (name: string, instanceId: string, model: string, extra: Record<string, unknown> = {}) => {
  const created = (await api("POST", "/api/bots", {})).body.bot;
  const patched = await api("PATCH", `/api/bots/${created.id}`, { name, notifications: true, modelSelection: { instanceId, model }, ...extra });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return patched.body.bot as { id: string; threadId: string; name: string };
};
/** Hold a turn open on the lead's own thread, pinned to the lead's model. */
const holdLead = async (lead: { id: string; threadId: string }, text: string) => {
  await expect.poll(async () => Boolean((await botState(lead.id))?.busy), { timeout: 15_000 }).toBe(false);
  const task = (await botState(lead.id))?.tasks?.find((candidate: any) => candidate.threadId === lead.threadId);
  if (task?.modelRouting === "pending") {
    const pinned = await api("PATCH", `/api/bots/${lead.id}/tasks/${lead.threadId}`, { modelSelection: (await botState(lead.id)).modelSelection });
    expect(pinned.status, JSON.stringify(pinned.body)).toBe(200);
  }
  rmSync(join(gates, `${lead.threadId}.gate`), { force: true });
  rmSync(join(gates, `${lead.threadId}.json`), { force: true });
  const sent = await api("POST", `/api/bots/${lead.id}/messages`, { text, threadId: lead.threadId });
  expect(sent.status).toBe(202);
  await liveToken(lead.threadId);
};
const decisionOf = (runId: string): { constraints: any; excluded: any[]; chosen: string } => {
  const db = new DatabaseSync(join(home, ".openmausbot", "hattera.db"), { readOnly: true });
  try {
    const row = db.prepare("SELECT d.constraints_json, d.excluded_json, d.chosen_instance_id FROM runs r JOIN route_decisions d ON d.id = r.route_decision_id WHERE r.id = ?")
      .get(runId) as { constraints_json: string; excluded_json: string; chosen_instance_id: string };
    return { constraints: JSON.parse(row.constraints_json), excluded: JSON.parse(row.excluded_json), chosen: row.chosen_instance_id };
  } finally {
    db.close();
  }
};
/** Levels are set while no bot works: a widening needs a person otherwise. */
const allIdle = () => expect.poll(async () => ((await api("GET", "/api/bots?messages=0")).body.bots as any[]).some((bot) => bot.busy), { timeout: 30_000 }).toBe(false);
const idsIn = (text: string) => ({
  threadId: /\[thread id: ([\w-]+)\]/.exec(text)?.[1] ?? "",
  runId: /\[run id: ([\w-]+)\]/.exec(text)?.[1] ?? "",
});
const brief = (goal: string) => ({ goal, scope_in: "hello.ts", scope_out: "everything else", files: ["hello.ts"], done_check: "the greeting reads hello" });
const ids = (entries: PoolEntry[], instanceId: string) => entries.filter((entry) => entry.instanceId === instanceId).map((entry) => candidateId(entry));

beforeAll(async () => {
  for (const cli of [FAKE_CLAUDE, FAKE_ACP, FAKE_PI]) chmodSync(cli, 0o755);
  home = mkdtempSync(join(tmpdir(), "omb-p2-23-"));
  gates = join(home, "gates");
  forgeFolder = join(home, "work", "forge");
  const data = join(home, ".openmausbot");
  for (const dir of [data, gates, forgeFolder]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(forgeFolder, "hello.ts"), "export const greeting = \"hi\";\n");
  // The builder's turn: read and edit in its folder, then push, which its
  // engine's reviewer leaves for a person whatever the mode (`ask`).
  const script = join(home, "builder-script.json");
  writeFileSync(script, JSON.stringify({ [MARKER]: [
    { tool: "Read", input: { file_path: join(forgeFolder, "hello.ts") } },
    { tool: "Edit", input: { file_path: join(forgeFolder, "hello.ts"), old_string: "\"hi\"", new_string: "\"hello\"" } },
    { tool: "Bash", input: { command: "git push origin main" }, ask: true },
  ] }));
  // The gated Claude of delegate.e2e.test.ts, for the lead.
  const gated = join(home, "gated-claude.mjs");
  writeFileSync(gated, [
    "#!/usr/bin/env node",
    'import { readFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'import { PassThrough } from "node:stream";',
    'const at = process.argv.indexOf("--mcp-config");',
    "let thread = null;",
    "if (at >= 0) {",
    "  try {",
    '    const servers = JSON.parse(readFileSync(process.argv[at + 1], "utf8")).mcpServers ?? {};',
    "    for (const server of Object.values(servers)) thread ??= server?.env?.OMB_THREAD_ID ?? null;",
    "  } catch {}",
    "}",
    "const relay = new PassThrough();",
    "const real = process.stdin;",
    'Object.defineProperty(process, "stdin", { value: relay, configurable: true });',
    "let decided = false;",
    'let held = "";',
    'real.on("data", (chunk) => {',
    "  if (decided) { relay.write(chunk); return; }",
    "  held += chunk;",
    '  const nl = held.indexOf("\\n");',
    "  if (nl === -1) return;",
    '  const key = thread ?? "peer";',
    `  process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = join(${JSON.stringify(gates)}, key + ".gate");`,
    `  process.env.FAKE_CLAUDE_DUMP = join(${JSON.stringify(gates)}, key + ".json");`,
    "  decided = true;",
    "  relay.write(held);",
    '  held = "";',
    "});",
    'real.on("end", () => relay.end());',
    'process.env.FAKE_CLAUDE_MODE = "slow";',
    `await import(${JSON.stringify(pathToFileURL(FAKE_CLAUDE).href)});`,
  ].join("\n"), { mode: 0o700 });
  writeFileSync(join(data, "config.json"), JSON.stringify({
    threads: { maxConcurrentPerBot: 2 },
    features: { routingSpine: true, enforcementAutoCheck: false },
    instances: {
      gated: { driver: "claudeAgent", displayName: "Lead fixture", config: { cli: gated } },
      claude: { driver: "claudeAgent", displayName: "Builder fixture", environment: { FAKE_CLAUDE_NATIVE_PERMISSIONS: "1", FAKE_CLAUDE_ASK_SCRIPT: script }, config: { cli: FAKE_CLAUDE } },
      pi: { driver: "piAgent", displayName: "Unasked fixture", config: { cli: FAKE_PI } },
      opencode: { driver: "opencodeGo", displayName: "Unknown fixture", environment: { FAKE_ACP_MODELS: "fixture/alpha-free" }, config: { cli: FAKE_ACP } },
    },
  }));
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: ROOT,
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home, USERPROFILE: home, OMB_PORT: String(port), OMB_WEBHOOK_PORT: String(port + 1), OMB_LOOPBACK_TRUST: "owner", OMB_TEST_HARNESS: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${stderr}`);
    try {
      if ((await fetch(`${base}/api/health`)).status === 200) break;
    } catch {}
    if (Date.now() >= deadline) throw new Error(`server never became healthy: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const seeded = Date.now() + 30_000;
  while (new Set(((await pool()).entries ?? []).filter((entry) => entry.available).map((entry) => entry.instanceId)).size < 4) {
    if (Date.now() > seeded) throw new Error(`the pool never held all four engines: ${JSON.stringify(await pool())}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  // The owner admits the engines' models (model facts: price admits none).
  await placeEveryModel(base);
  // Hattera's permission check on each engine (the lead's is another
  // command, so another engine, checked on its own).
  expect(await runEnforcementChecks(base, ["gated", "claude", "pi", "opencode"])).toEqual({ gated: "pass", claude: "pass", pi: "fail", opencode: "error" });
  const facts = (await api("GET", "/api/routing/engines")).body.engines as { instanceId: string; perCallEnforcement: boolean | null }[];
  expect(Object.fromEntries(facts.map((engine) => [engine.instanceId, engine.perCallEnforcement])))
    .toMatchObject({ gated: true, claude: true, pi: false, opencode: null });
  // The lead's engine stands in hard and the others in normal,
  // so the builder's choice is between the builder engine and the two that
  // cannot enforce permissions per call.
  const entries = (await pool()).entries;
  const placed = await api("PATCH", "/api/routing/pool", { entries: entries.map((entry) => ({
    instanceId: entry.instanceId, model: entry.model, variant: entry.variant, level: entry.instanceId === "gated" ? "hard" : "normal",
  })) });
  expect(placed.status, JSON.stringify(placed.body)).toBe(200);
}, 120_000);

afterAll(async () => {
  if (child) await waitForExit(child, { signal: "SIGTERM" });
  if (home) await removeTempDir(home);
});

posixOnly("writer code roles only go to engines with per-call enforcement (P2-23)", () => {
  it("route_preview applies the run's approval mode: a Chief on Auto-accept edits leaves out engines without it", async () => {
    const entries = (await pool()).entries;
    const leadModel = entries.find((entry) => entry.instanceId === "gated")!.model;
    await allIdle();
    const lead = await createBot("Edits lead", "gated", leadModel, { chiefOfStaff: true, approvalMode: "edits" });
    await holdLead(lead, "Plan a review.");
    const preview = await proxyCall(lead.threadId, "route_preview", { candidates: true, role: "verifier" });
    expect(preview.isError, preview.text).toBe(false);
    // Neither the fake pi nor the fake OpenCode has an Auto-accept edits level.
    expect(preview.text).toMatch(new RegExp(`Excluded: .*${ids(entries, "pi").length + ids(entries, "opencode").length} approval-incompatible`));
    release(lead.threadId);
  }, 90_000);
  it("a Chief on Approve for me: the builder lands on the enforcing engine and works without a card; a hard stop reaches the owner; a verifier may use any engine", async () => {
    const entries = (await pool()).entries;
    const leadModel = entries.find((entry) => entry.instanceId === "gated")!.model;
    const builderModel = entries.find((entry) => entry.instanceId === "claude")!.model;
    const piModel = entries.find((entry) => entry.instanceId === "pi")!.model;
    await allIdle();
    const atlas = await createBot("Atlas", "gated", leadModel, { chiefOfStaff: true, approvalMode: "auto", acknowledgeLocalAuto: true });
    const forge = await createBot("Forge", "claude", builderModel, { cwd: forgeFolder });
    const verity = await createBot("Verity", "claude", builderModel);
    const bound = await api("PATCH", "/api/routing/roles", { roles: [{ roleId: "builder", bots: [forge.id] }, { roleId: "verifier", bots: [verity.id] }] });
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    expect((await botState(forge.id)).approvalMode ?? "ask").toBe("ask");

    await holdLead(atlas, "Build the greeting change, then have it verified.");
    // route_preview: the builder never sees the two engines, and is told why.
    const builderPreview = await proxyCall(atlas.threadId, "route_preview", { candidates: true, role: "builder" });
    expect(builderPreview.isError, builderPreview.text).toBe(false);
    const shut = [...ids(entries, "pi"), ...ids(entries, "opencode")];
    expect(builderPreview.text).toMatch(new RegExp(`Excluded: .*${shut.length} no-enforcement`));
    for (const id of shut) expect(builderPreview.text).not.toContain(id);
    const verifierPreview = await proxyCall(atlas.threadId, "route_preview", { candidates: true, role: "verifier" });
    for (const id of ids(entries, "pi")) expect(verifierPreview.text).toContain(id);
    expect(verifierPreview.text).not.toContain("no-enforcement");

    // delegate by role: routed to the enforcing engine, at the Chief's level.
    const built = await proxyCall(atlas.threadId, "delegate", { role: "builder", title: "Greeting", brief: brief(`${MARKER} in hello.ts.`) });
    expect(built.isError, built.text).toBe(false);
    const run = idsIn(built.text);
    const decision = decisionOf(run.runId);
    expect(decision.chosen).toBe("claude");
    expect(decision.constraints.approvalMode).toBe("auto");
    expect([...new Set(decision.excluded.filter((excluded) => excluded.code === "no-enforcement").map((excluded) => excluded.key.instanceId))].sort())
      .toEqual(["opencode", "pi"]);
    // The lead cannot pick a non-enforcing engine for a writer either.
    const forced = await proxyCall(atlas.threadId, "delegate", { role: "builder", title: "Forced", brief: brief("Rename it."),
      selection: { instance_id: "pi", model: piModel }, reason: "cheaper" });
    expect(forced).toMatchObject({ isError: true, text: expect.stringContaining("(no-enforcement)") });
    // A reader may: the verifier, named by bot, goes to the engine the lead picks.
    const verify = await proxyCall(atlas.threadId, "delegate", { bot_id: verity.id, role: "verifier", title: "Check", brief: brief("Read hello.ts and confirm it."),
      selection: { instance_id: "pi", model: piModel }, reason: "a cheap read" });
    expect(verify.isError, verify.text).toBe(false);
    const checked = decisionOf(idsIn(verify.text).runId);
    expect(checked).toMatchObject({ chosen: "pi", constraints: { approvalMode: "auto" } });
    release(atlas.threadId);

    // Forge's run: Approve for me, delegated by the Chief, on the builder engine.
    await expect.poll(async () => (await taskOf(forge.id, run.threadId))?.approvalMode, { timeout: 20_000 }).toBe("auto");
    expect((await taskOf(forge.id, run.threadId))?.modelSelection).toMatchObject({ instanceId: "claude" });
    // The push is a hard stop: the owner gets the card, the lead does not review it.
    await expect.poll(async () => (await cards(run.threadId)).some((m) => !m.card.answered), { timeout: 40_000 }).toBe(true);
    const card = (await cards(run.threadId)).find((m) => !m.card.answered)!;
    expect(card.card.leadReview).toEqual({ outcome: "hard_stop", stop: "outbound" });
    // Reads and edits in the folder asked nothing: this is the only card.
    expect(await cards(run.threadId)).toHaveLength(1);
    const needsYou = ((await api("GET", "/api/needs-you")).body.items as any[]).filter((item) => item.where?.threadId === run.threadId);
    expect(needsYou).toHaveLength(1);
    expect((await api("POST", `/api/threads/${run.threadId}/respond`, { requestId: card.card.requestId, behavior: "deny" })).status).toBe(200);
    await expect.poll(async () => (await messages(run.threadId)).filter((m) => m.role === "bot" && m.kind === "text").map((m) => m.text as string).join("\n"), { timeout: 30_000 })
      .toContain("Read ran unasked in auto mode; Edit ran unasked in auto mode; Bash ask denied in auto mode");
  }, 120_000);

  it("Needs you tells the owner which engines a permission check keeps out, and drops one the owner vouches for", async () => {
    const setup = async () => ((await api("GET", "/api/needs-you")).body.items as any[]).filter((item) => item.kind === "permission_check");
    const items = await setup();
    expect(items.map((item) => [item.subject.instanceId, item.subject.check, item.botId, item.where, item.link]).sort()).toEqual([
      ["opencode", "error", undefined, null, "/?settings=routing#routing-enforcement-opencode"],
      ["pi", "fail", undefined, null, "/?settings=routing#routing-enforcement-pi"],
    ]);
    const pi = items.find((item) => item.subject.instanceId === "pi")!;
    // The owner vouches for pi: its item leaves; taking that back brings the same one back.
    expect((await api("PUT", "/api/routing/enforcement/pi/override", { enforces: true })).status).toBe(200);
    expect((await setup()).map((item) => item.subject.instanceId)).toEqual(["opencode"]);
    expect((await api("PUT", "/api/routing/enforcement/pi/override", { enforces: null })).status).toBe(200);
    expect((await setup()).map((item) => item.id)).toContain(pi.id);
  });

});
