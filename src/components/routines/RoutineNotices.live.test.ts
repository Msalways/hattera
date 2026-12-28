// @vitest-environment happy-dom
// What stands once above the routines: those a bot had turned on by itself,
// and those that arrived off.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Routine } from "../../../shared/routines";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/app-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/app-store")>(),
  ...(await import("@/testing/store-hooks")).storeHooksFrom(() => ({ state: {}, dispatch: fixture.dispatch })),
}));
const { RoutineNotices } = await import("./RoutineNotices");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const routine = (id: string, more: Partial<Routine> = {}) => ({ id, name: id, prompt: "x", target: "bot", botId: "atlas", runOn: "maus", enabled: true,
  schedule: { type: "daily", time: "08:00", weekdays: [1] }, durationMinutes: 30, createdAt: 1, updatedAt: 1, nextRunAt: null, ...more }) as Routine;
const arrived = (id: string, more: Partial<Routine> = {}) => routine(id, { enabled: false, neverOn: true, madeFrom: { by: "backup" }, ...more } as Partial<Routine>);

let host: HTMLDivElement;
let root: Root;
let sent: { path: string; body: unknown }[];
let refuse: string | null;
beforeEach(() => {
  fixture.dispatch.mockClear();
  sent = [];
  refuse = null;
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const path = String(input);
    sent.push({ path, body: init.body ? JSON.parse(String(init.body)) : undefined });
    const headers = { "content-type": "application/json" };
    if (refuse && path.endsWith(refuse)) return new Response(JSON.stringify({ error: "Its bot is gone" }), { status: 400, headers });
    return new Response(JSON.stringify({ ok: true, routine: routine(path.split("/").at(-1)!), webhook: routine(path.split("/").at(-1)!) }), { headers });
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const show = (routines: Routine[], onOpen = vi.fn()) => act(async () => root.render(createElement(RoutineNotices, { routines, onOpen })));
const press = (name: string) => act(async () => [...host.querySelectorAll("button")].find((button) => button.textContent === name)!.click());

it("is not there when there is nothing to see", async () => {
  await show([routine("a"), routine("b", { enabled: false })]);
  expect(host.textContent).toBe("");
});

it("lists what a bot had turned on, until the person has looked", async () => {
  const onOpen = vi.fn();
  const look = routine("News", { look: true } as Partial<Routine>);
  await show([look, routine("Other")], onOpen);
  expect(host.textContent).toContain("They keep running.");
  expect(host.textContent).not.toContain("Other");
  await press("News");
  expect(onOpen).toHaveBeenCalledWith(look);
  await press("I have looked");
  expect(sent).toEqual([{ path: "/api/routines/looked", body: { ids: ["News"] } }]);
  const patched = fixture.dispatch.mock.calls.at(-1)![0] as { routine: Routine };
  expect(patched.routine.id).toBe("News");
  expect(patched.routine).not.toHaveProperty("look");
});

it("turns on what arrived by one button, and leaves alone what cannot run or was turned off by hand", async () => {
  await show([arrived("a"), arrived("b"), arrived("c", { missing: ["who.botId"] }), routine("d", { enabled: false, madeFrom: { by: "backup" } } as Partial<Routine>), arrived("e", { madeFrom: { by: "bot" } } as Partial<Routine>), arrived("f", { schedule: { type: "once", at: 1 } })]);
  await press("Turn on all 2");
  expect(sent).toEqual([{ path: "/api/routines/a", body: { enabled: true } }, { path: "/api/routines/b", body: { enabled: true } }]);
});

it("turns on the others when one cannot be, and says which and why", async () => {
  refuse = "/a";
  await show([arrived("a"), arrived("b")]);
  await press("Turn on all 2");
  expect(host.querySelector('[role="alert"]')!.textContent).toBe("a: Its bot is gone");
  expect(fixture.dispatch).toHaveBeenCalledExactlyOnceWith({ type: "routinePatched", routine: routine("b") });
});

it("switches on again just what archiving switched off, once its bot is back", async () => {
  const bots = [{ id: "mira", name: "Mira" }, { id: "juno", name: "Juno", hidden: true }] as never;
  const routines = [routine("review", { name: "Daily code review", botId: "mira", enabled: false, offByArchive: true }), routine("old", { botId: "mira", enabled: false }),
    routine("family", { name: "Family reminder", botId: "juno", enabled: false, offByArchive: true })];
  const webhooks = [{ id: "pull", name: "New pull request", botId: "mira", enabled: false, offByArchive: true }] as never;
  await act(async () => root.render(createElement(RoutineNotices, { routines, webhooks, bots, onOpen: vi.fn() })));
  expect(host.textContent).toContain("Switched off when Mira was archived: Daily code review, New pull request.");
  expect(host.textContent).not.toContain("Family reminder");
  await press("Switch on again");
  expect(sent).toEqual([{ path: "/api/routines/review", body: { again: true } }, { path: "/api/webhooks/pull", body: { enabled: true } }]);
});
