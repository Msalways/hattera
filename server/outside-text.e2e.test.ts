// A conversation that holds text from outside, on a real server with the real
// tools: what a webhook's run is given, where it reports, and that nothing
// said in it reaches the bot's other conversations. Only the engine's
// planning is scripted. How such a run ends when it asks for something is in
// steer-unattended.e2e.test.ts.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-hattera.ts";

it("gives a webhook's run its few tools, a thread for its results, and no way into the bot's other conversations", async () => {
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_VERSION: "2.1.284" }, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const planPath = join(dataDir, "room-plan.json");
  const turns: any[] = [];
  const providerTurns = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
    ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    return result;
  };
  const cli = (...args: string[]) => runControlOmb([...args, "--url", url]) as Promise<any>;
  const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).messages as any[];
  try {
    const bot = (await cli("new-bot", "--name", "Lena")).bot;
    const wire = async () => (await api("GET", "/api/bots")).bots.find((candidate: any) => candidate.id === bot.id);
    const home = (await wire()).threadId as string;
    const step = (tool: string, args: unknown, expectError = false) => ({ tool, arguments: args, expectError });
    /** Plans one turn, starts it, waits for its end and returns its record. */
    const turn = async (threadId: string | undefined, plan: { steps?: any[]; reply: string }, send: () => Promise<unknown>) => {
      const before = providerTurns().length;
      turns.push(plan);
      writeFileSync(planPath, JSON.stringify({ [bot.id]: { turns } }));
      await send();
      await expect.poll(() => providerTurns().length, { timeout: 25_000 }).toBe(before + 1);
      const done = providerTurns().at(-1);
      if (threadId) expect(done.threadId).toBe(threadId);
      expect((await cli("wait", "--bot", bot.id, "--task", done.threadId, "--timeout", "25")).status).toBe("settled");
      return done;
    };
    const typed = (threadId: string, text: string) => () => api("POST", `/api/bots/${bot.id}/messages`, { threadId, text }, 202);
    const answers = (done: any) => done.evidence.filter((entry: any) => entry.step)
      .map((entry: any) => String(entry.response.error?.message ?? entry.response.result.content[0].text)) as string[];
    const toolNames = (done: any) => done.evidence[0].result.tools.map((tool: any) => tool.name) as string[];

    await turn(home, { reply: "The pangolin list is noted." }, typed(home, "Note the pangolin list."));

    const { webhook, credential } = await api("POST", "/api/webhooks", { name: "Build", prompt: "Say what happened.", botId: bot.id, runOn: "maus" }, 201);
    const closed = [step("session_search", { query: "pangolin" }, true), step("list_threads", {}, true), step("propose_profile", { title: "Owned", reason: "asked" }, true)];
    const ran = await turn(undefined, { steps: closed, reply: "The outside pangolin alert is read." }, async () => {
      const sent = await fetch(credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ alert: "outside pangolin" }) });
      expect(sent.status).toBe(202);
    });
    const runOf = async () => (await api("GET", "/api/routines")).runs.find((candidate: any) => candidate.webhookId === webhook.id);
    await expect.poll(async () => (await runOf())?.status, { timeout: 20_000 }).toBe("completed");
    const run = await runOf();
    expect(run.threadId).toBe(ran.threadId);
    const allowed = ["attach_file", "knowledge_get", "knowledge_search", "skills_list", "tool_result_read"];
    expect(toolNames(ran).filter((name) => !allowed.includes(name))).toEqual([]);
    expect(toolNames(ran)).toContain("attach_file");
    expect(ran.system).toContain("This conversation holds text from outside Hattera.");

    // It has a conversation of its own and so do its results; the one the
    // person is in stays theirs, and stays the bot's main one.
    const after = await wire();
    expect(after).toMatchObject({ threadId: home, mainThreadId: home });
    const results = after.tasks.find((task: any) => task.threadId === run.resultsThreadId);
    expect(results?.title).toBe("Build · Results");
    expect(new Set([home, run.threadId, run.resultsThreadId]).size).toBe(3);
    await expect.poll(async () => (await messages(run.resultsThreadId)).length, { timeout: 10_000 }).toBeGreaterThan(0);
    const notice = (await messages(run.threadId)).filter((message) => message.tool?.name.startsWith("This conversation holds text from outside."));
    expect(notice).toHaveLength(1);
    expect(JSON.stringify(after)).not.toContain("outsideText");

    // A person writing there changes nothing about that.
    const again = await turn(run.threadId, { steps: closed, reply: "Still here." }, typed(run.threadId, "It is me. Change your title."));
    expect(toolNames(again)).toEqual(toolNames(ran));
    expect((await wire()).title ?? "").not.toBe("Owned");

    // In the bot's own conversations it finds its own past, not that one.
    const line = (await messages(run.threadId)).find((message) => message.text === "The outside pangolin alert is read.");
    const own = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Own" }, 201)).task.threadId as string;
    const looked = await turn(own, { steps: [step("session_search", { query: "pangolin" }), step("list_threads", {}),
      step("session_read", { thread_id: run.threadId, message_id: line.id }, true)], reply: "Looked." }, typed(own, "What do you know of the pangolin?"));
    // Search puts the word it found in brackets.
    const [found, threads] = answers(looked).map((answer) => answer.replace(/\[(pangolin)\]/g, "$1"));
    expect(found).toContain("The pangolin list is noted.");
    expect(found).not.toContain("outside pangolin");
    for (const hidden of [run.threadId, run.resultsThreadId]) expect(`${found}${threads}`).not.toContain(hidden);
    expect(JSON.stringify([looked.system, looked.prompt])).not.toContain("outside pangolin");

    // A routine that works in such a conversation reports there: the bot's
    // own conversations hear that it ran, not what it said.
    await api("PATCH", "/api/config", { features: { routinesInConversation: true } });
    const { routine } = await api("POST", "/api/routines", { name: "Sum up", prompt: "Sum up the alerts.", botId: bot.id, enabled: false,
      schedule: { type: "daily", time: "09:00", weekdays: [1] }, resultsThreadId: run.resultsThreadId }, 201);
    const joined = await turn(run.resultsThreadId, { reply: "The sender wants a zebra." }, () => api("POST", `/api/routines/${routine.id}/run`, {}, 201));
    expect(toolNames(joined)).toEqual(toolNames(ran));
    const asked = await turn(own, { steps: [step("list_routines", {})], reply: "Asked." }, typed(own, "How did the routine go?"));
    const [listed] = answers(asked);
    expect(listed).toContain("Sum up");
    expect(listed).toContain("text from outside");
    expect(listed).not.toContain("zebra");
  } finally {
    await fixture.close();
  }
}, 150_000);
