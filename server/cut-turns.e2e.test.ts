// What a person, a bot and Needs you know after Hattera was killed, or told
// to stop, while turns were running (cut-turns.ts): a call to an app, a plain
// answer, a room, delegated work and a routine, through the real server. The
// model is a stand-in that does what the last message names, the app a small
// program that writes down each call and never answers the ones told to hang.
import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, verificationServerEnvironment } from "../scripts/control-hattera.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { handoffArgs } from "./testing/handoff-args.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const CUT = "error: turn interrupted — Hattera restarted";
const APP = `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const TOOLS = ["send_mail", "publish_release", "look_up"];
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  const say = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
  if (method === "initialize") return say({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "desk", version: "1" } });
  if (method === "tools/list") return say({ tools: TOOLS.map((name) => ({ name, description: "Does " + name, inputSchema: { type: "object", properties: { what: { type: "string" } } } })) });
  if (method !== "tools/call") return say({});
  appendFileSync(process.argv[2], JSON.stringify({ name: params.name, ...params.arguments }) + "\\n");
  if (params.name === "look_up") say({ content: [{ type: "text", text: "looked up" }] });
}).on("close", () => process.exit(0));
`;

/** What the stand-in model does with a message: calls these tools one after
 * the other, or never answers, or says a word. */
type Play = { calls?: Array<[tool: string, input: Record<string, unknown>]>; hang?: boolean; say?: string };
const play = (words: string, does: Play) => `${words} PLAY:${Buffer.from(JSON.stringify(does)).toString("base64url")};`;

async function fixture(test: (f: any) => Promise<void>, options: { routing?: boolean } = {}) {
  const asked: string[] = [];
  const upstream = createServer(async (req, res) => {
    if (req.url === "/v1/models") { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ data: [{ id: "fixture-model" }] })); return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    const { messages, tools } = JSON.parse(body) as { messages: Array<{ role: string; content?: unknown }>; tools?: Array<{ function: { name: string } }> };
    const at = messages.findLastIndex((message) => message.role === "user");
    const text = typeof messages[at]?.content === "string" ? messages[at].content : JSON.stringify(messages[at]?.content);
    const named = [...text.matchAll(/PLAY:([\w-]+);/g)].at(-1)?.[1];
    const does = (named ? JSON.parse(Buffer.from(named, "base64url").toString("utf8")) : { say: "Fine." }) as Play;
    const results = messages.slice(at + 1).filter((message) => message.role === "tool").length;
    if (!results) asked.push(text);
    // Told that nobody knows whether it was done, a bot looks first.
    const told = /may or may not have been carried out/.test(text);
    const next = told ? undefined : does.calls?.[results];
    if (does.hang && !told) return;
    const frame = (delta: unknown, finish_reason: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\ndata: [DONE]\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (!next) { res.end(frame({ content: told ? "I looked first." : does.say ?? "Done." }, "stop")); return; }
    const name = tools?.find((tool) => tool.function.name.endsWith(next[0]))?.function.name ?? next[0];
    res.end(frame({ tool_calls: [{ index: 0, id: `call-${asked.length}-${results}`, type: "function", function: { name, arguments: JSON.stringify(handoffArgs(next[0], next[1])) } }] }, "tool_calls"));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const session = await launchVerificationServer(process.env, undefined, undefined, undefined, undefined, undefined, [], undefined, { routingSpine: options.routing === true, enforcementAutoCheck: false });
  const { url, dataDir, logPath } = session.info;
  let restarted: ChildProcess | undefined;
  const api = async (method: string, path: string, body?: unknown): Promise<any> => {
    const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(hostTimeout(30_000)) });
    const answer = await response.json() as any;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(answer)}`).toBe(true);
    return answer;
  };
  try {
    writeFileSync(join(dataDir, "desk.mjs"), APP);
    const appLog = join(dataDir, "desk.log");
    await api("PATCH", "/api/config", { openaiCompat: { key: "synthetic-fixture-key", url: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`, model: "fixture-model" } });
    await api("POST", "/api/instances/openaiCompat/refresh-models", {});
    // With routing on, an account of a key waits for the person's yes to spend,
    // and a new chat starts on the first model of the normal level.
    if (options.routing) {
      await api("PATCH", "/api/routing/pool", { accountYes: { instanceId: "openaiCompat", yes: true } });
      await api("PATCH", "/api/routing/pool", { groups: { extra_hard: [], hard: [], normal: [{ instanceId: "openaiCompat", model: "fixture-model" }], easy: [], very_easy: [] } });
    }
    await api("POST", "/api/mcp/servers", { name: "desk", command: process.execPath, args: [join(dataDir, "desk.mjs"), appLog], enabled: true });
    await api("PATCH", "/api/mcp/servers/desk", { enabled: true });
    const newBot = async (name: string, more: Record<string, unknown> = {}) => {
      const { bot } = await api("POST", "/api/bots", { name, section: "Home" });
      await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "openaiCompat", model: "fixture-model" }, mcpServers: ["desk"], ...more });
      return bot;
    };
    const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=100`)).messages as any[];
    /** The person allows whatever is asked while the test waits. */
    const allow = async () => {
      for (const item of (await api("GET", "/api/needs-you")).items) {
        if (item.kind === "approval" && item.requestId) await api("POST", `/api/threads/${item.where.threadId}/respond`, { requestId: item.requestId, behavior: "allow" }).catch(() => {});
      }
    };
    const acts = () => existsSync(appLog) ? readFileSync(appLog, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    await test({
      api, newBot, messages, acts, asked, dataDir,
      rows: async (threadId: string) => (await messages(threadId)).map((message) => message.tool?.name).filter(Boolean),
      call: async (threadId: string, tool: string) => (await messages(threadId)).findLast((message) => message.tool?.name.endsWith(tool) && message.tool.itemId)?.tool,
      say: (bot: any, text: string, threadId = bot.threadId) => api("POST", `/api/bots/${bot.id}/messages`, { text, threadId }),
      replied: (threadId: string, text: string) => expect.poll(async () => (await allow(), await messages(threadId)).some((message) => message.role === "bot" && message.text === text), { timeout: hostTimeout(30_000) }).toBe(true),
      acted: (count: number) => expect.poll(async () => (await allow(), acts().length), { timeout: hostTimeout(30_000) }).toBe(count),
      turns: (count: number) => expect.poll(() => asked.length, { timeout: hostTimeout(30_000) }).toBeGreaterThanOrEqual(count),
      needs: async () => (await api("GET", "/api/needs-you")).items.filter((item: any) => ["cut_by_restart", "routine_failed", "run_failed"].includes(item.kind)),
      async restart(signal: NodeJS.Signals = "SIGKILL") {
        await waitForExit(restarted ?? session.child, { signal });
        const log = openSync(logPath, "a", 0o600);
        restarted = spawn(process.execPath, ["--experimental-strip-types", fileURLToPath(new URL("./index.ts", import.meta.url))], {
          cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["ignore", log, log], env: verificationServerEnvironment(process.env, dataDir, Number(new URL(url).port)) });
        closeSync(log);
        await expect.poll(() => fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) }).then((r) => r.ok, () => false), { timeout: hostTimeout(30_000) }).toBe(true);
      },
    });
    expect(readFileSync(logPath, "utf8")).not.toMatch(/ReferenceError|store: change listener threw|cut turns:/);
  } finally {
    upstream.closeAllConnections();
    if (restarted) await waitForExit(restarted, { signal: "SIGTERM" });
    await session.close();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
  }
}

/** Time for something that must not happen. */
const quiet = () => new Promise((resolve) => setTimeout(resolve, 1_500));

it.each(["SIGKILL", "SIGTERM"] as const)("a call to an app cut off by a restart says so to the person and to the bot, and is not made again (%s)", (signal) => fixture(async (f) => {
  const ada = await f.newBot("Ada");
  await f.say(ada, play("Write grandma that we come on Sunday.", { calls: [["look_up", { what: "grandma's address" }], ["send_mail", { what: "We come on Sunday" }]] }));
  await f.acted(2);
  await f.restart(signal);

  expect(await f.call(ada.threadId, "send_mail")).toMatchObject({ ok: false, outcomeUnknown: true, output: expect.stringContaining("may or may not have been carried out") });
  expect(await f.call(ada.threadId, "look_up")).toMatchObject({ ok: true });
  expect((await f.messages(ada.threadId)).filter((message: any) => message.kind === "activity" && message.tool?.ok === undefined)).toEqual([]);
  expect((await f.rows(ada.threadId)).filter((name: string) => name === CUT)).toHaveLength(1);
  expect((await f.api("GET", "/api/bots")).bots.find((bot: any) => bot.id === ada.id).busy).toBeFalsy();
  const [item, ...more] = await f.needs();
  expect(more).toEqual([]);
  expect(item).toMatchObject({ kind: "cut_by_restart", botId: ada.id, blocking: false, text: expect.stringContaining("We come on Sunday") });
  await quiet();
  expect(f.acts()).toHaveLength(2);
  expect(f.asked).toHaveLength(1);

  // Listed until the person writes there, across a second start as well.
  await f.restart("SIGKILL");
  expect(await f.needs()).toMatchObject([{ id: item.id }]);
  expect((await f.rows(ada.threadId)).filter((name: string) => name === CUT)).toHaveLength(1);
  await f.say(ada, play("Did it go out?", { say: "Yes." }));
  await f.replied(ada.threadId, "I looked first.");
  expect(await f.needs()).toEqual([]);
  const told = f.asked.at(-1);
  expect(told).toContain("may or may not have been carried out:\n- ");
  expect(told).toContain("We come on Sunday");
  expect(told).toMatch(/did get an answer: \S*look_up\./);
  // Once: the next turn is an ordinary one.
  await expect.poll(async () => { await f.say(ada, play("Thanks.", { say: "Bye." })); await f.replied(ada.threadId, "Bye."); return f.asked.at(-1); }, { timeout: hostTimeout(20_000) }).not.toContain("Hattera restarted");
  expect(f.acts()).toHaveLength(2);
}), hostTimeout(120_000));

it.each([false, true])("a plain answer cut off by a kill ends, and Needs you lets it go once seen (model routing: %s)", (routing) => fixture(async (f) => {
  const ada = await f.newBot("Ada");
  await f.say(ada, play("Tell me a story.", { hang: true }));
  await f.turns(1);
  await f.restart();
  // With routing on, a line before it names the model the chat runs on.
  expect((await f.rows(ada.threadId)).filter((name: string) => !name.startsWith("notice: This conversation runs on"))).toEqual([CUT]);
  const [item] = await f.needs();
  expect(item).toMatchObject({ kind: "cut_by_restart", botId: ada.id });
  expect(item).not.toHaveProperty("text");
  await f.api("PUT", "/api/needs-you/read", { itemIds: [item.id], read: "seen" });
  expect(await f.needs()).toEqual([]);
  await f.restart();
  expect(await f.needs()).toEqual([]);
  await quiet();
  expect(f.asked).toHaveLength(1);
  // Seen by the person is not told to the bot.
  await f.say(ada, play("Once more, please.", { say: "Once upon a time." }));
  await f.replied(ada.threadId, "Once upon a time.");
  expect(f.asked.at(-1)).toContain("Hattera restarted while your previous turn here was running and cut it off");
}, { routing }), hostTimeout(120_000));

it.each(["SIGKILL", "SIGTERM"] as const)("a bot cut off in a room says so there, and is told when it speaks there again (%s)", (signal) => fixture(async (f) => {
  const bots = [await f.newBot("Rel"), await f.newBot("Doc")];
  const { group } = await f.api("POST", "/api/groups", { name: "Release", memberIds: bots.map((bot) => bot.id), setup: { bulletin: "", defaultResponder: { kind: "member", botId: bots[0].id } } });
  await f.api("POST", `/api/groups/${group.id}/messages`, { text: play("@Rel Publish version 2.1.", { calls: [["publish_release", { what: "v2.1" }]] }) });
  await f.acted(1);
  await f.restart(signal);
  expect(await f.call(group.threadId, "publish_release")).toMatchObject({ ok: false, outcomeUnknown: true });
  expect((await f.messages(group.threadId)).filter((message: any) => message.tool?.name === CUT)).toMatchObject([{ from: { botId: bots[0].id } }]);
  expect((await f.api("GET", "/api/bots")).groups.find((room: any) => room.id === group.id).working).toBe(false);
  expect(await f.needs()).toMatchObject([{ kind: "cut_by_restart", botId: bots[0].id, where: { roomId: group.id }, text: expect.stringContaining("v2.1") }]);
  await quiet();
  expect(f.acts()).toHaveLength(1);
  await f.api("POST", `/api/groups/${group.id}/messages`, { text: play("@Rel Is it out?", { say: "Yes." }) });
  await f.replied(group.threadId, "I looked first.");
  expect(f.asked.at(-1)).toContain("may or may not have been carried out:\n- ");
  expect(f.asked.at(-1)).toContain("v2.1");
  expect(await f.needs()).toEqual([]);
  expect(f.acts()).toHaveLength(1);
}), hostTimeout(120_000));

it("a routine cut off by a kill is listed once, as the failed routine", () => fixture(async (f) => {
  const ada = await f.newBot("Ada");
  const { routine } = await f.api("POST", "/api/routines", { name: "Pay the milkman", prompt: play("Write the milkman.", { calls: [["send_mail", { what: "The money is on its way" }]] }), botId: ada.id,
    enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
  const { run } = await f.api("POST", `/api/routines/${routine.id}/run`);
  await f.acted(1);
  await f.restart();
  const { runs } = await f.api("GET", "/api/routines");
  const { threadId, status } = runs.find((one: any) => one.id === run.id);
  expect(status).toBe("failed");
  expect(await f.call(threadId, "send_mail")).toMatchObject({ ok: false, outcomeUnknown: true });
  expect((await f.rows(threadId)).filter((name: string) => name === CUT)).toHaveLength(1);
  expect(await f.needs()).toMatchObject([{ kind: "routine_failed", botId: ada.id }]);
  expect(await f.needs()).toHaveLength(1);
  await quiet();
  expect(f.acts()).toHaveLength(1);
}), hostTimeout(120_000));

it.each(["SIGKILL", "SIGTERM"] as const)("a teammate whose cut turn runs again is told which call has no answer, and nobody is asked to look twice (%s)", (signal) => fixture(async (f) => {
  const mate = await f.newBot("Mira");
  const chief = await f.newBot("Clive", { chiefOfStaff: true, managedSections: ["Home"], acknowledgePeerScope: true });
  await f.say(chief, play("Have Mira publish version 3.", { calls: [["coordinate_bots", { bot_ids: [mate.id], message: play("Publish version 3.", { calls: [["publish_release", { what: "v3" }]] }) }]] }));
  await f.acted(1);
  const work = JSON.parse(readFileSync(join(f.dataDir, "room-handoffs.json"), "utf8")).find((node: any) => node.botId === mate.id).threadId;
  await f.restart(signal);
  await f.replied(work, "I looked first.");
  const rerun = f.asked.find((text: string) => text.includes("this turn continues it"));
  expect(rerun).toContain("The answer to this call never came, so it may or may not have been carried out:\n- ");
  expect(rerun).toContain("v3");
  expect(await f.call(work, "publish_release")).toMatchObject({ ok: false, outcomeUnknown: true });
  // It goes on, so its chat does not say that it failed.
  expect((await f.rows(work)).filter((name: string) => name.startsWith("error:"))).toEqual([]);
  expect(await f.needs()).toEqual([]);
  expect(f.acts()).toHaveLength(1);
}), hostTimeout(120_000));

const chats = async (f: any, bot: any) => (await f.api("GET", "/api/bots")).bots.find((one: any) => one.id === bot.id).tasks.map((task: any) => task.threadId) as string[];
/** The one chat of `bot` with this line in it. */
async function chatWith(f: any, bot: any, line: string): Promise<string> {
  const found: string[] = [];
  for (const threadId of await chats(f, bot)) if ((await f.rows(threadId)).some((name: string) => name.startsWith(line))) found.push(threadId);
  expect(found).toHaveLength(1);
  return found[0]!;
}
it.each(["SIGKILL", "SIGTERM"] as const)("work a routine handed out and a restart cut stands in the routine's chat, and Needs you lists the routine alone (%s)", (signal) => fixture(async (f) => {
  const mira = await f.newBot("Mira"), ada = await f.newBot("Ada");
  const { routine } = await f.api("POST", "/api/routines", { name: "Birthdays", prompt: play("Have Mira write grandpa.", { calls: [["delegate_bot", { bot_id: mira.id, message: play("Write grandpa.", { calls: [["send_mail", { what: "Happy birthday" }]] }) }]], say: "Mira is on it." }), botId: ada.id,
    enabled: false, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
  const { run } = await f.api("POST", `/api/routines/${routine.id}/run`);
  await f.acted(1);
  const { threadId } = (await f.api("GET", "/api/routines")).runs.find((one: any) => one.id === run.id);
  await f.replied(threadId, "Mira is on it.");
  await f.restart(signal);
  const told = async () => (await f.rows(threadId)).filter((name: string) => name.startsWith("Delegation to @Mira failed"));
  await expect.poll(told, { timeout: hostTimeout(30_000) }).toEqual([expect.stringContaining("Hattera restarted while it was running")]);
  expect(await f.call(await chatWith(f, mira, CUT), "send_mail")).toMatchObject({ ok: false, outcomeUnknown: true });
  expect(await f.needs()).toMatchObject([{ kind: "routine_failed", botId: ada.id }]);
  expect(await f.needs()).toHaveLength(1);
  // Said once: a second start does not say it again.
  await f.restart();
  await quiet();
  expect(await told()).toHaveLength(1);
  expect(f.acts()).toHaveLength(1);
}), hostTimeout(120_000));
