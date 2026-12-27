// Which bots an MCP server reaches: exactly the ones whose list names it.
// Covers a first start on data an older version saved, going back to that
// version, and every way a bot is made or a server is added.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, customMcpServers } from "./config.ts";
import { Store, type BotRecord } from "./store.ts";
import type { TeamSetupRequest } from "../shared/team-setup.ts";

const selection = () => ({ instanceId: "claude", model: "fixture-model" });
const BOTS = join(DATA_DIR, "bots.json");
const CONFIG = join(DATA_DIR, "config.json");
const savedBots = (): BotRecord[] => JSON.parse(readFileSync(BOTS, "utf8"));
const start = () => new Store(selection);
const servers: Record<string, { enabled?: boolean; [key: string]: unknown }> = {
  notes: { command: "npx", args: ["-y", "notes-mcp"] },
  docs: { type: "http", url: "https://mcp.example.com/mcp" },
  paused: { command: "npx", enabled: false },
};
/** What each bot can use now, by name. */
const reach = (store: Store, config = servers) =>
  Object.fromEntries(store.bots.map((bot) => [bot.name, Object.keys(customMcpServers({ mcpServers: config }, bot.mcpServers))]));
/** The older version's rule: a bot without a list had every server that was on. */
const olderReach = (bots: BotRecord[], config = servers) =>
  Object.fromEntries(bots.map((bot) => [bot.name, Object.keys(config).filter((name) =>
    config[name]!.enabled !== false && (!bot.mcpServers || bot.mcpServers.includes(name)))]));

/** Bots as an older version left them: "Old" has no list, the others do. */
function olderData(config: unknown = { mcpServers: servers }) {
  const store = new Store(selection);
  for (const name of ["Old", "Picked", "Nothing"]) store.createBot({ name });
  const bots = savedBots();
  for (const bot of bots) {
    if (bot.name === "Old") delete bot.mcpServers;
    if (bot.name === "Picked") bot.mcpServers = ["docs", "paused"];
    if (bot.name === "Nothing") bot.mcpServers = [];
  }
  writeFileSync(BOTS, JSON.stringify(bots));
  if (config !== null) writeFileSync(CONFIG, typeof config === "string" ? config : JSON.stringify(config));
  return bots;
}

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

describe("the first start on an older version's data", () => {
  it("writes down what each bot can use, and changes none of it", () => {
    const before = olderReach(olderData());
    expect(before).toEqual({ Old: ["notes", "docs"], Picked: ["docs"], Nothing: [] });
    const store = start();
    expect(reach(store)).toEqual(before);
    const lists = Object.fromEntries(savedBots().map((bot) => [bot.name, bot.mcpServers]));
    // The switched-off server is not on the list: the bot could not use it.
    expect(lists).toEqual({ Old: ["notes", "docs"], Picked: ["docs", "paused"], Nothing: [] });
  });

  it("gives a server that is added or switched on later to nobody", () => {
    olderData();
    const store = start();
    const later = { ...servers, paused: { command: "npx" }, fresh: { command: "npx" } };
    expect(reach(store, later)).toEqual({ Old: ["notes", "docs"], Picked: ["docs", "paused"], Nothing: [] });
    // A second start reads the lists that are there; it never fills them again.
    writeFileSync(CONFIG, JSON.stringify({ mcpServers: later }));
    expect(reach(start(), later)).toEqual({ Old: ["notes", "docs"], Picked: ["docs", "paused"], Nothing: [] });
  });

  it("keeps the same servers when the older version runs again, and settles a bot made there", () => {
    const before = olderReach(olderData());
    start();
    expect(olderReach(savedBots())).toEqual(before);
    // The older version makes a bot without a list; this one then settles it.
    const bots = savedBots();
    writeFileSync(BOTS, JSON.stringify([...bots, { ...bots[0]!, id: "made-there", threadId: "made-there-thread", name: "Made there", tasks: undefined, mcpServers: undefined }]));
    expect(reach(start())).toEqual({ ...before, "Made there": ["notes", "docs"] });
  });

  it.each([["no config file", null], ["no servers", {}]])("gives an empty list with %s", (_name, config) => {
    olderData(config);
    start();
    expect(savedBots().every((bot) => Array.isArray(bot.mcpServers))).toBe(true);
    expect(savedBots().find((bot) => bot.name === "Old")!.mcpServers).toEqual([]);
  });

  it("waits for a config file it can read, instead of writing an empty list", () => {
    olderData('{ "mcpServers": { "notes": ');
    expect(reach(start())).toMatchObject({ Old: [] });
    expect(savedBots().find((bot) => bot.name === "Old")).not.toHaveProperty("mcpServers");
    writeFileSync(CONFIG, JSON.stringify({ mcpServers: servers }));
    expect(reach(start())).toMatchObject({ Old: ["notes", "docs"] });
  });

  it("does not count a server that is added while a bot still waits", () => {
    olderData('{ "mcpServers": { "notes": ');
    const store = start();
    // Adding one saves a config file that can be read again.
    store.assignMcpServers(["fresh"], []);
    writeFileSync(CONFIG, JSON.stringify({ mcpServers: { fresh: { command: "npx" } } }));
    expect(reach(start(), { fresh: { command: "npx" } })).toEqual({ Old: [], Picked: [], Nothing: [] });
  });

  it("reads the servers even when another setting or one server is not valid", () => {
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    olderData({ language: 7, profile: "x", mcpServers: { ...servers, broken: { args: ["no command"] } } });
    expect(reach(start())).toMatchObject({ Old: ["notes", "docs"] });
    quiet.mockRestore();
  });
});

describe("a bot starts with no server", () => {
  it("when a person or the app makes one", () => {
    const store = start();
    store.createBot({ name: "New" });
    expect(savedBots().find((bot) => bot.name === "New")!.mcpServers).toEqual([]);
    expect(reach(store)).toMatchObject({ New: [] });
  });

  it("when a Chief's setup makes one", () => {
    const store = start();
    const chief = store.createBot({ name: "Lead", section: "Ops" });
    store.patchBot(chief.id, { chiefOfStaff: true, mcpServers: ["notes"] });
    store.applyTeamSetup({ version: 1, requestId: "setup", botId: chief.id, threadId: chief.threadId, reason: "Requested", createdAt: 1,
      requesterRevision: "fixture", newTeams: [], operations: [
        { action: "create", botId: "made", threadId: "made-thread", fields: { name: "Helper", section: "Ops", modelSelection: selection() } },
      ] } satisfies TeamSetupRequest);
    expect(savedBots().find((bot) => bot.id === "made")!.mcpServers).toEqual([]);
  });
});

describe("adding and removing a server", () => {
  it("gives it to exactly the chosen bots, whatever a list held before", () => {
    const store = start();
    const [one, two, three] = ["One", "Two", "Three"].map((name) => store.createBot({ name }));
    store.patchBot(one!.id, { mcpServers: ["docs", "notes"] });
    const changed: string[] = [];
    store.onChange((change) => { if (change.type === "bot") changed.push(change.botId); });
    store.assignMcpServers(["notes", "extra"], [two!.id]);
    expect([one, two, three].map((bot) => store.bot(bot!.id)!.mcpServers)).toEqual([["docs"], ["notes", "extra"], []]);
    expect(changed.sort()).toEqual([one!.id, two!.id].sort());
    expect(savedBots().find((bot) => bot.name === "Two")!.mcpServers).toEqual(["notes", "extra"]);
    // Nothing changes for a bot whose list is right already.
    changed.length = 0;
    store.assignMcpServers([], []);
    expect(changed).toEqual([]);
    // Removing it takes it off every list, so the name can be used again.
    store.assignMcpServers(["notes"], []);
    expect(new Store(selection).bots.flatMap((bot) => bot.mcpServers)).toEqual(expect.not.arrayContaining(["notes"]));
  });
});
