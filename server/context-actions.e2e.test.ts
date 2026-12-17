// SV-07 acceptance on a real isolated server and the fake Claude engine: the
// meter rises across turns; Compact records the share before and after;
// "What is in it" adds up to the meter within a stated margin; Fresh thread
// opens a new thread that starts from a summary and links back. No real
// model calls, user profiles or live application data are used.
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-hattera.ts";

/** How far the byte estimate may be from the fake engine's reading. Both
 * count the same system prompt and messages; the fake also reads the notes
 * Hattera puts in front of a message, which the estimate does not see. */
const MARGIN_PERCENT = 35;

it("measures, compacts, explains and continues a conversation", async () => {
  const fixture = await launchVerificationServer();
  const { url, logPath } = fixture.info;
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(url + path, { method, headers: { origin: url, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000) });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    return result;
  };
  const task = async (botId: string, threadId: string) => (await api("GET", "/api/bots?messages=0")).bots
    .find((bot: any) => bot.id === botId).tasks.find((entry: any) => entry.threadId === threadId);
  const idle = (botId: string, threadId: string) => expect.poll(async () => (await task(botId, threadId))?.busy, { timeout: 20_000 }).toBe(false);
  const messages = async (threadId: string): Promise<any[]> => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages;
  try {
    const bot = (await api("POST", "/api/bots", { name: "Context fixture", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } }, 201)).bot;
    const thread = bot.threadId;
    const send = async (text: string, turns: number) => {
      await api("POST", `/api/bots/${bot.id}/messages`, { threadId: thread, text }, 202);
      await expect.poll(async () => (await task(bot.id, thread))?.usage?.turns ?? 0, { timeout: 20_000 }).toBeGreaterThanOrEqual(turns);
      await idle(bot.id, thread);
    };

    // The meter rises across turns.
    await send("First: plan the cart total fix and list the files involved.", 1);
    const first = (await task(bot.id, thread)).usage.context;
    await send("Second: now explain how the CSV export should round totals, step by step.", 2);
    const second = (await task(bot.id, thread)).usage.context;
    expect(first.tokens).toBeGreaterThan(0);
    expect(second.tokens).toBeGreaterThan(first.tokens);
    expect(second.window).toBeGreaterThan(0);

    // What is in it: the parts add up to the meter within the margin.
    const breakdown = await api("GET", `/api/threads/${thread}/context`);
    expect(breakdown.measured).toEqual(second);
    expect(breakdown.promptKnown).toBe(true);
    expect(breakdown.parts.map((part: any) => part.part)).toEqual(["instructions", "memory", "files", "transcript", "tools"]);
    expect(breakdown.parts.reduce((sum: number, part: any) => sum + part.tokens, 0)).toBe(breakdown.estimatedTokens);
    expect(breakdown.differsByPercent).toBeLessThanOrEqual(MARGIN_PERCENT);

    // Compact records the share of the window before and after.
    await api("POST", `/api/bots/${bot.id}/compact`, { threadId: thread }, 202);
    await expect.poll(async () => (await messages(thread)).some((message) => message.kind === "compaction"), { timeout: 30_000 }).toBe(true);
    await idle(bot.id, thread);
    const record = (await messages(thread)).find((message) => message.kind === "compaction").compaction;
    expect(record.tokensBefore).toBe(second.tokens);
    expect(record.window).toBe(second.window);
    expect(record.tokensAfter).toBeGreaterThan(0);

    // Fresh thread: a new thread that starts from a summary and links back.
    const fresh = await api("POST", `/api/threads/${thread}/fresh`, {}, 201);
    expect(fresh.botId).toBe(bot.id);
    expect(fresh.threadId).not.toBe(thread);
    const seed = (await messages(fresh.threadId))[0];
    expect(seed.carriedFrom).toMatchObject({ botId: bot.id, threadId: thread });
    expect(seed.text.length).toBeGreaterThan(0);
    const forward = (await messages(thread)).find((message) => message.threadRef?.threadId === fresh.threadId);
    expect(forward?.threadRef).toMatchObject({ botId: bot.id, threadId: fresh.threadId });
    // A conversation that does not exist is not found.
    await api("POST", "/api/threads/no-such-thread/fresh", {}, 404);
    console.info(`Context actions real-server verification passed; isolated log: ${logPath}`);
  } finally {
    await fixture.close();
  }
}, 120_000);
