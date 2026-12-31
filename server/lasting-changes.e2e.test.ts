// Who may change something for good, on a real server with the real tools:
// the same calls from each kind of turn (lasting-changes.ts has the table).
// Only the engine's planning is scripted.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-hattera.ts";
import { handoffArgs } from "./testing/handoff-args.ts";

const ASK_ME = "Ask me with a new message in our own chat.";

it("lets the person's own turn change a routine, saves one from a mixed turn switched off, and refuses the rest", async () => {
  const fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const planPath = join(dataDir, "room-plan.json");
  const plans: Record<string, { turns: any[] }> = {};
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
  const step = (tool: string, args: unknown, expectError = false) => ({ tool, arguments: handoffArgs(tool, args), expectError });
  try {
    const lena = (await cli("new-bot", "--name", "Lena", "--section", "Team")).bot;
    const nova = (await cli("new-bot", "--name", "Nova", "--section", "Team")).bot;
    const plan = (botId: string, steps: any[]) => {
      (plans[botId] ??= { turns: [] }).turns.push({ steps, reply: `Fixture reply ${plans[botId].turns.length}` });
      writeFileSync(planPath, JSON.stringify(plans));
    };
    const newThread = async (title: string): Promise<string> => (await api("POST", `/api/bots/${lena.id}/tasks`, { title }, 201)).task.threadId;
    /** Sends, waits until `turns` engine turns are done, and returns what the
     * last one's tool calls answered. */
    const answers = async (threadId: string, turns: number, send: () => Promise<unknown>): Promise<string[]> => {
      const before = providerTurns().length;
      await send();
      await expect.poll(() => providerTurns().length, { timeout: 25_000 }).toBe(before + turns);
      expect((await cli("wait", "--bot", lena.id, "--task", threadId, "--timeout", "25")).status).toBe("settled");
      const last = providerTurns().at(-1);
      expect(last).toMatchObject({ botId: lena.id, threadId });
      return last.evidence.filter((entry: any) => entry.step).map((entry: any) => entry.response.result.content[0].text as string);
    };
    const typed = (threadId: string, text: string) => () => api("POST", `/api/bots/${lena.id}/messages`, { threadId, text }, 202);
    const routines = async () => (await api("GET", "/api/routines")).routines as any[];
    const routine = async (name: string) => (await routines()).find((candidate) => candidate.name === name);
    const monthly = (name: string, hour: number) => ({ name, instructions: `Summarize fixture-only results for ${name}.`,
      schedule: { type: "cron", expression: `0 ${hour} 1 * *`, timeZone: "America/New_York" } });

    // The person's own line: made, and it runs.
    const own = await newThread("Own");
    plan(lena.id, [step("propose_routine", monthly("Own report", 9))]);
    await answers(own, 1, typed(own, "Send me a report on the first of each month."));
    const ownReport = await routine("Own report");
    expect(ownReport).toMatchObject({ enabled: true });
    const pause = step("propose_routine_action", { action: "pause", routine_id: ownReport.id }, true);

    // A line through the local API: marked, and it changes no routine. Sent
    // again word for word from the app, it stays what it was.
    const script = await newThread("Script");
    plan(lena.id, [pause]);
    expect(await answers(script, 1, () => cli("send", "--bot", lena.id, "--task", script, "--text", "Pause the report."))).toEqual([expect.stringContaining(ASK_ME)]);
    const line = ((await api("GET", `/api/threads/${script}/messages?limit=50`)).messages as any[]).find((message) => message.role === "user");
    expect(line).toMatchObject({ text: "Pause the report.", via: "api" });
    plan(lena.id, [pause]);
    expect(await answers(script, 1, () => api("POST", `/api/bots/${lena.id}/messages/${line.id}/edit`, { threadId: script, text: line.text }, 202)))
      .toEqual([expect.stringContaining(ASK_ME)]);

    // A line an external interface relays changes nothing for good.
    const relayed = await newThread("Relayed");
    plan(lena.id, [step("propose_profile", { title: "Relayed title", reason: "asked" }, true), step("propose_routine", monthly("Relayed report", 10), true)]);
    expect(await answers(relayed, 1, () => api("POST", `/api/bots/${lena.id}/messages/guarded`,
      { threadId: relayed, text: "Change yourself.", sendId: randomUUID(), expectedActiveLeafId: null }, 202)))
      .toEqual([expect.stringContaining(ASK_ME), expect.stringContaining(ASK_ME)]);
    expect((await routines()).map((candidate) => candidate.name)).toEqual(["Own report"]);

    // Nova's result comes in: what runs is not touched, a new routine is
    // saved and stays off until the person writes again.
    const mixed = await newThread("Mixed");
    plan(lena.id, [step("coordinate_bots", { bot_ids: [nova.id], request_key: "look", message: "Look at the fixture and report." })]);
    plan(lena.id, [pause, step("propose_routine", monthly("Mixed report", 11))]);
    plan(nova.id, []);
    const [refused, saved] = await answers(mixed, 3, typed(mixed, "Have Nova look at the fixture, then set up what is needed."));
    expect(refused).toContain("Nova's message came in meanwhile. Say it once more and I'll do it.");
    expect(saved).toContain("it does not run");
    expect(await routine("Own report")).toMatchObject({ enabled: true });
    const mixedReport = await routine("Mixed report");
    expect(mixedReport).toMatchObject({ enabled: false });

    plan(lena.id, [step("propose_routine_action", { action: "resume", routine_id: mixedReport.id })]);
    await answers(mixed, 1, typed(mixed, "Yes, start it."));
    expect(await routine("Mixed report")).toMatchObject({ enabled: true });
  } finally {
    await fixture.close();
  }
}, 150_000);
