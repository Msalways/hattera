// The routes of the routine screens, through the table, without a server.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { VisibleSet } from "../bot-visibility.ts";
import { requiredScope } from "../request-auth.ts";
import { RoutineManager } from "../routines.ts";
import { createRoutineRoutes } from "./routines.ts";
import { dispatchRoutes, type RouteContext } from "./table.ts";

const seeing = (sees: (botId: string) => boolean) => ({ everything: false, bot: sees }) as unknown as VisibleSet;
const onlySees = (botId: string) => seeing((id) => id === botId);
const schedule = { type: "daily" as const, time: "08:00", weekdays: [1, 2, 3, 4, 5] };
let dir: string;
let switchedOff = 0;
let manager: RoutineManager;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "routine-routes-"));
  manager = new RoutineManager({
    file: join(dir, "routines.json"), emit: () => {}, botState: () => "ready", goalState: () => "ready",
    createTask: () => ({ threadId: "thread" }), startTurn: async () => {},
  });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function ask(method: string, path: string, body?: unknown, visible = seeing(() => true)) {
  let answer: { status: number; body: any } | undefined;
  const handled = await dispatchRoutes([createRoutineRoutes({ routines: () => manager, events: (id) => ({ events: [{ id: `event-of-${id}`, at: 1, savedAt: 2, outcome: "late" }], missedAt: 3 }),
    starts: async () => [{ app: "postbox" }] as never, past: async (start) => ({ events: [{ key: `${start.app}/${start.start}`, at: 1, fields: {} }] }), reads: async () => [{ app: "calendar" }] as never, visibleFor: () => visible, switchOffArchived: () => { switchedOff += 1; } })], {
    path, method, auth: { kind: "loopback", scopes: ["client"] }, res: {}, req: {},
    json: (_res: unknown, status: number, value: unknown) => { answer = { status, body: value }; }, readBody: async () => body,
  } as unknown as RouteContext);
  return handled || answer ? answer : "passed on";
}

it("works out the next five times of a schedule, or says what is wrong with it", async () => {
  expect(await ask("POST", "/api/routines/preview", { schedule })).toMatchObject({ status: 200, body: { next: expect.arrayContaining([expect.any(Number)]) } });
  const wrong = await ask("POST", "/api/routines/preview", { schedule: { type: "daily", time: "late" } });
  expect(wrong).toMatchObject({ status: 200, body: { next: [], problem: expect.any(String) } });
});

it("gives the earlier versions, without those for a bot the person cannot see", async () => {
  const { id } = manager.create({ name: "Brief", prompt: "First", botId: "hidden", schedule, enabled: true }, { by: "person" });
  manager.update(id, { prompt: "Second", botId: "atlas" }, { by: "person" });
  manager.update(id, { prompt: "Third" }, { by: "person" });
  const texts = async (visible?: VisibleSet) => ((await ask("GET", `/api/routines/${id}/versions`, undefined, visible)) as any).body.versions.map((past: any) => past.version.do[0].text);
  expect(await texts()).toEqual(["Second", "First"]);
  expect(await texts(onlySees("atlas"))).toEqual(["Second"]);
  expect(await ask("GET", "/api/routines/none/versions")).toMatchObject({ status: 404 });
});

it("gives what became of the events of a routine", async () => {
  expect(await ask("GET", "/api/routines/r1/events")).toEqual({ status: 200, body: { events: [{ id: "event-of-r1", at: 1, savedAt: 2, outcome: "late" }], missedAt: 3 } });
});

it("gives the starts there are and what one would have seen lately, only to someone with all rights", async () => {
  expect(await ask("GET", "/api/routines/starts")).toEqual({ status: 200, body: { starts: [{ app: "postbox" }] } });
  const start = { kind: "app", app: "postbox", connection: "post:mine", start: "mail-arrived" };
  expect(await ask("POST", "/api/routines/past", { start })).toEqual({ status: 200, body: { events: [{ key: "postbox/mail-arrived", at: 1, fields: {} }] } });
  for (const wrong of [undefined, "x", { ...start, app: "" }, { ...start, more: 1 }]) expect(await ask("POST", "/api/routines/past", { start: wrong })).toMatchObject({ status: 400 });
  expect(await ask("GET", "/api/routines/reads")).toEqual({ status: 200, body: { reads: [{ app: "calendar" }] } });
  expect([requiredScope("GET", "/api/routines/starts"), requiredScope("POST", "/api/routines/past"), requiredScope("GET", "/api/routines/reads")]).toEqual(["admin", "admin", "admin"]);
});

it("marks as looked at what the person was shown and can see", async () => {
  const looked = vi.spyOn(manager, "markLooked");
  expect(await ask("POST", "/api/routines/looked", { ids: ["r1", 2] }, onlySees("atlas"))).toEqual({ status: 200, body: { ok: true } });
  expect(looked.mock.calls[0]![0]).toEqual(["r1"]);
  const sees = looked.mock.calls[0]!.at(-1) as (routine: unknown) => boolean;
  expect([sees({ botId: "atlas" }), sees({ botId: "hidden" })]).toEqual([true, false]);
});

it("leaves every other path to the next handler, and is open to a person's own session", async () => {
  for (const [method, path] of [["GET", "/api/routines"], ["PATCH", "/api/routines/r1"], ["POST", "/api/routines/r1/versions"], ["GET", "/api/routines/preview"]]) {
    expect(await ask(method!, path!)).toBe("passed on");
  }
  for (const [method, path] of [["POST", "/api/routines/preview"], ["POST", "/api/routines/looked"], ["GET", "/api/routines/r1/versions"], ["GET", "/api/routines/r1/events"]]) expect(requiredScope(method!, path!)).toBe("client");
});

it("switches off what archived bots still have on", async () => {
  expect(await ask("POST", "/api/routines/switch-off-archived", {})).toMatchObject({ status: 200, body: { ok: true } });
  expect(switchedOff).toBe(1);
});
