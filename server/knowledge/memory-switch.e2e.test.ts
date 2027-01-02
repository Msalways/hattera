// A bot's Memory switch (memoryEnabled) and Hattera's knowledge, end to end
// on the scripted fake engine: with the routing spine, knowledge and the
// owner's switch (features.knowledgeMemory) on, a bot whose Memory is off
// works as such a bot does without the store. Its chats, room turns and
// delegated runs carry no memory index, knowledge tools or retrieved facts;
// a delegated run keeps the owner's standing rules. A bot with Memory on,
// beside it, shows that each of them is there to be left out.
//
// Facts are synthetic and written through the store before the server
// starts. Same POSIX gating as the other fake-engine e2e tests.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { openHdb } from "../hdb/open.ts";
import { startSpineHarness, type SpineHarness } from "../testing/spine-harness.ts";
import { fixtureRepo, OWNER } from "../testing/workspace-fixture.ts";
import { createProjectStore } from "../workspaces/projects.ts";
import { OWNER_RULES_HEADER } from "./envelope.ts";
import { STANDING_RULE } from "./predicates.ts";
import { createKnowledgeStore } from "./store.ts";

const posixOnly = describe.skipIf(process.platform === "win32");
const INDEX = "Memory index (frozen for this session;";
const SECTION = "Knowledge for this run (frozen for the run;";
const RULE = "From now on, never force push to a shared branch.";
const FACT = "Harbor deploys run from the deploy pipeline on main only.";

posixOnly("a bot's Memory switch with Hattera's knowledge on", () => {
  let h: SpineHarness;
  let model = "";
  type Bot = { id: string; threadId: string; name: string };

  beforeAll(async () => {
    h = await startSpineHarness({
      prefix: "omb-knowledge-memory-switch-",
      instances: () => ({}),
      seededInstances: 1,
      gateByBot: true,
      features: { knowledge: true, knowledgeMemory: true },
      prepare: async (dir) => {
        const hdb = openHdb({ dataDir: dir, appVersion: "0.0.0-e2e" });
        try {
          const registered = await createProjectStore(hdb).register({
            name: "harbor", components: [{ componentId: "harbor", path: fixtureRepo({ setup: null }), gitDirName: ".pgit", defaultBranch: "main", commitIdentity: OWNER }],
          });
          const scope = `project:${registered.id}`;
          const store = createKnowledgeStore(hdb.db);
          const owner = store.addEntity({ kind: "principal", name: "owner", scope: "personal:owner" }, "system:e2e");
          const harbor = store.addEntity({ kind: "project", name: "Harbor", scope }, "system:e2e");
          const add = (subjectEntityId: number, predicate: string, literal: string, statement: string, scope: string) => store.addFact({
            subjectEntityId, predicate, object: { literal }, statement, scope, audience: ["owner"], status: "active", confidence: 0.95, trust: "owner",
          }, [], "owner");
          add(owner, "prefers", "short answers", "The owner prefers short answers.", "personal:owner");
          add(owner, STANDING_RULE, RULE, RULE, "work_prefs:owner");
          add(harbor, "note", "x", FACT, scope);
        } finally {
          hdb.close();
        }
      },
    });
    h.release("peer");
    model = (await h.pool()).entries.find((entry: { instanceId: string }) => entry.instanceId === "gated").model;
  }, 90_000);

  afterAll(async () => {
    await h?.stop();
  });

  const setMemory = async (bot: Bot, memoryEnabled: boolean) => {
    await expect.poll(async () => Boolean((await h.botState(bot.id))?.busy), { timeout: 30_000 }).toBe(false);
    const saved = await h.api("PATCH", `/api/bots/${bot.id}`, { memoryEnabled });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  };
  const createBot = async (name: string, memory: boolean): Promise<Bot> => {
    const bot = await h.createBot(name, "gated", model);
    if (!memory) await setMemory(bot, false);
    return bot;
  };
  const key = (threadId: string, bot: Bot) => `${threadId}.${bot.id}`;
  const prompts = (gate: string): string[] => {
    const file = join(h.gates, `${gate}.prompts.jsonl`);
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean) : [];
  };
  /** Send as the owner, hold the turn open, and read how it was launched. */
  const hold = async (bot: Bot, threadId: string, path: string) => {
    const gate = key(threadId, bot);
    for (const file of [`${gate}.gate`, `${gate}.json`]) rmSync(join(h.gates, file), { force: true });
    const sent = await h.api("POST", path, { text: "Hello there.", threadId }, { origin: "http://localhost" });
    expect(sent.status, JSON.stringify(sent.body)).toBeLessThan(300);
    await expect.poll(() => Boolean(h.dumpOf(gate)?.mcpConfig?.mcpServers?.agents?.env?.OMB_COMMS_TOKEN), { timeout: 30_000 }).toBe(true);
    const dump = h.dumpOf(gate) as { systemPrompt?: string; mcpConfig: any };
    return { gate, system: dump.systemPrompt ?? "", tools: dump.mcpConfig.mcpServers.agents.env.OMB_KNOWLEDGE_TOOLS as string | undefined };
  };
  const chat = (bot: Bot) => hold(bot, bot.threadId, `/api/bots/${bot.id}/messages`);
  const sessions = (bot: Bot) => h.query("SELECT id FROM knowledge_session WHERE bot_id = ?", bot.id).length;
  const CALLS: [string, Record<string, unknown>][] = [["knowledge_search", { query: "what does the owner prefer?" }], ["knowledge_get", { ref: "pinned" }], ["knowledge_note", { text: "The owner likes tea." }]];
  const expectNoTools = async (gate: string) => {
    for (const [name, args] of CALLS) await expect(h.proxyCall(gate, name, args), name).rejects.toThrow(`Unknown tool: ${name}`);
  };

  it("gives a chat the index and the tools only while the bot's Memory is on", async () => {
    const on = await createBot("Chat with memory", true);
    const withMemory = await chat(on);
    expect(withMemory.system).toContain(INDEX);
    expect(withMemory.tools).toBe("1");
    expect((await h.proxyCall(withMemory.gate, "knowledge_get", { ref: "pinned" })).isError).toBe(false);
    h.release(withMemory.gate);

    const off = await createBot("Chat without memory", false);
    const without = await chat(off);
    expect(without.system).not.toContain(INDEX);
    expect(without.system).not.toContain("short answers");
    expect(without.tools).toBeUndefined();
    await expectNoTools(without.gate);
    // its own conversations stay searchable, as for any bot with Memory off
    expect((await h.proxyCall(without.gate, "session_search", { query: "hello" })).isError).toBe(false);
    h.release(without.gate);
    expect(sessions(off)).toBe(0);

    const preview = await h.api("GET", `/api/bots/${off.id}/system-prompt`);
    expect((preview.body.sections as { id: string }[]).some((section) => section.id === "pinned-memory")).toBe(false);
  }, 120_000);

  it("follows the switch in a conversation that already has an index", async () => {
    const bot = await createBot("Switched chat", true);
    const before = await chat(bot);
    expect(before.system).toContain(INDEX);
    h.release(before.gate);

    await setMemory(bot, false);
    const without = await chat(bot);
    expect(without.system).not.toContain(INDEX);
    expect(without.tools).toBeUndefined();
    await expectNoTools(without.gate);
    h.release(without.gate);

    await setMemory(bot, true);
    const after = await chat(bot);
    expect(after.system).toContain(INDEX);
    expect(after.tools).toBe("1");
    h.release(after.gate);
  }, 120_000);

  it("gives a room member the index and the tools only while its Memory is on", async () => {
    for (const memory of [true, false]) {
      const bot = await createBot(memory ? "Member with memory" : "Member without memory", memory);
      const room = await h.api("POST", "/api/groups", { name: `Room of ${bot.name}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
      expect(room.status, JSON.stringify(room.body)).toBe(201);
      const turn = await hold(bot, room.body.group.threadId, `/api/groups/${room.body.group.id}/messages`);
      expect(turn.tools).toBe(memory ? "1" : undefined);
      expect(sessions(bot)).toBe(memory ? 1 : 0);
      if (memory) expect((await h.proxyCall(turn.gate, "knowledge_get", { ref: "pinned" })).isError).toBe(false);
      else {
        expect(turn.system).not.toContain(INDEX);
        await expectNoTools(turn.gate);
      }
      h.release(turn.gate);
    }
  }, 120_000);

  it("gives a delegated run the owner's rules either way, and retrieved facts only while the worker's Memory is on", async () => {
    const lead = await createBot("Lead", true);
    for (const memory of [true, false]) {
      const worker = await createBot(memory ? "Builder with memory" : "Builder without memory", memory);
      const held = await chat(lead);
      const call = await h.proxyCall(held.gate, "delegate", {
        bot_id: worker.id, role: "builder", project: "harbor", title: `Deploy fix ${memory ? "one" : "two"}`, reason: "the test's account",
        selection: { instance_id: "gated", model },
        brief: { goal: "Fix the Harbor deploy pipeline script.", scope_in: "deploy pipeline", files: [`scripts/${memory ? "one" : "two"}.ts`], done_check: "pnpm test passes" },
      });
      expect(call.isError, call.text).toBe(false);
      // the run starts once the lead's turn is over
      h.release(held.gate);
      const gate = key(/\[thread id: ([\w-]+)\]/.exec(call.text)?.[1] ?? "", worker);
      await expect.poll(() => prompts(gate).length, { timeout: 30_000 }).toBeGreaterThan(0);
      const first = prompts(gate)[0]!;
      expect(first).toContain(OWNER_RULES_HEADER);
      expect(first).toContain(`- ${RULE}`);
      expect(first.includes(SECTION)).toBe(memory);
      expect(first.includes(FACT)).toBe(memory);
      const dump = h.dumpOf(gate) as { systemPrompt?: string; mcpConfig: any };
      // no worker has the tools: a run gets only those for its checks and result
      expect(dump.mcpConfig.mcpServers.agents.env.OMB_KNOWLEDGE_TOOLS).toBeUndefined();
      expect(sessions(worker)).toBe(memory ? 1 : 0);
      if (!memory) expect(dump.systemPrompt ?? "").not.toContain(INDEX);
      h.release(gate);
      await expect.poll(async () => Boolean((await h.botState(lead.id))?.busy), { timeout: 30_000 }).toBe(false);
    }
  }, 180_000);
});
