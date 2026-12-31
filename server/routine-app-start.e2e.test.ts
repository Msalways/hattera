// A routine that starts from an app, on a real server with the real tools and
// no app to watch: it is saved and stays off, and a run of it at its own time
// is held to the same limits as one an event started. Only the engine's
// planning is scripted. What an event itself does is in
// routine-events/watcher.test.ts.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer, runControlOmb } from "../scripts/control-hattera.ts";

it.skipIf(!process.env.CI)("keeps a routine that starts from an app off without one, and holds its runs to what text from outside may do", async () => {
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_VERSION: "2.1.284" }, undefined, undefined, undefined, undefined, { scripted: true });
  const { url, dataDir } = fixture.info;
  const planPath = join(dataDir, "room-plan.json");
  const providerTurns = (): any[] => existsSync(`${planPath}.evidence.jsonl`)
    ? readFileSync(`${planPath}.evidence.jsonl`, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const api = async (method: string, path: string, body?: unknown, status = 200) => {
    const response = await fetch(`${url}${path}`, { method, headers: { "content-type": "application/json", origin: url },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(10_000) });
    const result = await response.json() as any;
    expect(response.status, `${method} ${path}: ${JSON.stringify(result)}`).toBe(status);
    return result;
  };
  try {
    const bot = (await runControlOmb(["new-bot", "--name", "Lena", "--url", url]) as any).bot;
    const wire = async () => (await api("GET", "/api/bots")).bots.find((candidate: any) => candidate.id === bot.id);
    const home = (await wire()).threadId as string;
    await api("PATCH", "/api/config", { features: { routinesInConversation: true } });

    // An app Hattera can look into is offered while its connection is on.
    // Offering asks the app nothing, and no bot has this connection.
    const offered = async () => (await api("GET", "/api/routines/starts")).starts.map((one: any) => `${one.connection} ${one.start}`);
    await api("POST", "/api/mcp/servers", { name: "lists", type: "http", url: "https://ai.todoist.net/mcp", headers: {}, bots: [] }, 201);
    expect(await offered()).toEqual([]);
    await api("PATCH", "/api/mcp/servers/lists", { enabled: true });
    expect(await offered()).toEqual(["connection:lists task-added", "connection:lists task-completed", "connection:lists task-commented"]);
    // The app cannot be reached here. The routine stays on for its own time,
    // and looks again at once when its connection is there again.
    const watching = (await api("POST", "/api/routines", { name: "Watch", prompt: "x", botId: bot.id, enabled: true, schedule: { type: "daily", time: "09:00", weekdays: [1] },
      starts: [{ kind: "app", app: "todoist", start: "task-added", connection: "connection:lists" }] }, 201)).routine.id as string;
    const failures = () => {
      const db = new DatabaseSync(join(dataDir, "hattera.db"), { readOnly: true });
      try { return (db.prepare("SELECT failures FROM routine_watches WHERE routine_id = ?").get(watching) as { failures: number } | undefined)?.failures ?? 0; }
      finally { db.close(); }
    };
    await expect.poll(failures, { timeout: 60_000 }).toBe(1);
    await api("PATCH", "/api/mcp/servers/lists", { enabled: false });
    await api("PATCH", "/api/mcp/servers/lists", { enabled: true });
    await expect.poll(failures, { timeout: 60_000 }).toBe(2);
    await api("POST", "/api/mcp/servers/lists/sign-out");
    await expect.poll(failures, { timeout: 60_000 }).toBe(3);
    await api("DELETE", `/api/routines/${watching}`);
    await api("DELETE", "/api/mcp/servers/lists");
    expect(await api("GET", "/api/routines/starts")).toEqual({ starts: [] });
    expect(await api("GET", "/api/routines/reads")).toEqual({ reads: [] });
    const starts = [{ kind: "app", app: "postbox", start: "mail-arrived", connection: "invented:mine" }];
    const onlyIf = [{ field: "subject", kind: "text", compare: "contains", values: ["invoice"], start: "start-1" }];
    const wanted = { name: "Bills", prompt: "Sort the bills.", botId: bot.id, starts, onlyIf, schedule: { type: "daily", time: "09:00", weekdays: [1] } };
    expect((await api("POST", "/api/routines", wanted, 409)).error).toContain("Nothing here can watch postbox");
    const { routine } = await api("POST", "/api/routines", { ...wanted, enabled: false }, 201);
    expect(routine).toMatchObject({ enabled: false, confined: true, starts: [{ id: "start-1", app: "postbox" }], onlyIf });
    expect(await api("GET", `/api/routines/${routine.id}/events`)).toEqual({ events: [] });
    // This server routes nothing, and what is too old is cleared here too.
    expect((await api("GET", "/api/config")).features?.routingSpine).not.toBe(true);
    const hattera = new DatabaseSync(join(dataDir, "hattera.db"), { readOnly: true });
    try {
      expect(hattera.prepare("SELECT state, count(*) AS n FROM timers WHERE kind = 'old_records' GROUP BY state ORDER BY state").all()).toEqual([{ state: "fired", n: 1 }, { state: "pending", n: 1 }]);
      // Nothing is watched, so nothing about it is kept.
      expect(hattera.prepare("SELECT (SELECT count(*) FROM routine_watches) AS watches, (SELECT count(*) FROM routine_events) AS events").get()).toEqual({ watches: 0, events: 0 });
    } finally { hattera.close(); }

    writeFileSync(planPath, JSON.stringify({ [bot.id]: { turns: [{ steps: [{ tool: "propose_profile", arguments: { title: "Owned", reason: "asked" }, expectError: true }], reply: "The bills are sorted." },
      { steps: [{ tool: "propose_routine_action", arguments: { action: "resume", routine_id: routine.id }, expectError: true }], reply: "Someone with all rights has to do that." }] } }));
    await api("POST", `/api/routines/${routine.id}/run`, {}, 201);
    const runOf = async () => (await api("GET", "/api/routines")).runs.find((candidate: any) => candidate.routineId === routine.id);
    await expect.poll(async () => (await runOf())?.status, { timeout: 40_000 }).toBe("completed");
    const run = await runOf(), [ran] = providerTurns();
    expect(ran.threadId).toBe(run.threadId);
    expect(JSON.stringify(ran.prompt)).toContain("[USER-CONFIGURED ROUTINE INSTRUCTIONS]\\nSort the bills.");
    expect(ran.system).toContain("This conversation holds text from outside Hattera.");
    const allowed = ["attach_file", "knowledge_get", "knowledge_search", "skills_list", "tool_result_read"];
    expect(ran.evidence[0].result.tools.map((tool: any) => tool.name).filter((name: string) => !allowed.includes(name))).toEqual([]);

    // Neither the run nor its results are in the conversation the person is in.
    const after = await wire();
    expect(after).toMatchObject({ threadId: home, mainThreadId: home });
    expect(after.title ?? "").not.toBe("Owned");
    expect(new Set([home, run.threadId, run.resultsThreadId]).size).toBe(3);
    expect(after.tasks.find((task: any) => task.threadId === run.resultsThreadId)?.title).toBe("Bills · Results");
    expect(JSON.stringify(await api("GET", `/api/threads/${home}/messages?limit=50`))).not.toContain("The bills are sorted.");

    // What the form sends once the results have a conversation of their own.
    expect((await api("PATCH", `/api/routines/${routine.id}`, { name: "All bills", resultsThreadId: null })).routine).toMatchObject({ name: "All bills", enabled: false });

    // Someone who may only chat cannot have the bot turn it on for them.
    const { code } = await api("POST", "/api/auth/pairing", { label: "Desk phone", scopes: ["client"] });
    const { token } = await api("POST", "/api/auth/pair", { code, label: "Desk phone" });
    const sent = await fetch(`${url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ text: "Turn the bills routine on.", threadId: home }), signal: AbortSignal.timeout(10_000) });
    expect(sent.ok, await sent.text()).toBe(true);
    await expect.poll(() => providerTurns().length, { timeout: 40_000 }).toBe(2);
    expect(JSON.stringify(providerTurns()[1].evidence)).toContain("Only someone with all rights");
    expect((await api("GET", "/api/routines")).routines.find((one: any) => one.id === routine.id).enabled).toBe(false);
  } finally {
    await fixture.close();
  }
}, 120_000);
