// Archiving a bot switches its routines and webhooks off, and one button
// switches on again just those. Two kinds of bot: one with a daily code
// review, one with a weekly family reminder. No server is started.
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { needsYouItemSchema } from "../shared/api/needs-you.ts";
import { createBotArchiving } from "./archived-bots.ts";
import { createServerNeedsYou } from "./needs-you/server.ts";
import { requiredScope } from "./request-auth.ts";
import { changeRoutineFromScreen, RoutineManager, type RoutineManagerOptions } from "./routines.ts";
import { WebhookManager } from "./webhooks.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const daily = { type: "daily" as const, time: "08:00", weekdays: [1, 2, 3, 4, 5] };
const weekly = { type: "daily" as const, time: "18:00", weekdays: [0] };
let dir: string, now: number, routines: RoutineManager, webhooks: WebhookManager, stopped: string[];
let shown: { id: string }[] = [];
let bots: { id: string; name: string; hidden?: boolean }[];
const hide = (id: string, hidden = true) => { bots.find((bot) => bot.id === id)!.hidden = hidden; };
const isArchived = (id: string) => Boolean(bots.find((bot) => bot.id === id)?.hidden);
const options = (): RoutineManagerOptions => ({
  file: join(dir, "routines.json"), emit: (frame) => { if (frame.kind === "routine") shown.push(frame.routine as { id: string }); }, now: () => now, botState: () => "ready", goalState: (_room, botId) => (isArchived(botId) ? "missing" : "ready"), botArchived: isArchived,
  createTask: () => ({ threadId: "thread-run" }), startTurn: async () => {}, interruptTurn: async (botId) => { stopped.push(botId); },
});
const archiving = createBotArchiving({ bots: () => bots, routines: () => routines, webhooks: () => webhooks });
const archive = (id: string) => { hide(id); return archiving.switchOff(id); };
const routine = (name: string, botId: string, schedule: Parameters<RoutineManager["create"]>[0]["schedule"] = daily, enabled = true) =>
  routines.create({ name, prompt: `Do: ${name}`, botId, schedule, enabled }, { by: "person" });
const webhook = (name: string, botId: string, enabled = true) => webhooks.create({ name, prompt: `Do: ${name}`, botId, runOn: "maus", enabled }).webhook;
const seen = (id: string) => [...routines.listRoutines(), ...webhooks.list()].find((one) => one.id === id)!;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "archived-bots-"));
  now = Date.UTC(2026, 11, 28, 12);
  stopped = [];
  bots = [{ id: "mira", name: "Mira" }, { id: "juno", name: "Juno" }];
  routines = new RoutineManager(options());
  webhooks = new WebhookManager({ file: join(dir, "webhooks.json"), now: () => now, emit: () => {}, botState: () => "ready", botArchived: isArchived, enqueue: () => ({ id: "run-1" }) });
});
afterEach(() => { routines.stop(); rmSync(dir, { recursive: true, force: true }); });

it("switches off and names what is on, marks just that, and leaves other bots alone", () => {
  const review = routine("Daily code review", "mira"), old = routine("Old report", "mira", daily, false);
  const pushed = webhook("New pull request", "mira"), paused = webhook("Paused by hand", "mira", false);
  const family = routine("Family reminder", "juno", weekly);
  expect(archive("mira")).toEqual(["Daily code review", "New pull request"]);
  for (const { id } of [review, pushed]) expect(seen(id)).toMatchObject({ enabled: false, offByArchive: true });
  for (const { id } of [old, paused]) { expect(seen(id).enabled).toBe(false); expect(seen(id)).not.toHaveProperty("offByArchive"); }
  expect(seen(family.id).enabled).toBe(true);
  expect(archive("juno")).toEqual(["Family reminder"]);
  expect(seen(family.id)).toMatchObject({ enabled: false, offByArchive: true, nextRunAt: null });
});

it("keeps them off after restoring and a restart, and switches on again just the marked ones", () => {
  const review = routine("Daily code review", "mira"), old = routine("Old report", "mira", daily, false), pushed = webhook("New pull request", "mira");
  archive("mira");
  hide("mira", false);
  routines.stop();
  routines = new RoutineManager(options());
  webhooks = new WebhookManager({ file: join(dir, "webhooks.json"), now: () => now, emit: () => {}, botState: () => "ready", botArchived: isArchived, enqueue: () => ({ id: "run-1" }) });
  for (const { id } of [review, pushed]) expect(seen(id)).toMatchObject({ enabled: false, offByArchive: true });
  now += 3 * DAY;
  expect(changeRoutineFromScreen(routines, review.id, { enabled: true, again: true })).toMatchObject({ enabled: true });
  // What fell in between is not caught up on.
  expect((seen(review.id) as { nextRunAt: number }).nextRunAt).toBeGreaterThan(now);
  expect(routines.listRuns()).toEqual([]);
  expect(seen(review.id)).not.toHaveProperty("offByArchive");
  expect(() => changeRoutineFromScreen(routines, old.id, { enabled: true, again: true })).toThrow("changed meanwhile");
  expect(webhooks.update(pushed.id, { enabled: true, again: true })).toMatchObject({ enabled: true });
  expect(seen(pushed.id)).not.toHaveProperty("offByArchive");
  // Decided on another device meanwhile.
  webhooks.update(pushed.id, { enabled: false });
  expect(() => webhooks.update(pushed.id, { enabled: true, again: true })).toThrow("changed meanwhile");
});

it("drops the mark once somebody decides, and does not offer what has no time left", () => {
  const review = routine("Daily code review", "mira"), pushed = webhook("New pull request", "mira");
  const party = routine("Order the cake", "mira", { type: "once", at: now + HOUR });
  archive("mira");
  routines.update(review.id, { enabled: false }, { by: "person" });
  // A new name decides nothing; leaving it off does.
  webhooks.update(pushed.id, { name: "Pull requests" });
  expect(seen(pushed.id)).toHaveProperty("offByArchive", true);
  webhooks.update(pushed.id, { enabled: false });
  for (const { id } of [review, pushed]) expect(seen(id)).not.toHaveProperty("offByArchive");
  expect(seen(party.id)).toHaveProperty("offByArchive", true);
  now += DAY;
  expect(seen(party.id)).not.toHaveProperty("offByArchive");
});

it("approves nothing with it that was not approved before", () => {
  const { id } = routine("Daily code review", "mira");
  // Changed by nobody who may approve it: it waits beside the one in use.
  routines.update(id, { prompt: "Something else" }, {});
  archive("mira");
  hide("mira", false);
  const again = changeRoutineFromScreen(routines, id, { enabled: true, again: true })!;
  expect(again).toMatchObject({ enabled: true, prompt: "Do: Daily code review", proposed: { do: [{ text: "Something else" }] } });
});

it("switches nothing on for a bot that is archived", () => {
  const family = routine("Family reminder", "juno", weekly), mail = webhook("School mail", "juno");
  const other = routine("Daily code review", "mira");
  archive("juno");
  const refused = "This bot is archived. Restore it first.";
  expect(() => routines.update(family.id, { enabled: true }, { by: "person" })).toThrow(refused);
  expect(() => changeRoutineFromScreen(routines, family.id, { enabled: true, again: true })).toThrow(refused);
  expect(() => routine("One more", "juno")).toThrow(refused);
  expect(() => routines.update(other.id, { botId: "juno" }, { by: "person" })).toThrow(refused);
  expect(() => routines.runNow(family.id)).toThrow(refused);
  expect(() => webhooks.update(mail.id, { enabled: true })).toThrow(refused);
  expect(() => webhook("One more", "juno")).toThrow(refused);
  expect(seen(family.id)).toMatchObject({ enabled: false, offByArchive: true });
  expect(seen(mail.id)).toMatchObject({ enabled: false, offByArchive: true });
  expect(seen(other.id)).toMatchObject({ enabled: true, botId: "mira" });
});

it("ends a run under way as Stop does", async () => {
  const { id } = routine("Daily code review", "mira");
  routines.runNow(id);
  await expect.poll(() => routines.listRuns()[0]?.status).toBe("running");
  archive("mira");
  expect(routines.listRuns()[0]).toMatchObject({ status: "cancelled" });
  expect(routines.listRuns()[0]!.error).toBeUndefined();
  expect(stopped).toEqual(["mira"]);
});

it("says of a deleted bot what it said before, without a mark", () => {
  const { id } = routine("Daily code review", "mira");
  expect(routines.disableForBot("mira")).toEqual(["Daily code review"]);
  expect(seen(id)).not.toHaveProperty("offByArchive");
});

it("shows once which bots archived earlier still have something on, and switches those off with one button", () => {
  const review = routine("Daily code review", "mira"), mail = webhook("School mail", "juno"), off = routine("Old report", "mira", daily, false);
  let read = true;
  const open = () => createServerNeedsYou({
    store: { bot: () => undefined, group: () => undefined, botByThread: () => undefined, groupByThread: () => undefined, onChange: () => undefined },
    file: join(dir, "needs-you.json"), openCardsAtStart: () => [], routineRuns: () => [], routineReportsTo: () => undefined, waitingOwner: () => [],
    setupFacts: () => null, onSetupFactsChanged: () => undefined, broadcast: () => undefined, archivedStillOn: () => (read ? archiving.stillOn() : null), intervalMs: 0,
  });
  let needsYou = open();
  expect(needsYou.list()).toEqual([]);
  // As an earlier Hattera left them: archived, and still on.
  hide("mira"); hide("juno");
  needsYou.archivedChanged();
  const [item] = needsYou.list();
  expect(item).toMatchObject({ kind: "archived_still_on", blocking: false, where: null, read: "new",
    archived: { bots: [{ name: "Mira", on: ["Daily code review"] }, { name: "Juno", on: ["School mail"] }] } });
  expect(item).not.toHaveProperty("botId");
  expect(needsYouItemSchema.safeParse(item).success).toBe(true);
  // Nothing was switched off by showing it.
  for (const { id } of [review, mail]) expect(seen(id).enabled).toBe(true);
  needsYou.setRead([item!.id], "seen");
  needsYou.archivedChanged();
  expect(needsYou.list()).toEqual([]);
  // Nor does it come back after a restart, where the routines are read later.
  read = false;
  needsYou = open();
  expect(needsYou.list()).toEqual([]);
  read = true;
  needsYou.archivedChanged();
  expect(needsYou.list()).toEqual([]);

  archiving.switchOffAll();
  expect(seen(review.id)).toMatchObject({ enabled: false, offByArchive: true });
  expect(seen(mail.id)).toMatchObject({ enabled: false, offByArchive: true });
  expect(seen(off.id)).not.toHaveProperty("offByArchive");
  needsYou.archivedChanged();
  expect(needsYou.list()).toEqual([]);
  expect(readFileSync(join(dir, "routines.json"), "utf8")).toContain("offByArchive");
});

it("leaves that button to the owner's own app", () => {
  expect(requiredScope("POST", "/api/routines/switch-off-archived")).toBe("admin");
});

it("says of a room's routine that its lead is archived, not gone, and lets it be switched off", async () => {
  const room = routines.create({ name: "Weekly plan", prompt: "Plan the week", target: "room-goal", groupId: "home", botId: "juno", schedule: weekly, enabled: true }, { by: "person" });
  // As an earlier Hattera left it: archived, and still on.
  hide("juno");
  expect(seen(room.id)).not.toHaveProperty("missing");
  expect(seen(room.id)).toMatchObject({ enabled: true, botArchived: true });
  // Its own routine does run, so it is not called stopped.
  hide("juno", false);
  const own = routine("Family reminder", "juno", weekly);
  shown.length = 0;
  hide("juno");
  routines.showAgain("juno");
  expect(seen(own.id)).not.toHaveProperty("botArchived");
  expect(shown.find(({ id }) => id === room.id)).toHaveProperty("botArchived", true);
  hide("juno", false);
  routines.showAgain("juno");
  expect(shown.filter(({ id }) => id === room.id).at(-1)).not.toHaveProperty("botArchived");
  hide("juno");
  routines.update(own.id, { enabled: false }, { by: "person" });
  now = (seen(room.id) as { nextRunAt: number }).nextRunAt;
  await routines.tick();
  expect(routines.listRuns()[0]).toMatchObject({ status: "failed", error: "This bot is archived. Restore it first." });
  expect(routines.update(room.id, { enabled: false }, { by: "person" })).toMatchObject({ enabled: false });
  expect(seen(room.id)).not.toHaveProperty("botArchived");
  // Refused, not a fault of Hattera's.
  expect(() => routines.update(room.id, { enabled: true }, { by: "person" })).toThrow(expect.objectContaining({ message: "This bot is archived. Restore it first.", status: 409 }));
});

it("switches off all or nothing when it cannot be saved, so that archiving again finishes it", async () => {
  const review = routine("Daily code review", "mira"), pushed = webhook("New pull request", "mira");
  routines.runNow(review.id);
  await expect.poll(() => routines.listRuns()[0]?.status).toBe("running");
  // A folder where the file belongs: it cannot be written.
  const blocked = (file: string, act: () => void) => {
    const path = join(dir, file);
    renameSync(path, `${path}.kept`);
    mkdirSync(path);
    try { act(); } finally { rmSync(path, { recursive: true }); renameSync(`${path}.kept`, path); }
  };
  blocked("routines.json", () => expect(() => archiving.switchOff("mira")).toThrow());
  for (const { id } of [review, pushed]) { expect(seen(id).enabled).toBe(true); expect(seen(id)).not.toHaveProperty("offByArchive"); }
  expect(routines.listRuns()[0]!.status).toBe("running");
  expect(stopped).toEqual([]);
  blocked("webhooks.json", () => expect(() => archiving.switchOff("mira")).toThrow());
  expect(seen(pushed.id).enabled).toBe(true);
  expect(archiving.switchOff("mira")).toEqual(["New pull request"]);
  for (const { id } of [review, pushed]) expect(seen(id)).toMatchObject({ enabled: false, offByArchive: true });
});
