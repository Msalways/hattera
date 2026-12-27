// What a person allowed a bot in its apps, as it is kept on the bot: it follows
// the bot's list of apps through every load and save, and nothing but a
// person's answer adds to it.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "./config.ts";
import { clientBotPatchViolation } from "./request-auth.ts";
import { Store, type BotRecord } from "./store.ts";

const selection = () => ({ instanceId: "claude", model: "fixture-model" });
const BOTS = join(DATA_DIR, "bots.json");
const saved = (): BotRecord[] => JSON.parse(readFileSync(BOTS, "utf8"));
const start = () => new Store(selection);
const allowed = { tools: { send_note: { for: "fingerprint", can: ["send" as const], input: "shape" }, delete_card: "no" as const } };

/** One bot as `change` leaves its saved record. */
function savedBot(change: (bot: Record<string, unknown>) => void): string {
  const { id } = start().createBot({ name: "Atlas" });
  const bots = saved() as unknown as Array<Record<string, unknown>>;
  change(bots[0]!);
  writeFileSync(BOTS, JSON.stringify(bots));
  return id;
}

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

describe("a bot's record of its apps", () => {
  it("is written for a bot from before it, and stays the same from then on", () => {
    const id = savedBot((bot) => { bot.mcpServers = ["notes", "docs"]; delete bot.apps; });
    const first = start().bot(id)!;
    expect(first.mcpServers).toEqual(["notes", "docs"]);
    expect(first.apps).toEqual({ notes: { before: true }, docs: { before: true } });
    const text = readFileSync(BOTS, "utf8");
    expect(saved()[0]!.apps).toEqual(first.apps);
    start();
    expect(readFileSync(BOTS, "utf8")).toBe(text);
  });

  it("keeps everything in it through load, save and load, also what this version does not know", () => {
    const apps = { notes: { ...allowed, later: { a: 1 } }, docs: { before: true } };
    const id = savedBot((bot) => { bot.mcpServers = ["notes", "docs"]; bot.apps = apps; });
    const store = start();
    store.patchBot(id, { title: "Lead" });
    expect(saved()[0]!.apps).toEqual(apps);
    expect(start().bot(id)!.apps).toEqual(apps);
  });

  it("follows the list that an older version saved", () => {
    const id = savedBot((bot) => { bot.mcpServers = ["docs"]; bot.apps = { notes: allowed }; });
    expect(start().bot(id)!.apps).toEqual({ docs: { before: true } });
    // Given again later, what was allowed before does not come back.
    expect(start().patchBot(id, { mcpServers: ["docs", "notes"] })!.apps).toEqual({ docs: { before: true }, notes: { before: true } });
  });

  it("takes a record it cannot read for none", () => {
    for (const apps of [null, "all", ["notes"], { notes: "yes" }, { notes: null }]) {
      rmSync(DATA_DIR, { recursive: true, force: true });
      mkdirSync(DATA_DIR, { recursive: true });
      const id = savedBot((bot) => { bot.mcpServers = ["notes"]; bot.apps = apps; });
      expect(start().bot(id)!.apps, JSON.stringify(apps)).toEqual({ notes: { before: true } });
    }
  });

  it("is written together with the list, and goes with an app that is taken away", () => {
    const store = start();
    const { id } = store.createBot({ name: "Atlas" });
    expect(saved()[0]).toMatchObject({ mcpServers: [], apps: {} });
    store.patchBot(id, { mcpServers: ["notes"] });
    expect(saved()[0]).toMatchObject({ mcpServers: ["notes"], apps: { notes: { before: true } } });
    store.bot(id)!.apps!.notes = allowed;
    store.patchBot(id, { mcpServers: ["notes", "docs"] });
    expect(saved()[0]!.apps).toEqual({ notes: allowed, docs: { before: true } });
    store.patchBot(id, { mcpServers: [] });
    store.patchBot(id, { mcpServers: ["notes"] });
    expect(saved()[0]!.apps).toEqual({ notes: { before: true } });
    store.bot(id)!.apps!.notes = allowed;
    store.assignMcpServers(["notes"], []);
    store.assignMcpServers(["notes"], [id]);
    expect(saved()[0]!.apps).toEqual({ notes: { before: true } });
    expect(store.bot(id)!.apps).toEqual({ notes: { before: true } });
  });

  it("is not brought by a patch, with or without a list", () => {
    const store = start();
    const { id } = store.createBot({ name: "Atlas" });
    store.patchBot(id, { mcpServers: ["notes"] });
    store.patchBot(id, { apps: { notes: allowed } });
    expect(store.bot(id)!.apps).toEqual({ notes: { before: true } });
    store.patchBot(id, { mcpServers: ["notes", "docs"], apps: { notes: allowed, docs: allowed } });
    expect(saved()[0]!.apps).toEqual({ notes: { before: true }, docs: { before: true } });
    expect(clientBotPatchViolation({ apps: { notes: allowed } })).toBe("apps");
  });
});
